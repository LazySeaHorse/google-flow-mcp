import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { assetToken, pickAssetBySrc } from "../src/flow/ui.js";

// A stand-in for Flow's "Add ingredients" picker: virtual list in the CDK overlay, thumbnails served as
// <token>=s512-rw, titles duplicated, and an "Add to prompt" button after selecting an image.
const html = `<div class="cdk-overlay-container"><div id="list" style="height:120px;overflow-y:auto">
  ${Array.from({ length: 12 }, (_, i) => `<button role="option" style="display:block;height:60px"><img src="https://flow.test/asb/tok${i}=s512-rw"><span>Teapot</span></button>`).join("")}
  </div><button id="add" hidden>Add to prompt</button></div>
  <script>
    let picked = null;
    document.querySelectorAll("[role=option]").forEach((o) => o.addEventListener("click", () => { picked = o.querySelector("img").src; document.getElementById("add").hidden = false; }));
    document.getElementById("add").addEventListener("click", () => { window.__added = picked; document.querySelector(".cdk-overlay-container").innerHTML = ""; });
  </script>`;

describe("asset picker", () => {
  it("strips the size suffix so a thumbnail and a grid tile share one identity", () => {
    expect(assetToken("https://flow.google.com/asb/abc=s512-rw")).toBe("https://flow.google.com/asb/abc");
    expect(assetToken("https://flow.google.com/asb/abc")).toBe("https://flow.google.com/asb/abc");
  });

  it("picks the option whose image matches, even among identically titled ones further down the list", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      await pickAssetBySrc(page, "https://flow.test/asb/tok9=s1600-rw");
      expect(await page.evaluate(() => (window as unknown as { __added: string }).__added)).toBe("https://flow.test/asb/tok9=s512-rw");
    } finally {
      await browser.close();
    }
  }, 30000);

  it("fails clearly when the image is not in the picker", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(html);
      await expect(pickAssetBySrc(page, "https://flow.test/asb/missing")).rejects.toThrow(/not found in Flow's asset picker/);
    } finally {
      await browser.close();
    }
  }, 30000);
});
