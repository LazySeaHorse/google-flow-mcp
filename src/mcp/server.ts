import { existsSync, statSync } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  CreditLimitError,
  GFlowError,
  LoginRequiredError,
  ManualActionRequiredError,
  RateLimitedError,
  UiContractError
} from "../errors.js";
import type { FlowArtifact, UploadedFile } from "../flow/types.js";
import { parseImageJob, parseVideoJob } from "../jobs/schema.js";
import type { FlowBackend } from "./backend.js";
import type { MediaCatalog } from "./catalog.js";
import { assertPromptClean } from "./guard.js";
import { formatSettings, parseSettings, validateChanges, type Defaults, type Mode } from "./settings.js";
import { SerialQueue, type JobRecord } from "./queue.js";
import type { AliasRegistry } from "./registry.js";
import { contactSheet, extractFrames, imageSize, MAX_FRAMES, toSmallJpeg } from "./visual.js";

// --------------------------------------------------------------------------- public surface

export interface ServerDeps {
  backend: FlowBackend;
  registry: AliasRegistry;
  catalog: MediaCatalog;
  /** Absolute directory under which per-project output folders are created. */
  outRoot: string;
  /** Register the opt-in tools that return pixels (view_media, screenshot). */
  visualTools: boolean;
  version?: string;
  queue?: SerialQueue;
  /** Minimum pause between consecutive jobs when no queue is injected (default 0). */
  jobGapMs?: number;
}

export interface GflowMcp {
  server: McpServer;
  queue: SerialQueue;
}

/**
 * Errors after which retrying immediately is pointless or harmful (login wall, rate limit, no credits,
 * UI changed). Note GenerationBlockedError is deliberately NOT here: a blocked prompt is a per-prompt
 * failure, and the next, different prompt may well succeed.
 */
export function isQueueHardStop(error: unknown): boolean {
  return (
    error instanceof LoginRequiredError ||
    error instanceof ManualActionRequiredError ||
    error instanceof UiContractError ||
    error instanceof RateLimitedError ||
    error instanceof CreditLimitError
  );
}

const INSTRUCTIONS =
  "Controls Google Flow in the user's own browser window, which they are already watching. " +
  "Media are named by short alias words (e.g. 'ledger'); pass them only in media/ref parameters, never inside prompt text. " +
  "Generation runs as background jobs: submit, then poll get_job (several ids at once). " +
  "Call settings first to see the models/ratios Flow offers and to set defaults in one terse string; generate_image takes a list of prompts to batch. " +
  "Tools return text and file paths only; images come back solely from view_media/screenshot, so call those only when the user asks or visual verification is truly needed.";

// --------------------------------------------------------------------------- small helpers

const text = (value: string): CallToolResult => ({ content: [{ type: "text", text: value }] });

function failure(error: unknown): CallToolResult {
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof GFlowError ? error.code : undefined;
  // Alias errors and guard errors already read well; other coded errors get their code as a prefix.
  const prefixed = code && !message.startsWith(code) && !/^"?[\w-]+"? (is not|no longer)/.test(message) ? `${code}: ${message}` : message;
  return { isError: true, content: [{ type: "text", text: prefixed }] };
}

async function guarded(fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (error) {
    return failure(error);
  }
}

const truncate = (value: string, max: number): string => (value.length <= max ? value : `${value.slice(0, max - 1)}…`);
const oneLine = (value: string): string => value.replace(/\s+/g, " ").trim();

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}

const shortId = (projectId: string): string => projectId.slice(0, 8);

// --------------------------------------------------------------------------- job output model

interface JobItem {
  alias?: string;
  type: "image" | "video" | "scene";
  path: string;
  /** "1376x768" for images, so a wrong ratio is visible without looking at the picture. */
  size?: string;
}

interface JobOutput {
  items: JobItem[];
  /** Extra one-line facts (e.g. scene length). */
  note?: string;
}

// --------------------------------------------------------------------------- server

