import { resolveModel } from "../flow/models.js";
import type { SettingsInfo } from "../flow/ui.js";

export type Mode = "image" | "video";

/** Per-mode defaults applied to generate_* calls that do not pass the value themselves. */
export interface Defaults {
  model?: string;
  ratio?: string;
  outputs?: number;
  duration?: number;
}

export interface ParsedSettings {
  mode?: Mode;
  reset: boolean;
  changes: Defaults;
  /** Words that could not be read as a mode/ratio/count/duration; they form the model query. */
  modelQuery?: string;
}

/**
 * Parse the terse settings string an agent passes, e.g. "video veo fast 16:9 8s x2" or "image pro 1:1 x4".
 * Tokens are recognised by shape, so order is free: a mode word, a ratio (16:9), a count (x2 / 2x), a
 * duration (8s), "reset"; whatever is left is the model name.
 */
export function parseSettings(input: string): ParsedSettings {
  const out: ParsedSettings = { reset: false, changes: {} };
  const rest: string[] = [];
  for (const token of input.trim().split(/\s+/).filter(Boolean)) {
    const lower = token.toLowerCase();
    let m: RegExpMatchArray | null;
    if (lower === "image" || lower === "video") out.mode = lower;
    else if (lower === "reset" || lower === "clear") out.reset = true;
    else if (/^\d+:\d+$/.test(lower)) out.changes.ratio = lower;
    else if ((m = lower.match(/^x(\d+)$|^(\d+)x$/))) out.changes.outputs = Number(m[1] ?? m[2]);
    else if ((m = lower.match(/^(\d+)s$/))) out.changes.duration = Number(m[1]);
    else rest.push(token);
  }
  if (rest.length > 0) out.modelQuery = rest.join(" ");
  return out;
}

/** Check parsed values against what Flow currently offers; returns the normalised defaults or an error. */
export function validateChanges(
  mode: Mode,
  parsed: ParsedSettings,
  info: SettingsInfo
): { defaults: Defaults; error?: undefined } | { defaults?: undefined; error: string } {
  const out: Defaults = { ...parsed.changes };
  if (parsed.modelQuery) {
    const res = resolveModel(info.models, parsed.modelQuery);
    if (res.match === undefined) return { error: res.error };
    out.model = res.match;
  }
  if (out.ratio && info.ratios.length > 0 && !info.ratios.includes(out.ratio)) {
    return { error: `Ratio ${out.ratio} is not offered for ${mode}. Options: ${info.ratios.join(" ")}` };
  }
  if (out.outputs !== undefined && (out.outputs < 1 || out.outputs > 4)) {
    return { error: `Outputs must be x1–x4, got x${out.outputs}.` };
  }
  if (out.duration !== undefined) {
    if (mode !== "video") return { error: "Duration (e.g. 8s) only applies to video." };
    if (info.durations.length > 0) {
      if (!info.durations.includes(`${out.duration}s`)) {
        return { error: `Duration ${out.duration}s is not offered. Options: ${info.durations.join(" ")}` };
      }
    } else if (info.duration !== undefined && info.duration !== out.duration) {
      return { error: `Flow offers no duration choice for ${info.model ?? "this model"}; clips are ${info.duration}s.` };
    }
  }
  return { defaults: out };
}

const describe = (d: Defaults): string =>
  [d.model, d.ratio, d.outputs !== undefined ? `x${d.outputs}` : undefined, d.duration !== undefined ? `${d.duration}s` : undefined]
    .filter((v): v is string => v !== undefined)
    .join(" ");

/** Compact multi-line report: Flow's live selection, the agent's defaults, and what is on offer. */
export function formatSettings(mode: Mode, info: SettingsInfo | undefined, defaults: Defaults): string {
  const lines: string[] = [];
  if (info) {
    const live = [mode, info.model, info.ratio, info.outputs !== undefined ? `x${info.outputs}` : undefined, info.duration !== undefined ? `${info.duration}s` : undefined, info.cost]
      .filter((v): v is string => Boolean(v))
      .join(" · ");
    lines.push(`flow: ${live}`);
  }
  lines.push(`defaults(${mode}): ${describe(defaults) || "none (x1, Flow's model)"}`);
  if (info) {
    if (info.models.length) lines.push(`models: ${info.models.join(", ")}`);
    if (info.ratios.length) lines.push(`ratios: ${info.ratios.join(" ")}`);
    if (info.durations.length) lines.push(`durations: ${info.durations.join(" ")}`);
  }
  return lines.join("\n");
}
