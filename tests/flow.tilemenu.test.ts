import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { clickTileMenuItem, downloadFromTile, openTileMenu, tileForMedia } from "../src/flow/download.js";

const ID = "11111111-1111-4111-8111-111111111111";

// A grid tile whose right-click menu mirrors Flow's: Add to prompt, Download > (1K, 2K, 4K disabled), Move to trash.
const html = `<div role="group" aria-label="Tile" style="width:120px;height:80px"><img data-media-id="${ID}" src="https://x.test/asb/t"></div>
<div class="cdk-overlay-container"></div>
<script>
  window.log = [];
  const group = document.querySelector("[role=group]"), overlay = document.querySelector(".cdk-overlay-container");
  // Like Flow, the icon is a Material ligature whose TEXT is the icon name ("download"), glued before the label.
  const item = (label, extra = "", icon = "icon") => '<button role="menuitem" ' + extra + '><span>' + icon + '</span>' + label + '</button>';
  group.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    overlay.innerHTML = '<div class="cdk-overlay-pane" style="position:fixed;top:5px;left:200px;width:180px">' + item("Add to prompt", "", "add_2") + '<div id="dl">' + item("Download", "", "download") + '</div>' + item("Move to trash") + '</div>';
    overlay.querySelector("[role=menuitem]:nth-child(1)").addEventListener("click", () => { window.log.push("add"); overlay.innerHTML = ""; });
    document.getElementById("dl").addEventListener("mouseenter", () => {
      if (document.getElementById("sub")) return;
      const sub = document.createElement("div"); sub.id = "sub"; sub.className = "cdk-overlay-pane"; sub.style.cssText = "position:fixed;top:5px;left:400px;width:160px";
      sub.innerHTML = item("1K Original size", 'class="mat-mdc-tooltip-disabled"') + item("2K Upscaled", 'class="mat-mdc-tooltip-disabled"') + item("4K Upscaled", "disabled class='mat-mdc-menu-item-disabled'");
      overlay.appendChild(sub);
      sub.querySelectorAll("[role=menuitem]").forEach((b) => b.addEventListener("click", () => {
        const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob(["tier:" + b.textContent.trim()])); a.download = "tile.jpg"; document.body.appendChild(a); a.click(); overlay.innerHTML = "";
      }));
    });
    document.addEventListener("keydown", (k) => { if (k.key === "Escape") overlay.innerHTML = ""; }, { once: true });
  });
</script>`;

describe("tile context menu", () => {
  it("clicks a menu item such as Add to prompt", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      await openTileMenu(page, tileForMedia(page, ID));
      expect(await clickTileMenuItem(page, /add to prompt/i)).toBe(true);
      expect(await page.evaluate(() => (window as unknown as { log: string[] }).log)).toEqual(["add"]);
      await openTileMenu(page, tileForMedia(page, ID));
      expect(await clickTileMenuItem(page, /nonexistent/i)).toBe(false);
    } finally {
      await browser.close();
    }
  }, 30000);

  it("downloads through Download > tier, and falls back from a disabled 4K to 2K", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      const dir = await mkdtemp(join(tmpdir(), "gflow-tile-"));
      const one = await downloadFromTile(page, tileForMedia(page, ID), "original", dir, "a");
      expect(one.quality).toBe("original");
      expect(await readFile(one.assetPath, "utf8")).toContain("1K");

      const big = await downloadFromTile(page, tileForMedia(page, ID), "4k", dir, "b");
      expect(big.quality).toBe("2k"); // 4K is disabled: best allowed tier
      expect(await readFile(big.assetPath, "utf8")).toContain("2K");
      expect(await page.locator(".cdk-overlay-pane").count()).toBe(0); // menus are closed afterwards
    } finally {
      await browser.close();
    }
  }, 60000);
});
