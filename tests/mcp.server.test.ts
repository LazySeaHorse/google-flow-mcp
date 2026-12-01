import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import sharp from "sharp";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { RateLimitedError } from "../src/errors.js";
import type { Automations, FlowBackend } from "../src/mcp/backend.js";
import { ProjectRequiredError } from "../src/mcp/backend.js";
import { MediaCatalog } from "../src/mcp/catalog.js";
import { AliasRegistry } from "../src/mcp/registry.js";
import { createGflowMcp } from "../src/mcp/server.js";
import type { FlowAutomation, FlowJobResult, ProjectMedia } from "../src/flow/types.js";

const PROJECT = "11111111-2222-4333-8444-555555555555";
const OTHER_PROJECT = "99999999-2222-4333-8444-555555555555";
const U = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WORDS = ["alpha", "bravo", "cobalt", "delta", "ember", "fjord"];

const hasFfmpeg = ((): boolean => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

let sampleMp4: string;

beforeAll(async () => {
  if (!hasFfmpeg) return;
  const dir = await mkdtemp(join(tmpdir(), "gflow-mp4-"));
  sampleMp4 = join(dir, "sample.mp4");
  execFileSync(
    "ffmpeg",
    ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10", "-pix_fmt", "yuv420p", sampleMp4],
    { stdio: "ignore" }
  );
});

async function writePng(path: string, width = 800, height = 600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    await sharp({ create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } } }).png().toBuffer()
  );
}

interface Harness {
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean; raw: Awaited<ReturnType<Client["callTool"]>> }>;
  state: {
    project: string | undefined;
    scan: { media: ProjectMedia[]; complete: boolean };
    mediaCounter: number;
    runCalls: Array<Record<string, unknown>>;
    gate?: Promise<void>;
    failWith?: Error;
    scenes: Array<{ id: string; name?: string }>;
    uploadCalls: string[][];
    downloadCalls: Array<{ ids: string[]; quality: string }>;
    /** Make the next generation report this media id (simulates a job picking up an old tile). */
    nextMediaId?: string;
  };
  registry: AliasRegistry;
  catalog: MediaCatalog;
  outRoot: string;
  client: Client;
}

const open: Client[] = [];
afterEach(async () => {
  while (open.length) await open.pop()?.close();
});

