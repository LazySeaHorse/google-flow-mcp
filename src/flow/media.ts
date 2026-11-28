import { patient } from "./patience.js";
import type { Page } from "playwright";

export interface MediaRef {
  /** Flow's media UUID, when the element exposes one. */
  id?: string;
  src: string;
  type: "image" | "video";
  /** Raw <img alt>. */
  alt: string;
  /** aria-label of the enclosing grid tile (Flow's auto-generated title), if any. */
  label?: string;
}

// Reads every generated/uploaded media element currently rendered in the page.
//
// Flow has used two schemes for these elements:
//  - current: `<img data-media-id="<uuid>" src="https://flow.google.com/asb/<opaque token>">`
//    (the same attribute on <video>). The src carries no id, so the attribute is the identity.
//  - legacy: `src=".../media.getMediaUrlRedirect?name=<uuid>"`, where `&mediaUrlType=` marks a
//    downscaled thumbnail variant that must not be mistaken for the result itself.
//
// `allowData` additionally accepts inline `data:` images (used by the offline test fixture).
export async function readMediaRefs(page: Page, opts: { allowData?: boolean } = {}): Promise<MediaRef[]> {
  return page.evaluate((allowData) => {
    const out: Array<{ id?: string; src: string; type: "image" | "video"; alt: string; label?: string }> = [];
    for (const el of [...document.querySelectorAll("img, video")] as Array<HTMLImageElement | HTMLVideoElement>) {
      const src = el.currentSrc || el.src || "";
      if (!src) continue;
      const type = el.tagName === "VIDEO" ? "video" : "image";
      const tagged = el.getAttribute("data-media-id") || undefined;
      const legacy = /media\.getMediaUrlRedirect/.test(src) && (type === "video" || !/mediaUrlType=/.test(src));
      const inline = allowData && type === "image" && src.startsWith("data:");
      if (!tagged && !legacy && !inline) continue;
      const id = tagged ?? src.match(/[?&]name=([0-9a-f-]+)/i)?.[1];
      const label = el.closest("[role=group][aria-label]")?.getAttribute("aria-label")?.trim() || undefined;
      out.push({ id, src, type, alt: (el as HTMLImageElement).alt ?? "", label });
    }
    return out;
  }, opts.allowData ?? false);
}

/** Stable identity of a result: its media UUID when the element exposes one, else its src. */
export const mediaKey = (r: { id?: string; src: string }): string => r.id ?? r.src;

/**
 * What a project held before a job submitted. Jobs then look for media that are not in it.
 *
 * Flow's grid is virtualised: a project with 120 images renders about 30 of them. A snapshot of only what is
 * rendered misses the other 90, and when the grid shifts after submit those old images get drawn and look like
 * brand-new results. That returned a years-old "Japan" flyer as the result of a "Belgrade" prompt. So the
 * snapshot scrolls the whole grid first (`complete`). If that is not possible in time, `top` (the newest tile,
 * which Flow lists first) is a fallback guard: only media drawn above it can be new.
 */
export interface MediaSnapshot {
  keys: Set<string>;
  complete: boolean;
  /** Key of the first (newest) rendered tile before the job, if any. */
  top?: string;
  has(key: string): boolean;
}

const makeSnapshot = (keys: Set<string>, complete: boolean, top?: string): MediaSnapshot => ({
  keys,
  complete,
  top,
  has: (key) => keys.has(key)
});

/** Move every scroll container one step (or to the top) and say whether all of them are at their end. */
const scrollGrid = (page: Page, mode: "top" | "step"): Promise<boolean> =>
  page.evaluate((m) => {
    let allAtEnd = true;
    for (const el of document.querySelectorAll("*")) {
      if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY) || el.scrollHeight <= el.clientHeight + 4) continue;
      if (m === "top") el.scrollTop = 0;
      else {
        el.scrollTop += Math.round(el.clientHeight * 0.8);
        if (el.scrollTop + el.clientHeight < el.scrollHeight - 4) allAtEnd = false;
      }
    }
    return allAtEnd;
  }, mode);

