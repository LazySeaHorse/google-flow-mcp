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

/** Result srcs in DOM order, optionally restricted to one media type. */
export async function resultSrcs(page: Page, type?: "image" | "video", opts: { allowData?: boolean } = {}): Promise<string[]> {
  const refs = await readMediaRefs(page, opts);
  return refs.filter((r) => !type || r.type === type).map((r) => r.src);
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
