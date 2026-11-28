import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BrowserContext, Route } from "playwright";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { BrowserSession } from "../src/browser/session.js";
import { createRealBackend, type FlowBackend } from "../src/mcp/backend.js";
import { MediaCatalog } from "../src/mcp/catalog.js";
import { AliasRegistry } from "../src/mcp/registry.js";
import { createGflowMcp } from "../src/mcp/server.js";

/**
 * Integration test: the REAL backend (Playwright + gflow's own page classes) and the REAL MCP server,
 * driven over MCP, against a fake Flow served through request interception. It checks the things the
 * mocked-backend tests cannot: project pinning by URL, never creating a project, recovery from
 * sub-views, aliasing real generation results, lazy-grid scanning, and eviction detection.
 */

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const BASE = "https://flow.google.com";
// Current Flow serves tiles from opaque /asb/<token> URLs and exposes the media UUID as data-media-id.
const MEDIA_URL = "https://flow.google.com/asb";

interface FakeStore {
  projects: Record<string, { name: string; media: string[] }>;
  newProjectClicks: number;
  png: Buffer;
}

function dashboardHtml(store: FakeStore): string {
  const cards = Object.entries(store.projects)
    .map(([id, p]) => `<div class="card"><a href="/project/${id}"><span>thumb</span></a><span>${p.name}</span></div>`)
    .join("");
  return `<!doctype html><html><body><main>
    <button id="np" onclick="fetch('/__api/new')">New project</button>${cards}</main></body></html>`;
}

function projectHtml(id: string, store: FakeStore): string {
  const media = JSON.stringify(store.projects[id].media);
  const pngB64 = store.png.toString("base64");
  return `<!doctype html><html><body><main>
  <div id="prompt" role="textbox" contenteditable="true" aria-label="Prompt"></div>
  <button id="create" type="submit" aria-label="Start generation" disabled>arrow_forward</button>
  <section id="results"></section>
  <div id="grid" style="height:140px;overflow-y:auto;border:1px solid #999"></div>
</main><script>
  const PROJECT = ${JSON.stringify(id)};
  const MEDIA = ${media};
  const PNG = "${pngB64}";
  const mediaUrl = (n) => "${MEDIA_URL}/tok-" + n;
  const tag = (el, n) => { el.src = mediaUrl(n); el.setAttribute("data-media-id", n); };
  const grid = document.getElementById("grid");
  let shown = 0;
  function more() {                       // lazy grid: 4 items at a time as you scroll to the end
    for (const n of MEDIA.slice(shown, shown + 4)) {
      const img = document.createElement("img");
      tag(img, n);
      img.style.cssText = "width:60px;height:60px;display:block";
      grid.appendChild(img);
    }
    shown += Math.min(4, MEDIA.length - shown);
  }
  more();
  grid.addEventListener("scroll", () => { if (grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 5) more(); });

  const prompt = document.getElementById("prompt");
  const create = document.getElementById("create");
  prompt.addEventListener("input", () => { create.disabled = prompt.textContent.trim().length === 0; });
  create.addEventListener("click", async () => {
    if (create.disabled) return;
    const name = await (await fetch("/__api/create?project=" + PROJECT)).text();
    const tile = document.createElement("img");
    tag(tile, name);
    tile.style.cssText = "width:60px;height:60px";
    tile.addEventListener("click", () => {
      document.querySelectorAll("[role=dialog]").forEach((d) => d.remove());
      const overlay = document.createElement("div");
      overlay.setAttribute("role", "dialog");
      overlay.innerHTML = '<button type="button" aria-haspopup="menu" data-dl>download Download</button>' +
        '<div role="menu" hidden><div role="menuitem" data-q="original">1K Original size</div></div>';
      document.body.appendChild(overlay);
      const menu = overlay.querySelector("[role=menu]");
      overlay.querySelector("[data-dl]").addEventListener("click", () => { menu.hidden = false; });
      overlay.querySelector("[role=menuitem]").addEventListener("click", () => {
        const bytes = Uint8Array.from(atob(PNG), (c) => c.charCodeAt(0));
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([bytes], { type: "image/png" }));
        a.download = name + ".png";
        document.body.appendChild(a);
        a.click();
      });
    });
    document.getElementById("results").appendChild(tile);
  });
</script></body></html>`;
}

