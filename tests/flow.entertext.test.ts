import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { enterText } from "../src/flow/ui.js";

const PROMPT = "Replace each text:\n\"A\" -> \"B\"\n\"C\" -> \"D\"\n" + "long line ".repeat(300);

describe("enterText", () => {
  it("keeps line breaks and enters a 3,000-character prompt quickly, in a rich-text box and a textarea", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(`<div id="rt" contenteditable="true" role="textbox"></div><textarea id="ta"></textarea>`);
      for (const [sel, read] of [
        ["#rt", () => (document.getElementById("rt") as HTMLElement).innerText],
        ["#ta", () => (document.getElementById("ta") as HTMLTextAreaElement).value]
      ] as const) {
        const box = page.locator(sel);
        await box.click();
        const t0 = Date.now();
        await enterText(page, box, PROMPT);
        expect(Date.now() - t0).toBeLessThan(3000);
        const got = await page.evaluate(read);
        // Lines stay separate lines (the old key-by-key typing glued them into one).
        expect(got.split("\n").filter((l) => l.trim()).slice(0, 3)).toEqual(["Replace each text:", "\"A\" -> \"B\"", "\"C\" -> \"D\""]);
      }
    } finally {
      await browser.close();
    }
  }, 60000);
});
