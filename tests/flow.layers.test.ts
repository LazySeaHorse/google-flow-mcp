import { describe, expect, it } from "vitest";
import { chromium, type Page } from "playwright";
import { dismissOpenLayers } from "../src/flow/ui.js";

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

const pane = (id: string, text: string): string =>
  `<div class="cdk-overlay-pane" id="${id}" style="position:fixed;top:10px;left:10px;width:100px;height:40px">${text}</div>`;

// Escape removes the TOPMOST layer only, like Material menus stacked on a popover.
const stacked = `<div class="cdk-overlay-container">${pane("popover", "settings")}${pane("menu", "models")}</div>
<script>
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const panes = document.querySelectorAll(".cdk-overlay-pane:not(.tip)");
    if (panes.length) panes[panes.length - 1].remove();
  });
</script>`;

describe("dismissOpenLayers", () => {
  it("closes stacked Material/CDK layers one Escape at a time and reports success", async () => {
    await withPage(stacked, async (page) => {
      expect(await page.locator(".cdk-overlay-pane").count()).toBe(2);
      expect(await dismissOpenLayers(page)).toBe(true);
      expect(await page.locator(".cdk-overlay-pane").count()).toBe(0);
    });
  });

  it("does nothing, and presses nothing, when no layer is open", async () => {
    await withPage(`<div class="cdk-overlay-container"></div><input id="i"><script>window.keys=0;document.addEventListener("keydown",()=>window.keys++)</script>`, async (page) => {
      expect(await dismissOpenLayers(page)).toBe(true);
      expect(await page.evaluate(() => (window as unknown as { keys: number }).keys)).toBe(0);
    });
  });

  it("ignores tooltips, which close on their own", async () => {
    const html = `<div class="cdk-overlay-container"><div class="cdk-overlay-pane tip" style="position:fixed;width:80px;height:20px"><div class="mdc-tooltip">hint</div></div></div>`;
    await withPage(html, async (page) => {
      expect(await dismissOpenLayers(page)).toBe(true);
    });
  });

  it("falls back to the backdrop when Escape is ignored, and reports failure if the layer stays", async () => {
    const closable = `<div class="cdk-overlay-container"><div class="cdk-overlay-backdrop cdk-overlay-backdrop-showing" style="position:fixed;inset:0"></div>${pane("m", "modal")}</div>
      <script>document.querySelector(".cdk-overlay-backdrop").addEventListener("click", () => document.querySelector(".cdk-overlay-container").innerHTML = "")</script>`;
    await withPage(closable, async (page) => {
      expect(await dismissOpenLayers(page)).toBe(true);
    });
    await withPage(`<div class="cdk-overlay-container">${pane("stuck", "stuck")}</div>`, async (page) => {
      expect(await dismissOpenLayers(page)).toBe(false);
    });
  }, 30000);
});
