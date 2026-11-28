import { describe, expect, it } from "vitest";
import { chromium, type Page } from "playwright";
import { findMediaSrc, newResultSrcs, readMediaRefs, snapshotKeys } from "../src/flow/media.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

async function withPage<T>(html: string, fn: (page: Page) => Promise<T>): Promise<T> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setContent(html);
    return await fn(page);
  } finally {
    await browser.close();
  }
}

describe("media helpers", () => {
  it("reads current tiles by data-media-id and legacy tiles by URL, skipping thumbnails and avatars", async () => {
    const html = `
      <div role="group" aria-label="Red boat"><img data-media-id="${A}" src="https://x.test/asb/tok-a" alt="Tile displaying a user's image"></div>
      <img src="https://x.test/fx/api/trpc/media.getMediaUrlRedirect?name=${B}">
      <img src="https://x.test/fx/api/trpc/media.getMediaUrlRedirect?name=${B}&mediaUrlType=THUMB">
      <img src="https://lh3.googleusercontent.com/avatar">`;
    await withPage(html, async (page) => {
      const refs = await readMediaRefs(page);
      expect(refs.map((r) => r.id)).toEqual([A, B]);
      expect(refs[0]).toMatchObject({ type: "image", label: "Red boat" });
    });
  });

  it("does not mistake an existing tile whose src changed for a new result", async () => {
    const html = `<img id="a" data-media-id="${A}" src="https://x.test/asb/tok-1">`;
    await withPage(html, async (page) => {
      const before = await snapshotKeys(page, "image");
      // Flow re-renders the old tile with a different src (another size variant) and adds a truly new one.
      await page.evaluate((b) => {
        (document.getElementById("a") as HTMLImageElement).src = "https://x.test/asb/tok-2";
        const img = document.createElement("img");
        img.setAttribute("data-media-id", b);
        img.src = "https://x.test/asb/tok-3";
        document.body.appendChild(img);
      }, B);
      expect(await newResultSrcs(page, before, "image")).toEqual(["https://x.test/asb/tok-3"]);
    });
  });

  it("findMediaSrc waits for a tile that renders late", async () => {
    await withPage("<div id='grid'></div>", async (page) => {
      await page.evaluate((id) => {
        setTimeout(() => {
          const img = document.createElement("img");
          img.setAttribute("data-media-id", id);
          img.src = "https://x.test/asb/late";
          document.getElementById("grid")!.appendChild(img);
        }, 900);
      }, A);
      expect(await findMediaSrc(page, A, 8000)).toBe("https://x.test/asb/late");
      expect(await findMediaSrc(page, B, 900)).toBeUndefined();
    });
  });
});
