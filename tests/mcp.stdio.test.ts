import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "..");
const TSX = join(ROOT, "node_modules", ".bin", "tsx");

const open: Client[] = [];
afterEach(async () => {
  while (open.length) await open.pop()?.close();
});

async function connect(extraArgs: string[] = [], env: Record<string, string> = {}): Promise<Client> {
  const state = await mkdtemp(join(tmpdir(), "gflow-stdio-"));
  const transport = new StdioClientTransport({
    command: TSX,
    args: [join(ROOT, "src", "index.ts"), "mcp", ...extraArgs],
    cwd: ROOT,
    env: { ...(process.env as Record<string, string>), GFLOW_MCP_STATE: state, GFLOW_OUT_DIR: join(state, "out"), ...env },
    stderr: "ignore"
  });
  const client = new Client({ name: "stdio-test", version: "0" });
  await client.connect(transport); // fails if anything but JSON-RPC reaches stdout
  open.push(client);
  return client;
}

describe("gflow mcp (real process over stdio)", () => {
  it("speaks clean JSON-RPC and lists the tools, including the opt-in visual ones", async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("generate_image");
    expect(names).toContain("view_media");
    expect(client.getServerVersion()?.name).toBe("gflow");
    expect(client.getInstructions()).toContain("never inside prompt text");
  }, 60000);

  it("--no-visual removes the image-returning tools", async () => {
    const client = await connect(["--no-visual"]);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("generate_image");
    expect(names).not.toContain("view_media");
    expect(names).not.toContain("screenshot");
  }, 60000);

  it("GFLOW_VISUAL_TOOLS=0 does the same via the environment", async () => {
    const client = await connect([], { GFLOW_VISUAL_TOOLS: "0" });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("screenshot");
  }, 60000);
});
