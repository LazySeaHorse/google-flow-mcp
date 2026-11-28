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

  // Flow draws only the tiles near the scroll position. 40 old images, newest first, 100px each, 5 visible.
  const VIRTUAL_GRID = `
    <div id="grid" style="height:300px;overflow-y:auto;position:relative"><div id="spacer"></div></div>
    <script>
      const ids = Array.from({ length: 40 }, (_, i) => "old-" + i);
      const grid = document.getElementById("grid");
      const spacer = document.getElementById("spacer");
      function render() {
        spacer.style.height = ids.length * 100 + "px";
        const from = Math.floor(grid.scrollTop / 100);
        spacer.innerHTML = "";
        for (let i = from; i < Math.min(ids.length, from + 5); i++) {
          const img = document.createElement("img");
          img.setAttribute("data-media-id", ids[i]);
          img.src = "https://x.test/asb/" + ids[i];
          img.style.cssText = "position:absolute;left:0;height:100px;top:" + i * 100 + "px";
          spacer.appendChild(img);
        }
      }
      grid.addEventListener("scroll", render);
      window.addNew = () => { ids.unshift("new-1"); render(); };
      render();
    </script>`;

  it("a snapshot covers the whole virtualised grid, so old tiles drawn later are not taken as new results", async () => {
    await withPage(VIRTUAL_GRID, async (page) => {
      const before = await snapshotKeys(page, "image");
      expect(before.complete).toBe(true);
      expect(before.keys.size).toBe(40);
      // Job submitted: Flow adds the new tile on top, and the grid happens to be drawn further down.
      await page.evaluate(() => {
        (window as unknown as { addNew: () => void }).addNew();
        (document.getElementById("grid") as HTMLElement).scrollTop = 1500;
      });
      await page.waitForTimeout(150);
      expect(await newResultSrcs(page, before, "image")).toEqual([]);
      await page.evaluate(() => ((document.getElementById("grid") as HTMLElement).scrollTop = 0));
      await page.waitForTimeout(150);
      expect(await newResultSrcs(page, before, "image")).toEqual(["https://x.test/asb/new-1"]);
    });
  });

  it("with only a partial snapshot, tiles at or below the old newest tile are never new", async () => {
    await withPage(VIRTUAL_GRID, async (page) => {
      const before = await snapshotKeys(page, "image", { budgetMs: 1 });
      expect(before.complete).toBe(false);
      expect(before.top).toBe("old-0");
      await page.evaluate(() => {
        (window as unknown as { addNew: () => void }).addNew();
        (document.getElementById("grid") as HTMLElement).scrollTop = 0;
      });
      await page.waitForTimeout(150);
      expect(await newResultSrcs(page, before, "image")).toEqual(["https://x.test/asb/new-1"]);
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