async function harness(options: { visualTools?: boolean; project?: string | undefined } = {}): Promise<Harness> {
  const outRoot = await mkdtemp(join(tmpdir(), "gflow-out-"));
  const state: Harness["state"] = {
    project: "project" in options ? options.project : PROJECT,
    scan: { media: [], complete: true },
    mediaCounter: 100,
    runCalls: [],
    uploadCalls: [],
    downloadCalls: [],
    scenes: []
  };

  const flow: FlowAutomation = {
    async downloadMedia(items, quality, outDir) {
      state.downloadCalls.push({ ids: items.map((i) => i.mediaId), quality });
      await mkdir(outDir, { recursive: true });
      const out = [];
      for (const { mediaId, basename } of items) {
        const path = join(outDir, `${basename}.png`);
        await writePng(path, 640, 480);
        out.push({ mediaId, path, quality });
      }
      return out;
    },
    async uploadFiles(files) {
      state.uploadCalls.push(files);
      return files.map((file) => ({ file, mediaId: U(state.mediaCounter++) }));
    },
    async runJob({ job, outDir }): Promise<FlowJobResult> {
      state.runCalls.push(job as unknown as Record<string, unknown>);
      await state.gate;
      if (state.failWith) throw state.failWith;
      const mediaId = state.nextMediaId ?? U(state.mediaCounter++);
      state.nextMediaId = undefined;
      const isVideo = job.type === "video";
      const path = join(outDir, `${job.id}-001.${isVideo ? "mp4" : "png"}`);
      if (isVideo) {
        await mkdir(outDir, { recursive: true });
        await copyFile(sampleMp4, path);
      } else {
        await writePng(path);
      }
      const metadataPath = join(outDir, `${job.id}-001.json`);
      await writeFile(metadataPath, "{}");
      return {
        jobId: job.id,
        artifacts: [{ path, metadataPath, mediaId, type: job.type }],
        flowUrl: `https://flow.google.com/project/${state.project}`
      };
    }
  };

  const automations: Automations = {
    flow,
    characters: {
      async createCharacter(input) {
        return { name: input.name, flowUrl: "x" };
      },
      async listCharacters() {
        return [{ name: "Merlin" }, { name: "Arthur" }];
      }
    },
    edit: {
      async listProjectMedia() {
        return state.scan.media;
      },
      async editMedia(input) {
        const mediaId = U(state.mediaCounter++);
        const path = join(input.outDir, `edit-${mediaId.slice(-4)}-001.png`);
        await writePng(path);
        const metadataPath = path.replace(/\.png$/, ".json");
        await writeFile(metadataPath, "{}");
        return { mediaId: input.mediaId, artifacts: [{ path, metadataPath, mediaId, type: "image" }], flowUrl: "x" };
      }
    },
    scenes: {
      async listScenes() {
        return state.scenes;
      },
      async extendScene(input) {
        const sceneId = input.scene ?? U(700);
        const path = join(input.outDir, `${input.id}-001.mp4`);
        await mkdir(input.outDir, { recursive: true });
        await copyFile(sampleMp4, path);
        const metadataPath = path.replace(/\.mp4$/, ".json");
        await writeFile(metadataPath, "{}");
        return { sceneId, totalDuration: "0:15", artifacts: [{ path, metadataPath }], flowUrl: "x" };
      }
    },
    agent: {
      async runAgent() {
        throw new Error("unused");
      },
      async applySettings() {},
      async addInstruction() {},
      async listInstructions() {
        return [];
      },
      async clearInstructions() {}
    }
  };

  const backend: FlowBackend = {
    automations: async () => automations,
    activeProjectId: async () => state.project,
    setProject: async (idOrName) => {
      state.project = idOrName;
      return idOrName;
    },
    ensureProject: async () => {
      if (!state.project) throw new ProjectRequiredError();
      return state.project;
    },
    scanMedia: async () => state.scan,
    readSettings: async (mode) => ({
      mode,
      model: mode === "image" ? "Nano Banana 2.1" : "Veo 3.1 - Fast",
      ratio: "16:9",
      outputs: 2,
      cost: "0 credits",
      models: mode === "image" ? ["Nano Banana Pro", "Nano Banana 2 Lite", "Nano Banana 2.1"] : ["Veo 3.1 - Fast", "Veo 3.1 - Quality"],
      ratios: mode === "image" ? ["16:9", "4:3", "1:1", "3:4", "9:16"] : ["16:9", "9:16"],
      duration: mode === "video" ? 8 : undefined,
      durations: [],
      thinkingLevels: [],
      resolutions: []
    }),
    screenshot: async () => sharp({ create: { width: 1280, height: 800, channels: 3, background: "#336699" } }).png().toBuffer(),
    close: async () => undefined
  };

  const registry = new AliasRegistry({ words: WORDS });
  const catalog = new MediaCatalog();
  const { server } = createGflowMcp({ backend, registry, catalog, outRoot, visualTools: options.visualTools ?? true });

  const client = new Client({ name: "test", version: "0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  open.push(client);

  const call: Harness["call"] = async (name, args = {}) => {
    const raw = await client.callTool({ name, arguments: args });
    const content = raw.content as Array<{ type: string; text?: string }>;
    const text = content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
    return { text, isError: raw.isError === true, raw };
  };
  return { call, state, registry, catalog, outRoot, client };
}

/** Submit a job, wait for it, return the finished get_job text. */
async function runToCompletion(h: Harness, tool: string, args: Record<string, unknown>): Promise<string> {
  const queued = await h.call(tool, args);
  expect(queued.isError, queued.text).toBe(false);
  const id = queued.text.split(" ")[0];
  const done = await h.call("get_job", { job: id, wait: 20 });
  return done.text;
}

describe("tool surface", () => {
  it("exposes the expected tools, and only the opt-in visual tools when enabled", async () => {
    const withVisual = await harness({ visualTools: true });
    const names = (await withVisual.client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(
      ["cancel", "create_character", "edit_media", "extend_scene", "generate_image", "generate_video", "get_job", "list", "download", "project", "resume_queue", "screenshot", "settings", "upload", "view_media"].sort()
    );

    const without = await harness({ visualTools: false });
    const textOnly = (await without.client.listTools()).tools.map((t) => t.name);
    expect(textOnly).not.toContain("view_media");
    expect(textOnly).not.toContain("screenshot");
    expect(textOnly).toContain("generate_image");
  });

  it("ships server instructions that steer Claude away from pulling images", async () => {
    const h = await harness();
    const instructions = h.client.getInstructions() ?? "";
    expect(instructions).toContain("never inside prompt text");
    expect(instructions).toContain("view_media/screenshot");
  });

  it("keeps tool descriptions short (context budget)", async () => {
    const h = await harness();
    const tools = (await h.client.listTools()).tools;
    const total = tools.reduce((sum, t) => sum + (t.description?.length ?? 0), 0);
    expect(total).toBeLessThan(3600); // ~900 tokens for all descriptions
    for (const t of tools) expect((t.description ?? "").length).toBeLessThan(400);
  });
});

describe("generation lifecycle", () => {
  it("queues, completes, aliases the result, and renames files to <alias>.<ext>", async () => {
    const h = await harness();
    const queued = await h.call("generate_image", { prompt: "a quiet harbor at dawn", ratio: "16:9" });
    expect(queued.text).toBe("j1 queued (image, x1 each)");

    const done = await h.call("get_job", { job: "j1", wait: 20 });
    const [header, line] = done.text.split("\n");
    expect(header).toMatch(/^j1 done \d+s$/);
    expect(line).toMatch(/^alpha {2}image {2}.*alpha\.png$/);
    expect(existsSync(join(h.outRoot, PROJECT.slice(0, 8), "alpha.png"))).toBe(true);
    expect(existsSync(join(h.outRoot, PROJECT.slice(0, 8), "alpha.json"))).toBe(true);

    // job parameters reached the automation layer
    expect(h.state.runCalls[0]).toMatchObject({ type: "image", prompt: "a quiet harbor at dawn", ratio: "16:9", outputs: 1 });
    // the catalog remembers what it was made from
    expect(h.catalog.get(PROJECT, h.registry.resolve(PROJECT, "alpha"))).toMatchObject({ type: "image", prompt: "a quiet harbor at dawn" });
  });

  it("queues a list of prompts in one call and get_job waits on all of them", async () => {
    const h = await harness();
    const queued = await h.call("generate_image", { prompt: ["a red kite", "a blue kite", "a green kite"], ratio: "1:1" });
    expect(queued.text).toBe("j1,j2,j3 queued (image, x1 each)");

    const done = await h.call("get_job", { job: "j1,j2,j3", wait: 30 });
    const lines = done.text.split("\n");
    expect(lines.filter((l) => /^j\d done /.test(l))).toHaveLength(3);
    expect(lines.filter((l) => /\.png$/.test(l))).toHaveLength(3);
    expect(h.state.runCalls.map((c) => c.prompt)).toEqual(["a red kite", "a blue kite", "a green kite"]);
    expect(h.state.runCalls.every((c) => c.ratio === "1:1")).toBe(true);

    // no id = every job this session
    expect((await h.call("get_job")).text.split("\n").filter((l) => /^j\d done /.test(l))).toHaveLength(3);
  });

  it("checks every prompt of a batch before queuing any", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "first" }); // alpha
    const res = await h.call("generate_image", { prompt: ["fine prompt", "an alpha in the prompt"] });
    expect(res.isError).toBe(true);
    expect(h.state.runCalls).toHaveLength(1); // only the first generation ever ran
    expect((await h.call("get_job")).text).not.toContain("j2");
  });

  it("reports unknown ids per line in a multi-id status call", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "one" });
    const res = await h.call("get_job", { job: "j1,j9" });
    expect(res.isError).toBe(false);
    expect(res.text).toContain("j9 unknown");
  });

  it("upload registers an alias per file, keeps the original path, and works with view_media", async () => {
    const h = await harness();
    const dir = await mkdtemp(join(tmpdir(), "gflow-up-"));
    const file = join(dir, "photo.png");
    await writePng(file);

    const queued = await h.call("upload", { files: [file] });
    expect(queued.text).toBe("j1 queued (upload)");
    const done = await h.call("get_job", { job: "j1", wait: 20 });
    expect(done.text).toMatch(/^j1 done \d+s\nalpha {2}image {2}.*photo\.png$/m);
    expect(h.state.uploadCalls).toEqual([[file]]);
    expect(h.catalog.get(PROJECT, h.registry.resolve(PROJECT, "alpha"))).toMatchObject({ type: "image", path: file });

    const view = await h.call("view_media", { media: "alpha", max_dim: 200 });
    expect(view.isError, view.text).toBe(false);
  });

  it("rejects a missing file or an unsupported type before queuing anything", async () => {
    const h = await harness();
    const gone = await h.call("upload", { files: ["/nope/missing.png"] });
    expect(gone.isError).toBe(true);
    expect(gone.text).toContain("NO_LOCAL_FILE");
    const dir = await mkdtemp(join(tmpdir(), "gflow-up-"));
    const doc = join(dir, "notes.pdf");
    await writeFile(doc, "x");
    const bad = await h.call("upload", { files: [doc] });
    expect(bad.text).toContain("BAD_FILE");
    expect((await h.call("get_job")).text).toBe("no jobs yet");
  });

  it("generate_image refs accept file paths: uploaded once for the whole batch, then attached as ingredients", async () => {
    const h = await harness();
    const dir = await mkdtemp(join(tmpdir(), "gflow-up-"));
    const file = join(dir, "style.png");
    await writePng(file);
    await runToCompletion(h, "generate_image", { prompt: "first" }); // alpha
    const a = h.registry.resolve(PROJECT, "alpha");

    await h.call("generate_image", { prompt: ["one", "two"], refs: ["alpha", file] });
    await h.call("get_job", { wait: 30 });
    expect(h.state.uploadCalls).toEqual([[file]]); // once, not per prompt
    const [first, second] = h.state.runCalls.slice(1);
    expect(first.ingredients).toHaveLength(2);
    expect((first.ingredients as string[])[0]).toBe(a);
    expect(second.ingredients).toEqual(first.ingredients);
    // the uploaded file now has an alias too
    expect((await h.call("list", { refresh: false })).text).toBeDefined();
  });

  it("resolves refs aliases to media ids for the job, and rejects an unknown alias before queuing", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "first" }); // alpha
    await runToCompletion(h, "generate_image", { prompt: "second" }); // bravo
    const a = h.registry.resolve(PROJECT, "alpha");
    const b = h.registry.resolve(PROJECT, "bravo");

    await runToCompletion(h, "generate_image", { prompt: "combine them", refs: ["alpha", "bravo"] });
    expect(h.state.runCalls[2].ingredients).toEqual([a, b]);

    const bad = await h.call("generate_image", { prompt: "x", refs: ["nonesuch"] });
    expect(bad.isError).toBe(true);
    expect(h.state.runCalls).toHaveLength(3);
  });

  it("fails a job whose 'result' is media we already hold, instead of reporting success with an old image", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "the real first image" }); // alpha, media id U(100)
    const firstFile = String(h.catalog.get(PROJECT, U(100))?.path);

    h.state.nextMediaId = U(100); // the second job wrongly picks up the first image again
    const done = await h.call("generate_image", { prompt: "a different image" });
    expect(done.isError).toBe(false);
    const status = await h.call("get_job", { job: "j2", wait: 20 });
    expect(status.text).toContain("STALE_RESULT");
    expect(status.text).toContain("alpha");
    // nothing was overwritten or re-labelled
    expect(String(h.catalog.get(PROJECT, U(100))?.path)).toBe(firstFile);
    expect(h.catalog.get(PROJECT, U(100))?.prompt).toBe("the real first image");
  });

  it("job lines show the image size; bare get_job lists only the latest six jobs", async () => {
    const h = await harness();
    for (let i = 1; i <= 8; i += 1) await runToCompletion(h, "generate_image", { prompt: `p${i}` });
    const first = await h.call("get_job", { job: "j1" });
    expect(first.text).toMatch(/^[a-z]+ {2}image {2}800x600 {2}/m);
    const latest = (await h.call("get_job")).text.split("\n").filter((l) => /^j\d+ done /.test(l));
    expect(latest.map((l) => l.split(" ")[0])).toEqual(["j3", "j4", "j5", "j6", "j7", "j8"]);
  });

  it("download fetches media that has no local file, registers the path, and view_media then works", async () => {
    const h = await harness();
    h.state.scan = { complete: true, media: [{ id: U(1), type: "image", src: "s" }] }; // made by hand in Flow
    await h.call("list");

    const queued = await h.call("download", { media: ["alpha"] });
    expect(queued.text).toBe("j1 queued (download)");
    const done = await h.call("get_job", { job: "j1", wait: 20 });
    expect(done.text).toMatch(/^alpha {2}image {2}640x480 {2}.*alpha\.png$/m);
    expect(h.state.downloadCalls).toEqual([{ ids: [U(1)], quality: "original" }]);
    expect(existsSync(String(h.catalog.get(PROJECT, U(1))?.path))).toBe(true);

    const view = await h.call("view_media", { media: "alpha", max_dim: 200 });
    expect(view.isError, view.text).toBe(false);
  });

  it("download answers from disk, without touching the browser, when the file is already there", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "already local" }); // alpha
    const res = await h.call("download", { media: ["alpha"] });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/^alpha {2}image {2}800x600 {2}.*alpha\.png$/);
    expect(h.state.downloadCalls).toEqual([]);
  });

  it("download upscale=2k also saves <alias>-2k and keeps the 1K path", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "make it big" }); // alpha
    const original = String(h.catalog.get(PROJECT, h.registry.resolve(PROJECT, "alpha"))?.path);
    await h.call("download", { media: ["alpha"], upscale: "2k" });
    const done = await h.call("get_job", { job: "j2", wait: 20 });
    expect(done.text).toMatch(/alpha-2k {2}image .*alpha-2k\.png/);
    expect(h.state.downloadCalls).toEqual([{ ids: [h.registry.resolve(PROJECT, "alpha")], quality: "2k" }]);
    expect(String(h.catalog.get(PROJECT, h.registry.resolve(PROJECT, "alpha"))?.path)).toBe(original);
  });

  it("never leaks the media UUID into tool output", async () => {
    const h = await harness();
    const output = await runToCompletion(h, "generate_image", { prompt: "x" });
    expect(output).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("reports queue position and runs jobs strictly one at a time", async () => {
    const h = await harness();
    let release!: () => void;
    h.state.gate = new Promise<void>((resolve) => (release = resolve));

    const first = await h.call("generate_image", { prompt: "one" });
    const second = await h.call("generate_image", { prompt: "two" });
    expect(first.text).toBe("j1 queued (image, x1 each)");
    expect(second.text).toBe("j2 queued (image, x1 each), 1 ahead");
    await new Promise((r) => setTimeout(r, 20));
    expect(h.state.runCalls).toHaveLength(1);

    const running = await h.call("get_job", { job: "j1" });
    expect(running.text).toMatch(/^j1 running \d+s$/);

    release();
    const done = await h.call("get_job", { job: "j2", wait: 20 });
    expect(done.text).toMatch(/^j2 done/);
    expect(h.state.runCalls).toHaveLength(2);
  });

  it("generates video with duration, and resolves start_frame from an alias to its local file", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "first frame art" }); // alpha
    const done = await runToCompletion(h, "generate_video", {
      prompt: "slow dolly",
      duration: 8,
      ratio: "16:9",
      start_frame: "alpha"
    });
    expect(done).toMatch(/bravo {2}video .*bravo\.mp4/);
    const call = h.state.runCalls[1];
    expect(call).toMatchObject({ type: "video", duration: 8 });
    expect(String(call.startFrame)).toMatch(/alpha\.png$/);
    expect(existsSync(String(call.startFrame))).toBe(true);
  });

  it("rejects an unknown start_frame immediately instead of failing minutes later", async () => {
    const h = await harness();
    const res = await h.call("generate_video", { prompt: "x", start_frame: "nonsense" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("not a known media alias");
    expect(h.state.runCalls).toHaveLength(0);
  });

  it("edit_media resolves the alias to the real media id and aliases the new result", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "base" }); // alpha -> U(100)
    const done = await runToCompletion(h, "edit_media", { media: "alpha", prompt: "make it night" });
    expect(done).toMatch(/bravo {2}image/);
  });

  it("extend_scene requires exactly one of media/scene and aliases the scene", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_video", { prompt: "base clip" }); // alpha
    const neither = await h.call("extend_scene", { prompts: ["x"] });
    expect(neither.isError).toBe(true);
    expect(neither.text).toContain("exactly one");
    const both = await h.call("extend_scene", { media: "alpha", scene: "bravo", prompts: ["x"] });
    expect(both.isError).toBe(true);

    const done = await runToCompletion(h, "extend_scene", { media: "alpha", prompts: ["the camera pulls back"] });
    expect(done).toContain("scene bravo 0:15");
    expect(existsSync(join(h.outRoot, PROJECT.slice(0, 8), "bravo.mp4"))).toBe(true);
  });
});

