import { patient } from "./patience.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import type { BrowserContext, Download, Locator, Page } from "playwright";
import { dismissOpenLayers } from "./ui.js";
import { GenerationFailedError } from "../errors.js";

export type DownloadQuality = "original" | "2k" | "4k";

export function mediaIdFromSrc(src: string): string | undefined {
  const m = src.match(/[?&]name=([0-9a-f-]+)/i);
  return m ? m[1] : undefined;
}

export function qualityMenuPattern(quality: DownloadQuality): RegExp {
  if (quality === "2k") return /2K/i;
  if (quality === "4k") return /4K/i;
  return /original/i;
}

export function extensionFor(type: "image" | "video", contentType: string | undefined): string {
  if (contentType?.includes("jpeg")) return ".jpg";
  if (contentType?.includes("png")) return ".png";
  if (contentType?.includes("webp")) return ".webp";
  if (contentType?.includes("mp4") || contentType?.includes("video")) return ".mp4";
  return type === "video" ? ".mp4" : ".png";
}

export interface DownloadInput {
  page: Page;
  context: BrowserContext;
  src: string;
  type: "image" | "video";
  quality: DownloadQuality;
  outDir: string;
  basename: string; // e.g. "job1-001" (no extension)
  /** Flow's media id of the result, when known. Lets an image be saved through its grid tile's right-click menu. */
  mediaId?: string;
}

export interface DownloadOutput {
  assetPath: string;
  /** The tier actually saved; lower than requested when a higher one needs a plan upgrade. */
  quality: DownloadQuality;
  /**
   * True when only the grid thumbnail could be saved (about 512 px, webp). The caller must say so: the file is
   * not the full image, and reporting it as "original" quality hid that for a whole batch of flyers.
   */
  preview?: boolean;
  /** Flow's media id, read from the viewer's /edit/<id> URL. Videos have no id on their tile, so this is where it comes from. */
  mediaId?: string;
}

const QUALITY_LADDER: DownloadQuality[] = ["4k", "2k", "original"];

// Download a generated result at the requested quality. Prefer Flow's viewer Download
// menu (full native asset / upscales); fall back to fetching the inline src so the
// offline fixture and any future UI change still produce a file.
export async function downloadResult(input: DownloadInput): Promise<DownloadOutput> {
  await mkdir(input.outDir, { recursive: true });
  let opened = false;
  try {
    // Images: the tile's right-click menu first. It needs no viewer, opens in a second and gave the real file
    // every time, while opening the viewer sometimes timed out and left only the thumbnail.
    if (input.mediaId && input.type === "image") {
      try {
        return await downloadFromTile(input.page, tileForMedia(input.page, input.mediaId), input.quality, input.outDir, input.basename);
      } catch {
        await input.page.keyboard.press("Escape").catch(() => undefined);
      }
    }
    if (await openViewerForResult(input.page, input.src)) {
      opened = true;
      const viewerId = input.page.url().match(/\/edit\/([0-9a-f]{8}-[0-9a-f-]{27})/i)?.[1];
      const viaMenu = await downloadViaMenu(input);
      if (viaMenu) {
        return { ...viaMenu, mediaId: viewerId };
      }
    }
    return await fallbackFetch(input);
  } finally {
    if (opened) {
      await input.page.keyboard.press("Escape").catch(() => undefined);
      await input.page.waitForTimeout(patient(500));
    }
  }
}

async function openViewerForResult(page: Page, src: string): Promise<boolean> {
  const found = await page.evaluate((s) => {
    const els = [...document.querySelectorAll("img,video")] as Array<HTMLImageElement | HTMLVideoElement>;
    const el = els.find((e) => ((e as HTMLVideoElement).currentSrc || e.src) === s);
    if (!el) return false;
    const clickable = (el.closest("a,button,[role=button]") as HTMLElement) || (el as HTMLElement);
    clickable.setAttribute("data-gflow-open", "1");
    return true;
  }, src);
  if (!found) return false;
  await page.locator('[data-gflow-open="1"]').first().click().catch(() => undefined);
  await page.evaluate(() => document.querySelector('[data-gflow-open="1"]')?.removeAttribute("data-gflow-open"));
  const dl = downloadButton(page);
  return dl.waitFor({ state: "visible", timeout: patient(15000) }).then(() => true).catch(() => false);
}

