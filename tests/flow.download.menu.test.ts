import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { markMenuItem } from "../src/flow/download.js";

// Mirrors the live viewer menu (including Material's "mat-mdc-tooltip-disabled" class that normal items carry,
// which once made every tier look gated): 1K and 2K are normal items; 4K is a DISABLED item, and the "Upgrade" button is
// a sibling next to it (not inside it).
const menu = `<div class="menu">
  <button role="menuitem" class="mat-mdc-menu-item mat-mdc-tooltip-disabled"><b>1K</b> Original size</button>
  <button role="menuitem" class="mat-mdc-menu-item mat-mdc-tooltip-disabled"><b>2K</b> Upscaled</button>
  <div class="row"><button role="menuitem" disabled class="mat-mdc-menu-item mat-mdc-menu-item-disabled mat-mdc-tooltip-disabled"><b>4K</b> Upscaled</button><button class="upgrade">Upgrade</button></div>
</div>`;

describe("markMenuItem", () => {
  it("marks usable tiers, reports a disabled tier as gated, and reports a missing tier as none", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(menu);
      expect(await markMenuItem(page, "original")).toBe("ok");
      expect(await page.locator('[data-gflow-dl="1"]').innerText()).toContain("1K");
      expect(await markMenuItem(page, "2k")).toBe("ok");
      expect(await page.locator('[data-gflow-dl="1"]').innerText()).toContain("2K");
      expect(await page.locator('[data-gflow-dl="1"]').count()).toBe(1); // only the latest is marked
      expect(await markMenuItem(page, "4k")).toBe("gated");
      expect(await page.locator('[data-gflow-dl="1"]').count()).toBe(0);

      await page.setContent(`<div><button role="menuitem">1K Original size</button></div>`);
      expect(await markMenuItem(page, "2k")).toBe("none");
    } finally {
      await browser.close();
    }
  }, 30000);

  it("also treats an item that says upgrade itself as gated", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`<div><button role="menuitem">4K Upscaled Upgrade</button></div>`);
      expect(await markMenuItem(page, "4k")).toBe("gated");
    } finally {
      await browser.close();
    }
  }, 30000);
});