/**
 * Identities of everything in the project, found by scrolling the whole grid (see MediaSnapshot). Leaves the
 * grid scrolled back to the top. Bounded by `budgetMs`; a huge project returns `complete: false`.
 */
export async function snapshotKeys(
  page: Page,
  type?: "image" | "video",
  opts: { allowData?: boolean; budgetMs?: number } = {}
): Promise<MediaSnapshot> {
  const keys = new Set<string>();
  const harvest = async (): Promise<string | undefined> => {
    let first: string | undefined;
    for (const r of await readMediaRefs(page, opts)) {
      if (type && r.type !== type) continue;
      first ??= mediaKey(r);
      keys.add(mediaKey(r));
    }
    return first;
  };
  await scrollGrid(page, "top");
  await page.waitForTimeout(patient(400));
  const top = await harvest();
  const deadline = Date.now() + (opts.budgetMs ?? patient(30000));
  let complete = false;
  let stable = 0;
  let last = -1;
  while (Date.now() < deadline) {
    const atEnd = await scrollGrid(page, "step");
    await page.waitForTimeout(patient(350));
    await harvest();
    stable = atEnd && keys.size === last ? stable + 1 : 0;
    last = keys.size;
    if (stable >= 2) {
      complete = true;
      break;
    }
  }
  await scrollGrid(page, "top");
  await page.waitForTimeout(patient(300));
  return makeSnapshot(keys, complete, top);
}

/** Srcs of results whose identity is not in `before`, one per identity, in DOM order. */
export async function newResultSrcs(
  page: Page,
  before: MediaSnapshot,
  type?: "image" | "video",
  opts: { allowData?: boolean } = {}
): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of await readMediaRefs(page, opts)) {
    const key = mediaKey(r);
    if (type && r.type !== type) continue;
    // Without a full snapshot, anything drawn at or below the old newest tile is an old image that was merely
    // off-screen before. New results are listed above it.
    if (!before.complete && before.top !== undefined && key === before.top) break;
    if (before.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push(r.src);
  }
  return out;
}

/** Result srcs in DOM order, optionally restricted to one media type. */
export async function resultSrcs(page: Page, type?: "image" | "video", opts: { allowData?: boolean } = {}): Promise<string[]> {
  const refs = await readMediaRefs(page, opts);
  return refs.filter((r) => !type || r.type === type).map((r) => r.src);
}

/**
 * Wait for the tile of `mediaId` to be rendered and return its src. Right after navigation Flow's grid has not
 * drawn yet, and a long grid is virtualised (off-screen tiles do not exist), so keep nudging every scroll
 * container a page at a time (wrapping to the top at the bottom) until the tile shows up or time runs out.
 */
export async function findMediaSrc(page: Page, mediaId: string, timeoutMs = 20000): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const refs = await readMediaRefs(page);
    const hit = refs.find((r) => r.id === mediaId) ?? refs.find((r) => r.src.includes(mediaId));
    if (hit) return hit.src;
    if (Date.now() >= deadline) return undefined;
    await page.evaluate(() => {
      for (const el of document.querySelectorAll("*")) {
        if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY) || el.scrollHeight <= el.clientHeight + 4) continue;
        const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
        el.scrollTop = atBottom ? 0 : el.scrollTop + el.clientHeight;
      }
    });
    await page.waitForTimeout(patient(600));
  }
}

/** What the element currently rendering `src` is: its media UUID (legacy URLs are parsed as a fallback) and type. */
export async function lookupMedia(page: Page, src: string): Promise<{ id?: string; type: "image" | "video" }> {
  const ref = (await readMediaRefs(page, { allowData: true })).find((r) => r.src === src);
  return {
    id: ref?.id ?? src.match(/[?&]name=([0-9a-f-]+)/i)?.[1],
    type: ref?.type ?? (/\.mp4|video/i.test(src) ? "video" : "image")
  };
}

export async function mediaIdForSrc(page: Page, src: string): Promise<string | undefined> {
  return (await lookupMedia(page, src)).id;
}