// The viewer's primary Download control. For images it is a Radix menu trigger
// (aria-haspopup="menu") offering 1K/2K/4K tiers; for videos it is a plain button
// that downloads directly with no tier menu — so we match on the label, not the popup.
function downloadButton(page: Page): Locator {
  return page.locator("button").filter({ hasText: /download/i }).first();
}

async function downloadViaMenu(input: DownloadInput): Promise<DownloadOutput | undefined> {
  const { page } = input;
  const btn = downloadButton(page);
  const hasMenu = await btn.getAttribute("aria-haspopup").then((v) => v === "menu").catch(() => false);

  if (!hasMenu) {
    // Direct-download button (e.g. video): clicking it downloads the full asset immediately.
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: patient(180000) }),
      btn.click()
    ]);
    return { ...(await saveDownload(input, download)), quality: "original" };
  }

  // Tier menu (e.g. image): open it and pick the requested quality.
  await btn.click().catch(() => undefined);
  await page.waitForTimeout(patient(500));

  // Walk down from the requested tier: a tier behind a plan upgrade is greyed out in the menu, and failing after
  // the image was already generated would waste it. Save the best tier the plan allows and say so.
  let chosen: DownloadQuality | undefined;
  for (const quality of QUALITY_LADDER.slice(QUALITY_LADDER.indexOf(input.quality))) {
    const marked = await markMenuItem(page, quality);
    if (marked === "ok") {
      chosen = quality;
      break;
    }
    if (marked === "none") break; // the menu has no such tier at all: use the plain fallback below
  }
  if (!chosen) {
    await page.keyboard.press("Escape").catch(() => undefined);
    return undefined;
  }
  input = { ...input, quality: chosen };
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: patient(180000) }),
    page.locator('[data-gflow-dl="1"]').first().click()
  ]);
  return saveDownload(input, download);
}

/**
 * Mark the menu item for `quality` with data-gflow-dl so it can be clicked. "gated" means it exists but cannot be
 * used: the item is disabled (live: the 4K row is `disabled` and sits beside an "Upgrade" button, which is a sibling of
 * the item, not inside it) or says "upgrade" itself. "none": absent.
 */
export async function markMenuItem(page: Page, quality: DownloadQuality): Promise<"ok" | "gated" | "none"> {
  const pattern = qualityMenuPattern(quality);
  return page.evaluate(
    ({ source, flags }) => {
      const re = new RegExp(source, flags);
      document.querySelectorAll("[data-gflow-dl]").forEach((e) => e.removeAttribute("data-gflow-dl"));
      const items = [...document.querySelectorAll("[role=menuitem],[role=menuitemradio],[role=option],[data-radix-collection-item]")];
      const el = items.find((e) => re.test((e.textContent || "").trim()));
      if (!el) return "none" as const;
      const disabled = (el as HTMLButtonElement).disabled || el.getAttribute("aria-disabled") === "true" || el.classList.contains("mat-mdc-menu-item-disabled");
      const upgrade = /upgrade/i.test(el.textContent || "");
      if (disabled || upgrade) return "gated" as const;
      el.setAttribute("data-gflow-dl", "1");
      return "ok" as const;
    },
    { source: pattern.source, flags: pattern.flags }
  );
}

async function saveDownload(input: DownloadInput, download: Download): Promise<DownloadOutput> {
  const ext = extname(download.suggestedFilename()) || (input.type === "video" ? ".mp4" : ".png");
  const assetPath = join(input.outDir, `${input.basename}${ext}`);
  await download.saveAs(assetPath);
  return { assetPath, quality: input.quality };
}

