import { describe, expect, it } from "vitest";
import { chromium } from "playwright";
import { CharacterPage } from "../src/flow/characters.js";

describe("CharacterPage", () => {
  it("lists saved character cards from the project media view", async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();

    try {
      await page.route("**/project/abc", async (route) => {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <button>accessibility_new Characters</button>
            <div role="button">
              <a href="/project/abc/character/char-1">
                <span>accessibility_new</span>
                <img alt="Untitled Character" src="https://example.test/thumb.png">
              </a>
              <span>Untitled Character</span>
            </div>
          `
        });
      });
      await page.route("**/project/abc/characters", async (route) => {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <h1>New character</h1>
            <div role="textbox" contenteditable="true">Describe your character...</div>
          `
        });
      });

      await page.goto("https://flow.google.com/project/abc");
      const characters = await new CharacterPage(page).listCharacters();

      expect(characters).toEqual([
        {
          name: "Untitled Character",
          thumbnailUrl: "https://example.test/thumb.png"
        }
      ]);
    } finally {
      await browser.close();
    }
  });

  it("lists characters from the current tile grid (role=group tiles titled by aria-label)", async () => {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    try {
      await page.route("**/project/abc", async (route) => {
        await route.fulfill({
          contentType: "text/html",
          body: `
            <button>accessibility_new Characters</button>
            <div role="group" aria-label="Marlo"><img src="https://example.test/marlo.png"><span>Marlo</span></div>
            <div role="group" aria-label="Untitled character"><span>Untitled character</span></div>
          `
        });
      });
      await page.goto("https://flow.google.com/project/abc");
      const characters = await new CharacterPage(page).listCharacters();
      expect(characters).toEqual([
        { name: "Marlo", thumbnailUrl: "https://example.test/marlo.png" },
        { name: "Untitled character" }
      ]);
    } finally {
      await browser.close();
    }
  }, 30000);
});
