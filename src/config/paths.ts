import { homedir } from "node:os";
import { resolve } from "node:path";

/**
 * Base directory for gflow state (browser profiles, MCP registry). Defaults to the current directory;
 * set GFLOW_HOME to anchor it, so `gflow auth login` and an MCP client launched from a different
 * project folder see the same signed-in profile.
 */
export function gflowHome(): string {
  return resolve(process.env.GFLOW_HOME ?? process.cwd());
}

export function resolveProfileDir(profile: string): string {
  return resolve(gflowHome(), ".gflow", "profiles", profile);
}

export function resolveOutputDir(outDir: string): string {
  return resolve(process.cwd(), outDir);
}

export function defaultCacheDir(): string {
  return resolve(homedir(), ".cache", "gflow");
}