async function installFakeFlow(context: BrowserContext, store: FakeStore): Promise<void> {
  // `await` + discard: route() resolves to void in older Playwright and to a Disposable in newer ones.
  await context.route("https://flow.google.com/**", async (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const html = (body: string): Promise<void> => route.fulfill({ contentType: "text/html", body });

    if (path === "/") return html(dashboardHtml(store));
    const sub = path.match(/^\/project\/([0-9a-f-]+)(\/[a-z-]+)?$/);
    if (sub && store.projects[sub[1]]) {
      if (sub[2]) {
        // a sub-view (e.g. /characters): has a textbox but NO create button, like a different screen
        return html(`<!doctype html><html><body><div role="textbox" contenteditable="true"></div><h1>${sub[2]}</h1></body></html>`);
      }
      return html(projectHtml(sub[1], store));
    }
    if (path.startsWith("/asb/")) {
      return route.fulfill({ contentType: "image/png", body: store.png });
    }
    if (path === "/__api/create") {
      const id = url.searchParams.get("project") ?? "";
      const name = randomUUID();
      store.projects[id].media.unshift(name);
      return route.fulfill({ contentType: "text/plain", body: name });
    }
    if (path === "/__api/new") {
      store.newProjectClicks += 1;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404, body: "not found" });
  });
}

let store: FakeStore;
let backend: FlowBackend;
let session: BrowserSession;
let client: Client;
let outRoot: string;
let registry: AliasRegistry;
let homeBefore: string | undefined;

async function call(name: string, args: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean; raw: { content: unknown } }> {
  const raw = await client.callTool({ name, arguments: args });
  const text = (raw.content as Array<{ type: string; text?: string }>).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  return { text, isError: raw.isError === true, raw: raw as unknown as { content: unknown } };
}

async function finish(tool: string, args: Record<string, unknown>): Promise<string> {
  const queued = await call(tool, args);
  expect(queued.isError, queued.text).toBe(false);
  const done = await call("get_job", { job: queued.text.split(" ")[0], wait: 40 });
  return done.text;
}

beforeAll(async () => {
  homeBefore = process.env.GFLOW_HOME;
  process.env.GFLOW_HOME = await mkdtemp(join(tmpdir(), "gflow-home-"));
  outRoot = await mkdtemp(join(tmpdir(), "gflow-out-"));

  const png = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 30, g: 120, b: 200 } } }).png().toBuffer();
  store = {
    png,
    newProjectClicks: 0,
    projects: {
      [A]: { name: "Alpha Studio", media: Array.from({ length: 11 }, () => randomUUID()) },
      [B]: { name: "Second Cut", media: [] }
    }
  };

  backend = createRealBackend({
    profile: "itest",
    headed: false,
    browser: "chromium",
    onSession: async (opened) => {
      session = opened;
      await installFakeFlow(opened.context, store);
      // The user already has Flow open on project A when the server starts.
      await opened.page.goto(`${BASE}/project/${A}`);
    }
  });

  registry = new AliasRegistry();
  const { server } = createGflowMcp({ backend, registry, catalog: new MediaCatalog(), outRoot, visualTools: true });
  client = new Client({ name: "itest", version: "0" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
}, 60000);

afterAll(async () => {
  await client?.close();
  await backend?.close();
  if (homeBefore === undefined) delete process.env.GFLOW_HOME;
  else process.env.GFLOW_HOME = homeBefore;
});

