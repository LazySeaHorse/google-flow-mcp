// One knob for "how patient to be with Flow's UI".
//
// Every wait in the UI automation (element timeouts, pauses after a click, page loads) was tuned on a fast
// connection. On a slow one the same steps are just slower, not broken, so they must wait longer instead of
// failing. `patient(ms)` scales a duration by the current factor (1 = normal speed).
//
// The factor comes from, in order:
//  - GFLOW_PATIENCE=<number>   fixed, for example 3
//  - otherwise it is measured: how long Flow took to show its prompt box after a navigation (see
//    `patienceFromLoad`). That load is the best cheap probe of the connection, and it re-measures every time.
//
// Generation waits (minutes) are unaffected: they already allow 15 to 30 minutes.

const MIN = 1;
const MAX = 6;
/** A project page that is usable within this time is "normal speed". */
const NORMAL_LOAD_MS = 4000;

const clamp = (value: number): number => Math.min(MAX, Math.max(MIN, value));

function fixedFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.GFLOW_PATIENCE?.trim();
  if (!raw || raw.toLowerCase() === "auto") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? clamp(value) : undefined;
}

let factor = fixedFromEnv() ?? 1;

export const getPatience = (): number => factor;

/** Scale a duration (ms) for the current connection speed. */
export const patient = (ms: number): number => Math.round(ms * factor);

/** The factor implied by a measured load time (ms to a usable prompt box). */
export function patienceFromLoad(loadMs: number): number {
  return clamp(Math.ceil(loadMs / NORMAL_LOAD_MS));
}

/**
 * Feed a measured load time. Returns the new factor. Ignored when GFLOW_PATIENCE fixes it. Moves up at once
 * (a slow load means the next steps will be slow too) and comes back down one step at a time, so one lucky fast
 * load does not drop the guard.
 */
export function observeLoad(loadMs: number): number {
  if (fixedFromEnv() !== undefined) return factor;
  const wanted = patienceFromLoad(loadMs);
  factor = wanted > factor ? wanted : Math.max(wanted, factor - 1);
  return factor;
}

/**
 * A step timed out: be twice as patient from now on (up to the cap), unless GFLOW_PATIENCE fixes it. The first
 * page load on a slow link happens before anything could be measured, so this is how the factor catches up.
 */
export function bumpPatience(): number {
  if (fixedFromEnv() !== undefined) return factor;
  factor = clamp(factor * 2);
  return factor;
}

/** Test seam. */
export function resetPatience(): void {
  factor = fixedFromEnv() ?? 1;
}