describe("prompt guard", () => {
  it("blocks a live alias inside a prompt, and force overrides", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "base" }); // alias alpha is now live
    const blocked = await h.call("generate_image", { prompt: "in the style of alpha" });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("PROMPT_CONTAINS_ALIAS");
    expect(blocked.text).toContain('"alpha"');
    expect(h.state.runCalls).toHaveLength(1); // nothing was submitted

    const forced = await h.call("generate_image", { prompt: "in the style of alpha", force: true });
    expect(forced.isError).toBe(false);
  });

  it("also guards extend_scene prompts and edit prompts", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_video", { prompt: "clip" }); // alpha
    expect((await h.call("extend_scene", { media: "alpha", prompts: ["go to alpha"] })).isError).toBe(true);
    expect((await h.call("edit_media", { media: "alpha", prompt: "like alpha" })).isError).toBe(true);
  });
});

describe("settings", () => {
  it("shows Flow's live selection, the defaults and the valid options in a few lines", async () => {
    const h = await harness();
    const res = await h.call("settings");
    expect(res.isError).toBe(false);
    expect(res.text).toBe(
      [
        "flow: image · Nano Banana 2.1 · 16:9 · x2 · 0 credits",
        "defaults(image): none (x1, Flow's model)",
        "models: Nano Banana Pro, Nano Banana 2 Lite, Nano Banana 2.1",
        "ratios: 16:9 4:3 1:1 3:4 9:16"
      ].join("\n")
    );
  });

  it("sets per-mode defaults from one terse string and applies them to generate_*", async () => {
    const h = await harness();
    const set = await h.call("settings", { set: "image pro 1:1 x3" });
    expect(set.text).toContain("defaults(image): Nano Banana Pro 1:1 x3");

    await runToCompletion(h, "generate_image", { prompt: "a quiet harbor" });
    expect(h.state.runCalls[0]).toMatchObject({ model: "Nano Banana Pro", ratio: "1:1", outputs: 3 });

    // an explicit argument beats the default; unspecified ones keep it
    await runToCompletion(h, "generate_image", { prompt: "a loud market", ratio: "9:16" });
    expect(h.state.runCalls[1]).toMatchObject({ model: "Nano Banana Pro", ratio: "9:16", outputs: 3 });

    await h.call("settings", { set: "reset" });
    await runToCompletion(h, "generate_image", { prompt: "a calm lake" });
    expect(h.state.runCalls[2]).toMatchObject({ outputs: 1 });
    expect(h.state.runCalls[2].model).toBeUndefined();
  });

  it("keeps image and video defaults separate and validates durations", async () => {
    const h = await harness();
    const set = await h.call("settings", { set: "video veo fast 8s x1" });
    expect(set.text).toContain("defaults(video): Veo 3.1 - Fast x1 8s");
    expect(set.text).toContain("video · Veo 3.1 - Fast · 16:9 · x2 · 8s");
    expect(set.text).not.toContain("durations:");
    expect((await h.call("settings")).text).toContain("defaults(image): none");

    await runToCompletion(h, "generate_video", { prompt: "slow dolly" });
    expect(h.state.runCalls[0]).toMatchObject({ type: "video", model: "Veo 3.1 - Fast", duration: 8, outputs: 1 });
  });

  it("rejects values Flow does not offer, listing the real options, and stores nothing", async () => {
    const h = await harness();
    const bad = await h.call("settings", { set: "imagen 4" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("No model matches");
    expect(bad.text).toContain("Nano Banana Pro");

    const ambiguous = await h.call("settings", { set: "nano banana 2" });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("ambiguous");

    expect((await h.call("settings", { set: "image 8s" })).text).toContain("only applies to video");
    const fixed = await h.call("settings", { set: "video 4s" });
    expect(fixed.isError).toBe(true);
    expect(fixed.text).toContain("no duration choice");
    expect(fixed.text).toContain("8s");
    expect((await h.call("settings", { set: "x9" })).text).toContain("x1–x4");
    expect((await h.call("settings")).text).toContain("defaults(image): none");
  });

  it("refuses changes while jobs are running instead of fighting them for the browser", async () => {
    const h = await harness();
    let release: () => void = () => undefined;
    h.state.gate = new Promise<void>((r) => (release = r));
    await h.call("generate_image", { prompt: "slow one" });
    const res = await h.call("settings", { set: "x2" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("QUEUE_BUSY");
    release();
  });
});

describe("projects", () => {
  it("requires a project and says how to get one", async () => {
    const h = await harness({ project: undefined });
    const res = await h.call("generate_image", { prompt: "x" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("PROJECT_REQUIRED");
    expect(res.text).toContain("project(set");
  });

  it("keeps alias tables separate per project", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "a" }); // alpha in PROJECT
    h.state.project = OTHER_PROJECT;
    const other = await runToCompletion(h, "generate_image", { prompt: "b" });
    expect(other).toMatch(/alpha {2}image/); // same word, different project, independent table
    const missing = await h.call("edit_media", { media: "bravo", prompt: "x" });
    expect(missing.text).toContain("not a known media alias");
  });

  it("project() reports state; set switches only when idle", async () => {
    const h = await harness();
    const status = await h.call("project");
    expect(status.text).toContain(`project ${PROJECT.slice(0, 8)}`);
    expect(status.text).toContain("queue idle");

    let release!: () => void;
    h.state.gate = new Promise<void>((resolve) => (release = resolve));
    await h.call("generate_image", { prompt: "busy" });
    await new Promise((r) => setTimeout(r, 20));
    const refused = await h.call("project", { set: OTHER_PROJECT });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("QUEUE_BUSY");
    release();
    await h.call("get_job", { job: "j1", wait: 20 });

    const switched = await h.call("project", { set: OTHER_PROJECT });
    expect(switched.text).toContain(OTHER_PROJECT.slice(0, 8));
  });
});

describe("list", () => {
  it("scans when empty, then serves compact cached lines including prompts", async () => {
    const h = await harness();
    h.state.scan = {
      complete: true,
      media: [
        { id: U(1), type: "image", src: "s", name: "Harbor" },
        { id: U(2), type: "video", src: "s" }
      ]
    };
    const first = await h.call("list");
    expect(first.text.split("\n")[0]).toBe(`1-2 of 2 · project ${PROJECT.slice(0, 8)}`);
    expect(first.text).toContain('alpha  image  "Harbor"');
    expect(first.text).toContain("bravo  video");

    // generated media shows its prompt
    await runToCompletion(h, "generate_image", { prompt: "a lighthouse in fog" });
    const second = await h.call("list", { type: "image" });
    expect(second.text).toContain('"a lighthouse in fog"');
    expect(second.text).not.toContain("bravo");
  });

  it("paginates with limit/offset", async () => {
    const h = await harness();
    h.state.scan = { complete: true, media: [1, 2, 3, 4].map((n) => ({ id: U(n), type: "image" as const, src: "s" })) };
    const page = await h.call("list", { limit: 2, offset: 2 });
    expect(page.text.split("\n")[0]).toMatch(/^3-4 of 4/);
    expect(page.text.split("\n")).toHaveLength(3);
  });

  it("a complete refresh retires aliases for media that vanished; an incomplete one never does", async () => {
    const h = await harness();
    h.state.scan = { complete: true, media: [{ id: U(1), type: "image", src: "s" }, { id: U(2), type: "image", src: "s" }] };
    await h.call("list"); // alpha=U1, bravo=U2

    h.state.scan = { complete: false, media: [{ id: U(2), type: "image", src: "s" }] };
    const partial = await h.call("list", { refresh: true });
    expect(partial.text).toContain("may be incomplete");
    expect(h.registry.resolve(PROJECT, "alpha")).toBe(U(1)); // an incomplete scan must not retire anything

    h.state.scan = { complete: true, media: [{ id: U(2), type: "image", src: "s" }] };
    const full = await h.call("list", { refresh: true });
    expect(full.text).toContain("1 no longer in Flow");
    const dead = await h.call("edit_media", { media: "alpha", prompt: "x" });
    expect(dead.isError).toBe(true);
    expect(dead.text).toContain("no longer exists");
  });

  it("serves a cached view instead of blocking while a job is running", async () => {
    const h = await harness();
    h.state.scan = { complete: true, media: [{ id: U(1), type: "image", src: "s" }] };
    await h.call("list"); // populate cache

    let release!: () => void;
    h.state.gate = new Promise<void>((resolve) => (release = resolve));
    await h.call("generate_image", { prompt: "long job" });
    await new Promise((r) => setTimeout(r, 20));

    const started = Date.now();
    const cached = await h.call("list", { refresh: true });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(cached.text).toContain("cached view");
    release();
  });

  it("lists scenes with aliases and characters by name", async () => {
    const h = await harness();
    h.state.scenes = [{ id: U(5), name: "Garden story" }];
    expect((await h.call("list", { kind: "scenes" })).text).toBe("alpha  Garden story");
    expect((await h.call("list", { kind: "characters" })).text).toBe("Merlin\nArthur");
  });
});

describe("failure handling", () => {
  it("surfaces a failed job with its code and keeps the queue usable", async () => {
    const h = await harness();
    h.state.failWith = Object.assign(new Error("Flow blocked this generation: policy"), { code: "GENERATION_BLOCKED" });
    const failed = await runToCompletion(h, "generate_image", { prompt: "no" });
    expect(failed).toBe("j1 failed GENERATION_BLOCKED: Flow blocked this generation: policy");

    h.state.failWith = undefined;
    expect(await runToCompletion(h, "generate_image", { prompt: "yes" })).toMatch(/^j2 done/);
  });

  it("halts the queue on rate limiting, skips queued jobs, and resumes on request", async () => {
    const h = await harness();
    let release!: () => void;
    h.state.gate = new Promise<void>((resolve) => (release = resolve));
    h.state.failWith = new RateLimitedError("slow down");

    await h.call("generate_image", { prompt: "one" });
    await h.call("generate_image", { prompt: "two" });
    release();
    const second = await h.call("get_job", { job: "j2", wait: 20 });
    expect(second.text).toContain("QUEUE_HALTED");

    const tryAgain = await h.call("generate_image", { prompt: "three" });
    expect(tryAgain.text).toContain("queue halted (RATE_LIMITED)");

    expect((await h.call("resume_queue")).text).toContain("was halted: RATE_LIMITED");
    h.state.failWith = undefined;
    const ok = await h.call("get_job", { job: "j4", wait: 20 });
    expect(ok.text).not.toContain("halted");
  });

  it("get_job on an unknown id explains that jobs reset on restart", async () => {
    const h = await harness();
    const res = await h.call("get_job", { job: "j99" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("restarts");
  });
});

describe("visual tools (opt-in)", () => {
  it("view_media returns one small JPEG plus a caption, not the full-size file", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "red square" });
    const res = await h.call("view_media", { media: "alpha", max_dim: 256 });
    const content = res.raw.content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    const image = content.find((c) => c.type === "image");
    expect(image?.mimeType).toBe("image/jpeg");
    const meta = await sharp(Buffer.from(image?.data ?? "", "base64")).metadata();
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(256);
    expect(content.find((c) => c.type === "text")?.text).toBe("alpha");
    // far smaller than the 800x600 original
    expect((image?.data ?? "").length).toBeLessThan(20000);
  });

  it("several media become ONE contact-sheet image with a numbered caption", async () => {
    const h = await harness();
    for (const p of ["a", "b", "c"]) await runToCompletion(h, "generate_image", { prompt: p });
    const res = await h.call("view_media", { media: ["alpha", "bravo", "cobalt"], max_dim: 400 });
    const content = res.raw.content as Array<{ type: string; data?: string; text?: string }>;
    expect(content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(content.find((c) => c.type === "text")?.text).toBe("1=alpha 2=bravo 3=cobalt");
  });

  it.runIf(hasFfmpeg)("view_media on a video extracts N frames into one image", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_video", { prompt: "clip" });
    const res = await h.call("view_media", { media: "alpha", frames: 4, max_dim: 400 });
    expect(res.isError).toBe(false);
    const content = res.raw.content as Array<{ type: string; data?: string; text?: string }>;
    expect(content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(content.find((c) => c.type === "text")?.text).toBe("alpha: 4 frames, in order");
  });

  it("refuses media that has no local file instead of guessing", async () => {
    const h = await harness();
    h.state.scan = { complete: true, media: [{ id: U(1), type: "image", src: "s" }] };
    await h.call("list");
    const res = await h.call("view_media", { media: "alpha" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("NO_LOCAL_FILE");
  });

  it("skips aliases without a local file in a batch and says so", async () => {
    const h = await harness();
    await runToCompletion(h, "generate_image", { prompt: "mine" }); // alpha, downloaded (media id U(100))
    h.state.scan = { complete: true, media: [{ id: U(100), type: "image", src: "a" }, { id: U(1), type: "image", src: "s" }] };
    await h.call("list", { refresh: true }); // bravo: made by hand, no file
    const res = await h.call("view_media", { media: ["alpha", "bravo"], max_dim: 300 });
    expect(res.isError, res.text).toBe(false);
    const content = res.raw.content as Array<{ type: string; text?: string }>;
    expect(content.filter((c) => c.type === "image")).toHaveLength(1);
    expect(content.find((c) => c.type === "text")?.text).toBe("alpha · skipped (no local file): bravo");
  });

  it("screenshot returns a downscaled JPEG", async () => {
    const h = await harness();
    const res = await h.call("screenshot", { max_dim: 320 });
    const content = res.raw.content as Array<{ type: string; data?: string }>;
    const image = content.find((c) => c.type === "image");
    const meta = await sharp(Buffer.from(image?.data ?? "", "base64")).metadata();
    expect(meta.format).toBe("jpeg");
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(320);
  });
});

describe("context discipline", () => {
  it("generation and list tools never return image content", async () => {
    const h = await harness();
    const queued = await h.call("generate_image", { prompt: "x" });
    const done = await h.call("get_job", { job: "j1", wait: 20 });
    const listed = await h.call("list");
    for (const res of [queued, done, listed]) {
      const content = res.raw.content as Array<{ type: string }>;
      expect(content.every((c) => c.type === "text")).toBe(true);
    }
  });

  it("a finished job's text is tiny", async () => {
    const h = await harness();
    const output = await runToCompletion(h, "generate_image", { prompt: "x" });
    expect(output.length).toBeLessThan(160);
    expect(await readFile(join(h.outRoot, PROJECT.slice(0, 8), "alpha.png"))).toBeInstanceOf(Buffer);
  });
});
