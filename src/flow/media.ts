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
 * Identities of everything currently rendered. Jobs snapshot this before submitting and then look for keys that
 * were not there. Keying by src is not enough: Flow swaps an existing tile's src when the grid re-renders
 * (new tile pushes it into another row, a different size variant loads...), which made an old image look like a
 * brand-new result and ended a job seconds after submitting.
 */
export async function snapshotKeys(page: Page, type?: "image" | "video", opts: { allowData?: boolean } = {}): Promise<Set<string>> {
  const refs = await readMediaRefs(page, opts);
  return new Set(refs.filter((r) => !type || r.type === type).map(mediaKey));
}

/** Srcs of results whose identity is not in `before`, one per identity, in DOM order. */
export async function newResultSrcs(
  page: Page,
  before: Set<string>,
  type?: "image" | "video",
  opts: { allowData?: boolean } = {}
): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of await readMediaRefs(page, opts)) {
    const key = mediaKey(r);
    if ((type && r.type !== type) || before.has(key) || seen.has(key)) continue;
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
