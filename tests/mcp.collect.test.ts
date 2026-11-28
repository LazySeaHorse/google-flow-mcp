import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { scrapeProjectMedia } from "../src/flow/edit.js";
import { collectMedia } from "../src/mcp/backend.js";

// A stand-in for Flow's virtualised grid: 30 tiles of 40px in a 200px scroller, but only the tiles near the
// scroll position are in the DOM.
const ids = Array.from({ length: 30 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
const html = `<div id="vs" style="height:200px;overflow-y:auto"><div id="spacer" style="height:${30 * 40}px;position:relative"></div></div>
<script>
  const ids = ${JSON.stringify(ids)};
  const vs = document.getElementById("vs"), spacer = document.getElementById("spacer");
  function render() {
    spacer.innerHTML = "";
    const first = Math.max(0, Math.floor(vs.scrollTop / 40) - 1), last = Math.min(ids.length, Math.ceil((vs.scrollTop + 200) / 40) + 1);
    for (let i = first; i < last; i++) {
      const g = document.createElement("div");
      g.setAttribute("role", "group"); g.setAttribute("aria-label", "Tile " + i);
      g.style.cssText = "position:absolute;left:0;height:40px;top:" + i * 40 + "px";
      const img = document.createElement("img");
      img.setAttribute("data-media-id", ids[i]); img.src = "https://x.test/asb/tok" + i;
      g.appendChild(img); spacer.appendChild(g);
    }
  }
  vs.addEventListener("scroll", render); render();
</script>`;

describe("collectMedia on a virtualised grid", () => {
  it("returns every tile even though only a window of them is in the DOM at once", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      // One scrape sees only a window: this is what made 7 live aliases look deleted.
      expect((await scrapeProjectMedia(page)).length).toBeLessThan(10);

      const { media, complete } = await collectMedia(page);
      expect(complete).toBe(true);
      expect(media.map((m) => m.id)).toEqual(ids);
    } finally {
      await browser.close();
    }
  }, 120000);
});