describe("real backend against a fake Flow", () => {
  it("adopts the project the user already has open, without navigating away", async () => {
    const status = await call("project");
    expect(status.text).toContain(`project ${A.slice(0, 8)}`);
    expect(session.page.url()).toBe(`${BASE}/project/${A}`);
  }, 60000);

  it("generates through the real FlowPage, aliases the result, and saves <alias>.png", async () => {
    const done = await finish("generate_image", { prompt: "a quiet harbor at dawn" });
    const [header, line] = done.split("\n");
    expect(header).toMatch(/^j1 done \d+s$/);
    expect(line).toMatch(/^[a-z]+ {2}image {2}.*\.png$/);

    const alias = line.split(" ")[0];
    const file = join(outRoot, A.slice(0, 8), `${alias}.png`);
    expect(existsSync(file)).toBe(true);
    const bytes = await readFile(file);
    expect(bytes.subarray(1, 4).toString()).toBe("PNG"); // genuine PNG delivered by the page's own Download button
    expect(done).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/); // UUID never leaks into tool output
  }, 60000);

  it("returns to the project root first when the tab was left in a sub-view", async () => {
    await session.page.goto(`${BASE}/project/${A}/characters`);
    const done = await finish("generate_image", { prompt: "second image" });
    expect(done).toMatch(/^j2 done/);
    expect(session.page.url()).toBe(`${BASE}/project/${A}`);
  }, 60000);

  it("scans a lazily-loading grid to its end and reports every item (complete)", async () => {
    // 11 seeded + 2 generated (the fake persists them server-side, like Flow does)
    const listed = await call("list", { refresh: true, limit: 100 });
    expect(listed.isError, listed.text).toBe(false);
    expect(listed.text.split("\n")[0]).toBe(`1-13 of 13 · project ${A.slice(0, 8)}`);
    expect(listed.text).not.toContain("incomplete");
    expect(listed.text).toContain('"a quiet harbor at dawn"');
  }, 90000);

  it("retires aliases only for media that really vanished from a COMPLETE scan", async () => {
    const removed = store.projects[A].media.splice(-3); // Flow evicts the 3 oldest
    expect(removed).toHaveLength(3);
    const listed = await call("list", { refresh: true, limit: 100 });
    expect(listed.text).toContain("3 no longer in Flow");
    expect(listed.text.split("\n")[0]).toBe(`1-10 of 10 · project ${A.slice(0, 8)}`);
    const dead = registry.liveEntries(A).length;
    expect(dead).toBe(10);
  }, 90000);

  it("switches project by name, pins by id, and keeps alias tables separate", async () => {
    const switched = await call("project", { set: "Second Cut" });
    expect(switched.text).toContain(`project ${B.slice(0, 8)}`);

    const done = await finish("generate_image", { prompt: "in the other project" });
    const alias = done.split("\n")[1].split(" ")[0];
    expect(existsSync(join(outRoot, B.slice(0, 8), `${alias}.png`))).toBe(true);
    // B's very first alias is the first word of the list, as A's was: independent tables
    const firstInA = registry.liveEntries(A).length > 0;
    expect(firstInA).toBe(true);
    expect(registry.liveEntries(B)).toHaveLength(1);
  }, 90000);

  it("refuses an unknown project instead of creating one, and never clicks 'New project'", async () => {
    const res = await call("project", { set: "Does Not Exist" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Could not find a Flow project");
    expect(store.newProjectClicks).toBe(0);
  }, 60000);

  it("screenshot returns a real downscaled JPEG of the live tab", async () => {
    const res = await call("screenshot", { max_dim: 300 });
    const image = (res.raw.content as Array<{ type: string; data?: string }>).find((c) => c.type === "image");
    const meta = await sharp(Buffer.from(image?.data ?? "", "base64")).metadata();
    expect(meta.format).toBe("jpeg");
    expect(Math.max(meta.width ?? 0, meta.height ?? 0)).toBeLessThanOrEqual(300);
  }, 60000);

  it("view_media decodes a result produced by the real pipeline", async () => {
    const live = registry.liveEntries(B)[0].alias;
    const res = await call("view_media", { media: live, max_dim: 128 });
    expect(res.isError, res.text).toBe(false);
    expect((res.raw.content as Array<{ type: string }>).some((c) => c.type === "image")).toBe(true);
  }, 60000);
});
