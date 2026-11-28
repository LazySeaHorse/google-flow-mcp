import { join, resolve } from "node:path";
import { gflowHome } from "../config/paths.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { BrowserChannel } from "../browser/session.js";
import { createRealBackend } from "./backend.js";
import { MediaCatalog } from "./catalog.js";
import { AliasRegistry } from "./registry.js";
import { createGflowMcp } from "./server.js";

export interface McpMainOptions {
  profile: string;
  headed: boolean;
  browser: BrowserChannel;
  /** Register view_media/screenshot. Also disabled by GFLOW_VISUAL_TOOLS=0. */
  visual: boolean;
  version: string;
}

/**
 * Run the gflow MCP server over stdio until the client disconnects.
 *
 * Protocol traffic owns stdout, so nothing here (or in the code it calls) may write to stdout;
 * diagnostics go to stderr.
 *
 * State lives next to the browser profile, under `.gflow/mcp/` in GFLOW_HOME (default: the working
 * directory; override just this with GFLOW_MCP_STATE). Outputs go to `./gflow-output/<project>/` (override with GFLOW_OUT_DIR).
 */
/** Pause between consecutive jobs. Default 6s; GFLOW_JOB_GAP_MS=0 disables it. */
function jobGapMs(): number {
  const raw = process.env.GFLOW_JOB_GAP_MS;
  const value = raw === undefined || raw.trim() === "" ? 6000 : Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : 6000;
}

export async function runMcpServer(options: McpMainOptions): Promise<void> {
  const stateDir = resolve(process.env.GFLOW_MCP_STATE ?? join(gflowHome(), ".gflow", "mcp"));
  const outRoot = resolve(process.env.GFLOW_OUT_DIR ?? join(process.cwd(), "gflow-output"));
  const visualTools = options.visual && process.env.GFLOW_VISUAL_TOOLS !== "0";

  const backend = createRealBackend({ profile: options.profile, headed: options.headed, browser: options.browser });
  const { server } = createGflowMcp({
    backend,
    registry: new AliasRegistry({ filePath: join(stateDir, "registry.json") }),
    catalog: new MediaCatalog(join(stateDir, "catalog.json")),
    outRoot,
    visualTools,
    jobGapMs: jobGapMs(),
    version: options.version
  });

  const transport = new StdioServerTransport();
  const closed = new Promise<void>((resolveClosed) => {
    transport.onclose = resolveClosed;
  });

  const shutdown = (): void => {
    void backend.close().finally(() => process.exit(0));
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  // The SDK's stdio transport does not notice the client going away. Without this, the open Chrome connection keeps
  // the process alive as an orphan after the MCP client exits (and, without one, Node exits with an
  // "unsettled top-level await" warning instead of closing cleanly).
  process.stdin.once("end", shutdown);
  process.stdin.once("close", shutdown);

  await server.connect(transport);
  console.error(`gflow mcp: ready (profile=${options.profile}, visual tools ${visualTools ? "on" : "off"})`);
  await closed;
  await backend.close();
}