export function createGflowMcp(deps: ServerDeps): GflowMcp {
  const { backend, registry, catalog } = deps;
  const queue = deps.queue ?? new SerialQueue({ isHardStop: isQueueHardStop, gapMs: deps.jobGapMs });
  const server = new McpServer(
    { name: "gflow", version: deps.version ?? "0.0.0" },
    { instructions: INSTRUCTIONS }
  );

  let tmpCounter = 0;
  const tmpJobId = (): string => `mcp-${Date.now().toString(36)}-${++tmpCounter}`;
  // Relative to the working directory when that is shorter and stays inside it; otherwise the absolute path, so
  // an agent never gets "../../../../Users/..." to decode.
  const rel = (absolute: string): string => {
    const r = relative(process.cwd(), absolute);
    return r === "" || r.startsWith("..") ? absolute : r;
  };
  const outDirFor = (projectId: string): string => join(deps.outRoot, shortId(projectId));

  async function requireProject(): Promise<string> {
    const id = await backend.activeProjectId();
    if (!id) {
      throw new GFlowError(
        "PROJECT_REQUIRED",
        "No Flow project is selected. Open a project in the browser window, or call project(set=<name or id>)."
      );
    }
    return id;
  }

  /** Alias for a media id, allocating one if needed. */
  const aliasOf = (projectId: string, mediaId: string): string => registry.aliasFor(projectId, mediaId);

  /** A local file for an alias (previously downloaded by us) or an existing path. */
  function resolveFile(projectId: string, ref: string): string {
    if (existsSync(ref)) return resolve(ref);
    const uuid = registry.resolve(projectId, ref);
    const info = catalog.get(projectId, uuid);
    if (info?.path && existsSync(info.path)) return info.path;
    throw new GFlowError(
      "NO_LOCAL_FILE",
      `"${ref}" has no local file (it was not generated through this server). Pass a file path instead.`
    );
  }

  /** True for a local file path (has a directory part or an image extension), false for an alias word. */
  const isPathLike = (ref: string): boolean => /[\\/]/.test(ref) || /\.(png|jpe?g|webp|gif)$/i.test(ref);

  /** Absolute paths of local images to upload; fails fast on a missing file or an unsupported type. */
  function resolveUploadPaths(files: string[]): string[] {
    return files.map((file) => {
      const abs = resolve(file);
      if (!existsSync(abs)) throw new GFlowError("NO_LOCAL_FILE", `File not found: ${file}`);
      if (!/\.(png|jpe?g|webp)$/i.test(abs)) throw new GFlowError("BAD_FILE", `${basename(abs)}: only png, jpg and webp images can be uploaded.`);
      return abs;
    });
  }

  /**
   * Files already uploaded to a project, by path + size + mtime. A job that passes the same file path as a
   * reference again reuses that upload instead of adding another copy of the image to the project each time.
   */
  const uploadedFiles = new Map<string, string>();
  const uploadKey = (projectId: string, file: string): string => {
    const st = statSync(file);
    return `${projectId}|${file}|${st.size}|${st.mtimeMs}`;
  };

  /** Give uploaded files aliases. The original file is the local copy (nothing is moved or renamed). */
  async function registerUploads(projectId: string, uploaded: UploadedFile[]): Promise<JobOutput> {
    const items: JobItem[] = [];
    for (const { file, mediaId } of uploaded) {
      uploadedFiles.set(uploadKey(projectId, file), mediaId);
      const alias = aliasOf(projectId, mediaId);
      catalog.set(projectId, mediaId, { type: "image", path: file, prompt: `uploaded ${basename(file)}` });
      items.push({ alias, type: "image", path: rel(file), size: await imageSize(file) });
    }
    return { items };
  }

  /**
   * Give freshly generated artifacts their aliases, rename their files to `<alias>.<ext>`,
   * and record what we know about them.
   */
  async function finalize(
    projectId: string,
    artifacts: FlowArtifact[],
    meta: { prompt?: string; model?: string; ratio?: string; duration?: number; type?: "image" | "video" }
  ): Promise<JobOutput> {
    const items: JobItem[] = [];
    for (const artifact of artifacts) {
      const type = artifact.type ?? meta.type ?? "image";
      if (!artifact.mediaId) {
        items.push({ type, path: rel(artifact.path) });
        continue;
      }
      // A new job can never produce media we already hold a file for. If it seems to, the job picked up an old tile
      // instead of its own result: say so rather than reporting success with a previous image (and do not overwrite
      // the earlier file/metadata).
      const known = catalog.get(projectId, artifact.mediaId);
      if (known?.path && existsSync(known.path)) {
        const earlier = registry.peekAlias(projectId, artifact.mediaId) ?? "an earlier image";
        throw new GFlowError("STALE_RESULT", `Flow returned "${earlier}", which already existed, so this job's own image was not captured. Run it again.`);
      }
      const alias = aliasOf(projectId, artifact.mediaId);
      const dir = outDirFor(projectId);
      await mkdir(dir, { recursive: true });
      const target = join(dir, `${alias}${extname(artifact.path)}`);
      const metaTarget = join(dir, `${alias}.json`);
      await rename(artifact.path, target).catch(() => undefined);
      await rename(artifact.metadataPath, metaTarget).catch(() => undefined);
      const finalPath = existsSync(target) ? target : artifact.path;
      catalog.set(projectId, artifact.mediaId, {
        type,
        path: finalPath,
        prompt: meta.prompt,
        model: meta.model,
        ratio: meta.ratio,
        duration: meta.duration
      });
      items.push({ alias, type, path: rel(finalPath), size: type === "image" ? await imageSize(finalPath) : undefined });
    }
    return { items };
  }

  function queuedMessage(input: JobRecord | JobRecord[], outputs?: number): string {
    const records = Array.isArray(input) ? input : [input];
    const ahead = queue.pending - records.length;
    let message = `${records.map((r) => r.id).join(",")} queued (${records[0].kind}${outputs !== undefined ? `, x${outputs} each` : ""})${ahead > 0 ? `, ${ahead} ahead` : ""}`;
    if (queue.haltReason) message += `\nqueue halted (${queue.haltReason}): fix the cause, then call resume_queue and resubmit.`;
    return message;
  }

  function formatJob(record: JobRecord): string {
    const now = Date.now();
    switch (record.state) {
      case "queued":
        return `${record.id} queued (${record.kind})`;
      case "running":
        return `${record.id} running ${formatDuration(now - (record.startedAt ?? record.createdAt))}`;
      case "failed":
        return `${record.id} failed ${record.error?.code ?? "ERROR"}: ${record.error?.message ?? "unknown error"}`;
      case "done": {
        const output = record.result as JobOutput | undefined;
        const header = `${record.id} done ${formatDuration((record.finishedAt ?? now) - (record.startedAt ?? record.createdAt))}${
          output?.note ? ` · ${output.note}` : ""
        }`;
        const lines = (output?.items ?? []).map((item) => `${item.alias ?? "?"}  ${item.type}  ${item.size ? `${item.size}  ` : ""}${item.path}`);
        return [header, ...lines].join("\n");
      }
    }
  }

  const haltedSuffix = (): string =>
    queue.haltReason ? `\nqueue halted (${queue.haltReason}): fix the cause, then call resume_queue.` : "";

  // ======================================================================= generation tools

  // Session defaults set through `settings`; explicit generate_* arguments always win.
  const defaults: Record<Mode, Defaults> = { image: {}, video: {} };

  const ratio = z.enum(["16:9", "4:3", "1:1", "3:4", "9:16"]);
  const force = z.boolean().optional().describe("Skip the check that blocks alias words inside prompts");

  server.registerTool(
    "generate_image",
    {
      title: "Generate image",
      description:
        "Queue image generation in Flow. prompt may be a list: one job per prompt, same settings. Returns job id(s) immediately; poll get_job. Never put media aliases in a prompt.",
      inputSchema: {
        prompt: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(12)]),
        model: z.string().optional().describe("Loose name; see settings() for the choices"),
        ratio: ratio.optional(),
        outputs: z.number().int().min(1).max(4).optional().describe("Images per prompt. Default 1. Raise it only when the user asks for more"),
        thinking: z.enum(["low", "medium", "high"]).optional().describe("Thinking level, for models that have one (paid plans)"),
        characters: z.array(z.string()).optional().describe("Saved character names to reference"),
        refs: z.array(z.string()).max(10).optional().describe("Reference images: aliases of project images, or local file paths (uploaded first)"),
        upscale: z.enum(["2k", "4k"]).optional(),
        force
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    (args) =>
      guarded(async () => {
        const projectId = await requireProject();
        // Resolve aliases now so an unknown one fails immediately, not minutes into the queue.
        const refs = args.refs ?? [];
        const allPaths = resolveUploadPaths(refs.filter(isPathLike));
        const reused = allPaths.map((f) => uploadedFiles.get(uploadKey(projectId, f)));
        const filePaths = allPaths.filter((_, i) => reused[i] === undefined);
        const ingredients = [
          ...refs.filter((ref) => !isPathLike(ref)).map((ref) => registry.resolve(projectId, ref)),
          ...reused.filter((id): id is string => id !== undefined)
        ];
        // Local files are uploaded once per call, by whichever job runs first, then shared by the whole batch.
        let uploads: Promise<UploadedFile[]> | undefined;
        const prompts = Array.isArray(args.prompt) ? args.prompt : [args.prompt];
        // Validate every prompt before queuing any, so a bad one does not leave a half-submitted batch.
        for (const prompt of prompts) assertPromptClean(prompt, registry.liveAliases(projectId), args.force);
        const d = defaults.image;
        const model = args.model ?? d.model;
        const ratioChoice = args.ratio ?? d.ratio;
        const records = prompts.map((prompt) => {
          const job = parseImageJob({
            type: "image",
            id: tmpJobId(),
            prompt,
            model,
            ratio: ratioChoice,
            outputs: args.outputs ?? d.outputs ?? 1,
            thinking: args.thinking ?? d.thinking,
            character: args.characters ?? [],
            ingredients,
            upscale: args.upscale
          });
          return queue.submit("image", truncate(oneLine(prompt), 40), async () => {
            const pid = await backend.ensureProject({ root: true, fresh: true });
            const { flow } = await backend.automations();
            let runnable = job;
            if (filePaths.length > 0) {
              uploads ??= flow.uploadFiles(filePaths);
              const uploaded = await uploads;
              await registerUploads(pid, uploaded);
              runnable = { ...job, ingredients: [...job.ingredients, ...uploaded.map((u) => u.mediaId)] };
            }
            const result = await flow.runJob({ job: runnable, outDir: outDirFor(pid) });
            const out = await finalize(pid, result.artifacts, { prompt, model, ratio: ratioChoice, type: "image" });
            return result.notes?.length ? { ...out, note: result.notes.join("; ") } : out;
          });
        });
        return text(queuedMessage(records, args.outputs ?? d.outputs ?? 1));
      })
  );

  server.registerTool(
    "generate_video",
    {
      title: "Generate video",
      description:
        "Queue a video generation in Flow. Returns a job id immediately; poll get_job (videos can take many minutes). start_frame/end_frame accept a media alias or a file path.",
      inputSchema: {
        prompt: z.string().min(1),
        model: z.string().optional().describe("Loose name; see settings(set=\"video\") for the choices"),
        ratio: z.enum(["16:9", "9:16"]).optional(),
        duration: z.number().int().min(1).max(30).optional().describe("Seconds, within the range settings shows (paid plans: 3-15; free: fixed)"),
        resolution: z.string().regex(/^\d{3,4}p$/).optional().describe("e.g. 720p; see settings"),
        outputs: z.number().int().min(1).max(4).optional().describe("Images per prompt. Default 1. Raise it only when the user asks for more"),
        start_frame: z.string().optional(),
        end_frame: z.string().optional(),
        characters: z.array(z.string()).optional().describe("Saved character names to reference"),
        upscale: z.enum(["2k", "4k"]).optional(),
        force
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    (args) =>
      guarded(async () => {
        const projectId = await requireProject();
        assertPromptClean(args.prompt, registry.liveAliases(projectId), args.force);
        const d = defaults.video;
        const model = args.model ?? d.model;
        const ratioChoice = args.ratio ?? d.ratio;
        const durationChoice = args.duration ?? d.duration;
        const resolutionChoice = args.resolution ?? d.resolution;
        const job = parseVideoJob({
          type: "video",
          id: tmpJobId(),
          prompt: args.prompt,
          model,
          ratio: ratioChoice,
          duration: durationChoice,
          resolution: resolutionChoice,
          outputs: args.outputs ?? d.outputs ?? 1,
          startFrame: args.start_frame ? resolveFile(projectId, args.start_frame) : undefined,
          endFrame: args.end_frame ? resolveFile(projectId, args.end_frame) : undefined,
          character: args.characters ?? [],
          upscale: args.upscale
        });
        const record = queue.submit("video", truncate(oneLine(args.prompt), 40), async () => {
          const pid = await backend.ensureProject({ root: true, fresh: true });
          const { flow } = await backend.automations();
          const result = await flow.runJob({ job, outDir: outDirFor(pid) });
          const out = await finalize(pid, result.artifacts, {
            prompt: args.prompt,
            model,
            ratio: ratioChoice,
            duration: durationChoice,
            type: "video"
          });
          return result.notes?.length ? { ...out, note: result.notes.join("; ") } : out;
        });
        return text(queuedMessage(record, args.outputs ?? defaults.video.outputs ?? 1));
      })
  );

  server.registerTool(
    "upload",
    {
      title: "Upload images",
      description:
        "Upload local image files (png, jpg, webp) into the active project. Returns a job id; the result gives one alias per file. Use the alias in refs, edit_media or view_media.",
      inputSchema: { files: z.array(z.string()).min(1).max(10).describe("Local file paths") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    (args) =>
      guarded(async () => {
        await requireProject();
        const files = resolveUploadPaths(args.files);
        const record = queue.submit("upload", truncate(files.map((f) => basename(f)).join(", "), 40), async () => {
          const pid = await backend.ensureProject({ root: true, fresh: true });
          const { flow } = await backend.automations();
          return registerUploads(pid, await flow.uploadFiles(files));
        });
        return text(queuedMessage(record));
      })
  );

  server.registerTool(
    "download",
    {
      title: "Download project images",
      description:
        "Save project images to local files: media made by hand in Flow, or one a job did not fetch. Returns a path per alias (images already on disk are returned as they are). upscale=2k also saves a 2K copy as <alias>-2k.",
      inputSchema: {
        media: z.array(z.string()).min(1).max(12).describe("Aliases to download"),
        upscale: z.enum(["2k"]).optional()
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    (args) =>
      guarded(async () => {
        const projectId = await requireProject();
        const wanted = args.media.map((ref) => {
          const mediaId = registry.resolve(projectId, ref);
          return { mediaId, alias: registry.peekAlias(projectId, mediaId) ?? ref, info: catalog.get(projectId, mediaId) };
        });
        // A 512 px .webp is the grid thumbnail an older fallback saved, not the image: fetch it again.
        const isPreview = async (path: string): Promise<boolean> => {
          if (!/\.webp$/i.test(path)) return false;
          const m = /(\d+)x(\d+)/.exec((await imageSize(path)) ?? "");
          return Boolean(m) && Math.max(Number(m?.[1]), Number(m?.[2])) <= 512;
        };
        const onDisk = new Set<string>();
        for (const w of wanted) if (w.info?.path && existsSync(w.info.path) && !(await isPreview(w.info.path))) onDisk.add(w.mediaId);
        const have = (w: (typeof wanted)[number]): boolean => onDisk.has(w.mediaId);
        // Nothing to fetch (everything is on disk, no upscale asked): answer without touching the browser.
        if (!args.upscale && wanted.every(have)) {
          const lines = await Promise.all(wanted.map(async (w) => `${w.alias}  ${w.info?.type ?? "image"}  ${(await imageSize(String(w.info?.path))) ?? ""}  ${rel(String(w.info?.path))}`.replace(/ {2}(?= {2})/, "")));
          return text(lines.join("\n"));
        }
        const record = queue.submit("download", truncate(wanted.map((w) => w.alias).join(", "), 40), async () => {
          const pid = await backend.ensureProject({ root: true, fresh: true });
          const { flow } = await backend.automations();
          const dir = outDirFor(pid);
          // 1K for what has no file yet; the 2K copies (named <alias>-2k) for everything when upscale is set.
          const need1k = wanted.filter((w) => !have(w));
          const items: JobItem[] = [];
          const notes: string[] = [];
          if (need1k.length > 0) {
            const got = await flow.downloadMedia(need1k.map((w) => ({ mediaId: w.mediaId, basename: w.alias })), "original", dir);
            for (const file of got) {
              const w = need1k.find((x) => x.mediaId === file.mediaId);
              if (!w) continue;
              const stale = w.info?.path;
              catalog.set(pid, w.mediaId, { type: "image", path: file.path, prompt: w.info?.prompt });
              if (stale && stale !== file.path && existsSync(stale)) await rm(stale, { force: true });
              items.push({ alias: w.alias, type: "image", path: rel(file.path), size: await imageSize(file.path) });
            }
          }
          if (args.upscale) {
            const got = await flow.downloadMedia(wanted.map((w) => ({ mediaId: w.mediaId, basename: `${w.alias}-2k` })), "2k", dir);
            for (const file of got) {
              const w = wanted.find((x) => x.mediaId === file.mediaId);
              if (!w) continue;
              if (file.quality !== "2k") notes.push(`${w.alias}: 2k not available, saved ${file.quality === "original" ? "1k" : file.quality}`);
              items.push({ alias: `${w.alias}-2k`, type: "image", path: rel(file.path), size: await imageSize(file.path) });
            }
          }
          return { items, note: notes.length > 0 ? notes.join("; ") : undefined } satisfies JobOutput;
        });
        return text(queuedMessage(record));
      })
  );

  server.registerTool(
    "edit_media",
    {
      title: "Edit media",
      description:
        "Queue an edit of an existing image/video in the project (media = alias). Returns a job id; poll get_job. Produces new media.",
      inputSchema: {
        media: z.string().describe("Alias of the media to edit"),
        prompt: z.string().min(1).describe("What to change"),
        ref_files: z.array(z.string()).optional().describe("Local files to attach as references"),
        force
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    (args) =>
      guarded(async () => {
        const projectId = await requireProject();
        assertPromptClean(args.prompt, registry.liveAliases(projectId), args.force);
        const mediaId = registry.resolve(projectId, args.media);
        const record = queue.submit("edit", truncate(oneLine(args.prompt), 40), async () => {
          const pid = await backend.ensureProject({ root: true, fresh: true });
          const { edit } = await backend.automations();
          const result = await edit.editMedia({
            mediaId,
            prompt: args.prompt,
            referenceImages: args.ref_files ?? [],
            fromProject: [],
            outDir: outDirFor(pid)
          });
          return finalize(pid, result.artifacts, { prompt: args.prompt });
        });
        return text(queuedMessage(record));
      })
  );

  server.registerTool(
    "extend_scene",
    {
      title: "Extend scene",
      description:
        "Queue a scenebuilder job: each prompt adds ~7s to a video; add_clips appends existing project videos. Start a new scene from a video (media) or continue one (scene) — exactly one. Returns a job id; poll get_job.",
      inputSchema: {
        media: z.string().optional().describe("Alias of the video to start a NEW scene from"),
        scene: z.string().optional().describe("Alias of an existing scene to continue"),
        prompts: z.array(z.string().min(1)).optional().describe("What happens next, one entry per extend, in order"),
        add_clips: z.array(z.string()).optional().describe("Aliases of project videos to append"),
        download: z.boolean().optional().describe("Download the combined scene video (default true)"),
        force
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    (args) =>
      guarded(async () => {
        if (Boolean(args.media) === Boolean(args.scene)) {
          throw new GFlowError("BAD_ARGS", "Pass exactly one of media (start a new scene) or scene (continue one).");
        }
        const projectId = await requireProject();
        const live = registry.liveAliases(projectId);
        for (const prompt of args.prompts ?? []) assertPromptClean(prompt, live, args.force);

        const mediaId = args.media ? registry.resolve(projectId, args.media) : undefined;
        const sceneId = args.scene ? registry.resolve(projectId, args.scene) : undefined;
        // Clips may be aliases or visible names; anything that is not a known alias passes through untouched.
        const addClips = (args.add_clips ?? []).map((ref) => {
          try {
            return registry.resolve(projectId, ref);
          } catch {
            return ref;
          }
        });
        const label = truncate(oneLine((args.prompts ?? [])[0] ?? "scene export"), 40);

        const record = queue.submit("scene", label, async () => {
          const pid = await backend.ensureProject();
          const { scenes } = await backend.automations();
          const result = await scenes.extendScene({
            id: tmpJobId(),
            mediaId,
            scene: sceneId,
            prompts: args.prompts ?? [],
            addClips,
            outDir: outDirFor(pid),
            download: args.download ?? true
          });
          const sceneAlias = result.sceneId ? aliasOf(pid, result.sceneId) : undefined;
          const items: JobItem[] = [];
          for (const artifact of result.artifacts) {
            let finalPath = artifact.path;
            if (sceneAlias) {
              const dir = outDirFor(pid);
              await mkdir(dir, { recursive: true });
              const target = join(dir, `${sceneAlias}${extname(artifact.path)}`);
              await rename(artifact.path, target).catch(() => undefined);
              await rename(artifact.metadataPath, join(dir, `${sceneAlias}.json`)).catch(() => undefined);
              if (existsSync(target)) finalPath = target;
            }
            items.push({ alias: sceneAlias, type: "scene", path: rel(finalPath) });
          }
          if (items.length === 0 && sceneAlias) items.push({ alias: sceneAlias, type: "scene", path: "(not downloaded)" });
          return { items, note: `scene ${sceneAlias ?? "?"} ${result.totalDuration}` } satisfies JobOutput;
        });
        return text(queuedMessage(record));
      })
  );

  server.registerTool(
    "create_character",
    {
      title: "Create character",
      description:
        "Queue creation of a reusable Flow character; reference it later by name in generate_* characters. Returns a job id.",
      inputSchema: {
        name: z.string().min(1),
        prompt: z.string().min(1).describe("Character description"),
        preset: z.enum(["familiar", "eccentric", "wicked", "fantastical", "professional", "wildcard"]).optional(),
        model: z.string().optional().describe("Loose model name, see settings()"),
        image_files: z.array(z.string()).optional().describe("Local reference image paths"),
        force
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
    },
    (args) =>
      guarded(async () => {
        const projectId = await requireProject();
        assertPromptClean(args.prompt, registry.liveAliases(projectId), args.force);
        const record = queue.submit("character", truncate(args.name, 40), async () => {
          const pid = await backend.ensureProject();
          const { characters } = await backend.automations();
          const result = await characters.createCharacter({
            prompt: args.prompt,
            name: args.name,
            preset: args.preset,
            model: args.model,
            images: args.image_files ?? [],
            fromProject: [],
            outDir: outDirFor(pid)
          });
          return { items: [], note: `character "${result.name}" created` } satisfies JobOutput;
        });
        return text(queuedMessage(record));
      })
  );

  // ======================================================================= status & inspection

  server.registerTool(
    "get_job",
    {
      title: "Job status",
      description:
        "Status of background job(s). On completion: one line per result (alias, type, file path). job: an id (j3), several (j1,j2), or omit for the latest 6. wait (seconds, max 55) blocks until they finish.",
      inputSchema: {
        job: z.string().optional().describe("Job id(s), comma-separated; omit for the latest 6"),
        wait: z.number().int().min(0).max(55).optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    (args) =>
      guarded(async () => {
        // No id: the most recent jobs only, so a long session does not replay its whole history on every poll.
        const ids = args.job ? args.job.split(/[\s,]+/).filter(Boolean) : queue.list().slice(-6).map((r) => r.id);
        if (ids.length === 0) return text("no jobs yet");
        // One wait budget shared by all ids: each is awaited in turn with whatever time is left.
        const deadline = Date.now() + (args.wait ?? 0) * 1000;
        const lines: string[] = [];
        let unfinished = false;
        for (const id of ids) {
          const record = await queue.wait(id, Math.max(0, deadline - Date.now()));
          if (!record) {
            if (args.job && ids.length === 1) return failure(new GFlowError("JOB_UNKNOWN", `No job "${id}". Jobs reset when the server restarts.`));
            lines.push(`${id} unknown (jobs reset when the server restarts)`);
            continue;
          }
          if (record.state === "queued" || record.state === "running") unfinished = true;
          lines.push(formatJob(record));
        }
        return text(lines.join("\n") + (unfinished ? haltedSuffix() : ""));
      })
  );

  server.registerTool(
    "cancel",
    {
      title: "Cancel queued jobs",
      description:
        "Cancel jobs that have not started yet: the given job ids, or every queued job when jobs is omitted. A job that is already running cannot be stopped; it finishes (or times out) on its own.",
      inputSchema: { jobs: z.string().optional().describe("Comma-separated job ids; omit to cancel all queued jobs") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    (args) =>
      guarded(async () => {
        const ids = args.jobs
          ? args.jobs.split(",").map((s) => s.trim()).filter(Boolean)
          : queue.list().filter((r) => r.state === "queued").map((r) => r.id);
        const cancelled = ids.filter((id) => queue.cancel(id));
        const running = queue.list().filter((r) => r.state === "running").map((r) => r.id);
        const lines = [cancelled.length > 0 ? `cancelled ${cancelled.join(",")}` : "nothing cancelled"];
        if (running.length > 0) lines.push(`${running.join(",")} is running and cannot be stopped`);
        return text(lines.join("\n"));
      })
  );

  server.registerTool(
    "resume_queue",
    {
      title: "Resume queue",
      description: "Resume the job queue after it halted (login wall, rate limit, no credits). Resubmit skipped jobs afterwards.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    () =>
      guarded(async () => {
        const reason = queue.haltReason;
        queue.resume();
        return text(reason ? `queue resumed (was halted: ${reason})` : "queue was not halted");
      })
  );

  server.registerTool(
    "settings",
    {
      title: "Generation settings",
      description:
        'Show or set generation defaults with a terse string, order-free: mode (image|video), model words, ratio (16:9), count (x1 is the default; use x2+ only when the user asks), duration (8s), or "reset". ' +
        'E.g. "image pro 1:1", "video veo fast 8s". Bare "video" just lists that mode\'s options. Defaults apply to generate_* calls that omit the value.',
      inputSchema: { set: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    (args) =>
      guarded(async () => {
        const parsed = parseSettings(args.set ?? "");
        const mode: Mode = parsed.mode ?? "image";
        const wantsValues = parsed.modelQuery !== undefined || Object.keys(parsed.changes).length > 0;
        const hasChanges = parsed.reset || wantsValues;
        if (queue.busy) {
          if (hasChanges) {
            return failure(new GFlowError("QUEUE_BUSY", "Jobs are running or queued; change settings once they finish."));
          }
          return text(`${formatSettings(mode, undefined, defaults[mode])}\n(Flow not queried while jobs run)`);
        }
        await requireProject();
        const info = await queue.exclusive(() => backend.readSettings(mode));
        if (parsed.reset) defaults[mode] = {};
        if (wantsValues) {
          const checked = validateChanges(mode, parsed, info);
          if (checked.error !== undefined) return failure(new GFlowError("BAD_SETTING", checked.error));
          defaults[mode] = { ...defaults[mode], ...checked.defaults };
        }
        return text(formatSettings(mode, info, defaults[mode]));
      })
  );

  server.registerTool(
    "project",
    {
      title: "Active project",
      description:
        "Show the active Flow project, or switch with set (a project id or part of its name). Media aliases are per project. A project id is found in whichever signed-in Google account owns it; account (0, 1, ...) limits the search to one.",
      inputSchema: { set: z.string().optional(), account: z.number().int().min(0).max(9).optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    (args) =>
      guarded(async () => {
        if (args.set) {
          if (queue.busy) {
            return failure(new GFlowError("QUEUE_BUSY", "Jobs are running or queued; switching projects now would disrupt them."));
          }
          const id = await queue.exclusive(() => backend.setProject(args.set as string, { account: args.account }));
          return text(`project ${shortId(id)} (${id})`);
        }
        const id = await backend.activeProjectId();
        const queueState = queue.haltReason
          ? `halted (${queue.haltReason})`
          : queue.busy
            ? `${queue.pending} pending`
            : "idle";
        if (!id) return text(`no project selected · queue ${queueState}\nOpen one in the browser, or pass set.`);
        return text(`project ${shortId(id)} (${id}) · ${registry.liveEntries(id).length} media tracked · queue ${queueState}`);
      })
  );

  server.registerTool(
    "list",
    {
      title: "List project assets",
      description:
        "List media, scenes or characters in the active project as compact text lines (alias, type, prompt). Media comes from the local cache unless refresh=true, which re-scans Flow (navigates the browser, so it waits for running jobs).",
      inputSchema: {
        kind: z.enum(["media", "scenes", "characters"]).optional(),
        type: z.enum(["image", "video"]).optional().describe("Filter media by type"),
        limit: z.number().int().min(1).max(100).optional().describe("Default 20"),
        offset: z.number().int().min(0).optional(),
        refresh: z.boolean().optional()
      },
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    (args) =>
      guarded(async () => {
        const kind = args.kind ?? "media";
        const limit = args.limit ?? 20;
        const offset = args.offset ?? 0;
        const projectId = await requireProject();

        if (kind === "characters") {
          if (queue.busy) return failure(new GFlowError("QUEUE_BUSY", "A job is running; try again when it finishes."));
          const names = await queue.exclusive(async () => {
            await backend.ensureProject();
            return (await backend.automations()).characters.listCharacters();
          });
          return text(names.length ? names.map((c) => c.name).join("\n") : "no characters");
        }

        if (kind === "scenes") {
          if (queue.busy) return failure(new GFlowError("QUEUE_BUSY", "A job is running; try again when it finishes."));
          const scenes = await queue.exclusive(async () => {
            const pid = await backend.ensureProject();
            const list = await (await backend.automations()).scenes.listScenes();
            registry.reconcile(pid, list.map((s) => s.id), { complete: false });
            return list;
          });
          const lines = scenes.map((s) => `${registry.peekAlias(projectId, s.id) ?? "?"}${s.name ? `  ${truncate(oneLine(s.name), 40)}` : ""}`);
          return text(lines.length ? lines.join("\n") : "no scenes");
        }

        // ---- media
        const notes: string[] = [];
        let rows: Array<{ uuid: string; alias: string }>;
        const mustScan = args.refresh === true || registry.liveEntries(projectId).length === 0;

        if (mustScan && queue.busy) {
          notes.push(`cached view (${queue.pending} job${queue.pending === 1 ? "" : "s"} running; rescan after they finish)`);
          rows = cachedRows(projectId);
        } else if (mustScan) {
          const scan = await queue.exclusive(async () => {
            await backend.ensureProject();
            return backend.scanMedia();
          });
          const result = registry.reconcile(projectId, scan.media.map((m) => m.id), { complete: scan.complete });
          catalog.remove(projectId, result.diedIds);
          for (const m of scan.media) catalog.set(projectId, m.id, { type: m.type, name: m.name });
          if (!scan.complete) notes.push("scan may be incomplete (could not confirm the end of the list)");
          if (result.died.length > 0) notes.push(`${result.died.length} no longer in Flow`);
          rows = scan.media.map((m) => ({ uuid: m.id, alias: registry.peekAlias(projectId, m.id) ?? "?" }));
        } else {
          rows = cachedRows(projectId);
        }

        const filtered = args.type ? rows.filter((r) => catalog.get(projectId, r.uuid)?.type === args.type) : rows;
        const page = filtered.slice(offset, offset + limit);
        const lines = page.map((row) => {
          const info = catalog.get(projectId, row.uuid);
          const parts = [row.alias, info?.type ?? "?"];
          if (info?.duration) parts.push(`${info.duration}s`);
          const label = info?.prompt ?? info?.name;
          return `${parts.join("  ")}${label ? `  "${truncate(oneLine(label), 50)}"` : ""}`;
        });
        const header = filtered.length === 0
          ? `no media · project ${shortId(projectId)}`
          : `${offset + 1}-${offset + page.length} of ${filtered.length} · project ${shortId(projectId)}`;
        return text([header, ...lines, ...notes.map((n) => `(${n})`)].join("\n"));
      })
  );

  /** Cached media rows for a project, newest first. */
  function cachedRows(projectId: string): Array<{ uuid: string; alias: string }> {
    return registry
      .liveEntries(projectId)
      .sort((a, b) => (catalog.get(projectId, b.uuid)?.createdAt ?? b.seenAt) - (catalog.get(projectId, a.uuid)?.createdAt ?? a.seenAt))
      .map((entry) => ({ uuid: entry.uuid, alias: entry.alias }));
  }

  // ======================================================================= opt-in visual tools

  if (deps.visualTools) {
    server.registerTool(
      "view_media",
      {
        title: "View media",
        description:
          "Returns an image of one or more downloaded results. COSTS CONTEXT: call only when the user asks to see something or you must visually verify. The user can already see results in the browser. Several media become one contact-sheet image. For video, frames=N returns N evenly spaced frames (needs ffmpeg).",
        inputSchema: {
          media: z.union([z.string(), z.array(z.string()).min(1).max(12)]).describe("Alias, or list of aliases"),
          max_dim: z.number().int().min(64).max(1568).optional().describe("Longest side in px, default 512"),
          frames: z.number().int().min(1).max(MAX_FRAMES).optional().describe("Video only, single media")
        },
        annotations: { readOnlyHint: true, openWorldHint: false }
      },
      (args) =>
        guarded(async () => {
          const projectId = await requireProject();
          const refs = Array.isArray(args.media) ? args.media : [args.media];

          // Unknown aliases are still an error, but media without a local file (made by hand in Flow) is skipped
          // and reported, so one such alias does not cost the agent the whole batch.
          const skipped: string[] = [];
          const resolved: Array<{ alias: string; path: string; type: "image" | "video" | "scene" }> = [];
          for (const ref of refs) {
            const uuid = registry.resolve(projectId, ref);
            const info = catalog.get(projectId, uuid);
            if (!info?.path || !existsSync(info.path)) skipped.push(ref);
            else resolved.push({ alias: registry.peekAlias(projectId, uuid) ?? ref, path: info.path, type: info.type });
          }
          if (resolved.length === 0) {
            throw new GFlowError("NO_LOCAL_FILE", `${skipped.map((s) => `"${s}"`).join(", ")}: no downloaded file to view (not generated through this server).`);
          }

          let jpeg: Buffer;
          let caption: string;
          if (resolved.length === 1) {
            const only = resolved[0];
            if (only.type === "video") {
              const frames = await extractFrames(only.path, args.frames ?? 1, args.max_dim);
              jpeg = await contactSheet(frames, args.max_dim);
              caption = frames.length > 1 ? `${only.alias}: ${frames.length} frames, in order` : only.alias;
            } else {
              jpeg = await toSmallJpeg(await readFile(only.path), args.max_dim);
              caption = only.alias;
            }
          } else {
            const tiles: Buffer[] = [];
            for (const item of resolved) {
              tiles.push(item.type === "video" ? (await extractFrames(item.path, 1, args.max_dim))[0] : await readFile(item.path));
            }
            jpeg = await contactSheet(tiles, args.max_dim);
            caption = resolved.map((item, i) => `${i + 1}=${item.alias}`).join(" ");
          }
          if (skipped.length > 0) caption += ` · skipped (no local file): ${skipped.join(", ")}`;
          return {
            content: [
              { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" },
              { type: "text", text: caption }
            ]
          };
        })
    );

    server.registerTool(
      "screenshot",
      {
        title: "Screenshot Flow",
        description:
          "Returns a screenshot of the Flow browser tab. COSTS CONTEXT: call only to debug something stuck or when the user asks what is on screen.",
        inputSchema: { max_dim: z.number().int().min(64).max(1568).optional().describe("Longest side in px, default 800") },
        annotations: { readOnlyHint: true, openWorldHint: false }
      },
      (args) =>
        guarded(async () => {
          const png = await backend.screenshot();
          const jpeg = await toSmallJpeg(png, args.max_dim ?? 800);
          return {
            content: [
              { type: "image", data: jpeg.toString("base64"), mimeType: "image/jpeg" },
              { type: "text", text: "flow tab" }
            ]
          };
        })
    );
  }

  return { server, queue };
}