async function fallbackFetch(input: DownloadInput): Promise<DownloadOutput> {
  const { context, src, type, outDir, basename } = input;
  if (src.startsWith("data:")) {
    const comma = src.indexOf(",");
    const meta = src.slice(5, comma);
    const payload = src.slice(comma + 1);
    const bytes = meta.includes("base64") ? Buffer.from(payload, "base64") : Buffer.from(decodeURIComponent(payload), "utf8");
    const assetPath = join(outDir, `${basename}${extensionFor(type, meta.split(";")[0])}`);
    await mkdir(dirname(assetPath), { recursive: true });
    await writeFile(assetPath, bytes);
    return { assetPath, quality: "original" };
  }
  const response = await context.request.get(src, { timeout: patient(60000) });
  if (!response.ok()) throw new GenerationFailedError(`Failed to download a result (HTTP ${response.status()}).`);
  const contentType = response.headers()["content-type"];
  const assetPath = join(outDir, `${basename}${extensionFor(type, contentType)}`);
  await mkdir(dirname(assetPath), { recursive: true });
  await writeFile(assetPath, Buffer.from(await response.body()));
  // A grid tile's src is a thumbnail (`=s512-rw`), not the full image.
  return { assetPath, quality: "original", preview: /=s\d+-rw/.test(src) };
}

// ---------------------------------------------------------------- project tile context menu
//
// Right-clicking a tile in the project grid opens a menu: Favorite, Reuse prompt, Animate, Add to prompt, Download
// (submenu: 1K Original / 2K Upscaled / 4K), Copy, Rename, Share, Set project cover, Flag output, Move to trash.
// It works on any tile without opening the viewer.

/** The grid tile (role=group) that renders the media with this id. */
export const tileForMedia = (page: Page, mediaId: string): Locator =>
  page.locator("[role=group]").filter({ has: page.locator(`img[data-media-id="${mediaId}"]`) }).first();

/** Right-click `tile` and wait for its context menu. */
export async function openTileMenu(page: Page, tile: Locator): Promise<void> {
  await dismissOpenLayers(page);
  await tile.scrollIntoViewIfNeeded().catch(() => undefined);
  await tile.click({ button: "right", timeout: patient(8000) });
  await page.locator(".cdk-overlay-container [role=menuitem]").first().waitFor({ state: "visible", timeout: patient(5000) });
}

/** Click the open context menu's item whose text matches `label`. Returns false when there is no such item. */
export async function clickTileMenuItem(page: Page, label: RegExp): Promise<boolean> {
  const item = page.locator(".cdk-overlay-container [role=menuitem]").filter({ hasText: label }).first();
  if (!(await item.isVisible().catch(() => false))) return false;
  await item.click({ timeout: patient(5000) });
  return true;
}

/**
 * Download a grid tile at `quality` through its context menu (Download > tier), saved as <outDir>/<basename>.<ext>.
 * Falls down the quality ladder when a tier is gated on the plan, like the viewer path does.
 */
export async function downloadFromTile(
  page: Page,
  tile: Locator,
  quality: DownloadQuality,
  outDir: string,
  basename: string
): Promise<DownloadOutput> {
  await mkdir(outDir, { recursive: true });
  await openTileMenu(page, tile);
  try {
    await page.locator(".cdk-overlay-container [role=menuitem]").filter({ hasText: /^\s*download/i }).first().hover();
    await page.waitForTimeout(patient(700));
    let chosen: DownloadQuality | undefined;
    for (const q of QUALITY_LADDER.slice(QUALITY_LADDER.indexOf(quality))) {
      const marked = await markMenuItem(page, q);
      if (marked === "ok") {
        chosen = q;
        break;
      }
      if (marked === "none") break;
    }
    if (!chosen) throw new GenerationFailedError("The tile's Download menu has no usable size.");
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: patient(60000) }),
      page.locator('[data-gflow-dl="1"]').first().click()
    ]);
    const ext = extname(download.suggestedFilename()) || ".jpg";
    const assetPath = join(outDir, `${basename}${ext}`);
    await download.saveAs(assetPath);
    return { assetPath, quality: chosen };
  } finally {
    await page.evaluate(() => document.querySelectorAll("[data-gflow-dl]").forEach((e) => e.removeAttribute("data-gflow-dl"))).catch(() => undefined);
    await dismissOpenLayers(page);
  }
}
