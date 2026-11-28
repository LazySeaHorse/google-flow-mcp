import { patient } from "./patience.js";
import type { Locator, Page } from "playwright";
import { GenerationFailedError, GFlowError, UiContractError } from "../errors.js";
import { normalizeName, resolveModel } from "./models.js";

// Click the element marked with data-gflow-pick. The marking evaluate already proved the
// element is attached, visible and sized, so when the normal click cannot pass Playwright's
// actionability wait (rAF-based; throttled to a crawl in minimized/occluded windows even
// with the anti-throttling launch flags), fall back to a forced — still trusted — click
// rather than burning the 20s session default and silently giving up.
async function clickMarked(page: Page): Promise<void> {
  const marked = page.locator('[data-gflow-pick="1"]').first();
  await marked.click({ timeout: patient(4000) }).catch(() => marked.click({ force: true, timeout: 2000 }).catch(() => undefined));
  await page.evaluate(() => document.querySelector('[data-gflow-pick="1"]')?.removeAttribute("data-gflow-pick"));
}

// Mark the visible control whose trimmed text matches `pattern`, then real-click it.
// Flow's controls live in React/Radix portals and ignore synthetic DOM .click(); a
// trusted Playwright click on the marked element is honored.
export async function pickOption(page: Page, pattern: RegExp): Promise<boolean> {
  const marked = await page.evaluate(
    ({ source, flags }) => {
      const re = new RegExp(source, flags);
      const el = [...document.querySelectorAll("button,[role=button],[role=radio],[role=menuitemradio],[role=option]")]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .find((b) => re.test((b.textContent || "").trim()));
      if (!el) return false;
      el.setAttribute("data-gflow-pick", "1");
      return true;
    },
    { source: pattern.source, flags: pattern.flags }
  );
  if (!marked) return false;
  await clickMarked(page);
  await page.waitForTimeout(patient(250));
  return true;
}

export interface PopoverSettings {
  mode?: "image" | "video";
  ratio?: string;
  outputs?: number;
  model?: string;
  /** Video only: the clip length shown on the settings pill ("Video · 720p · 8s"). */
  duration?: number;
  /** Models with a "Thinking level" row (Nano Banana 2.1 on a paid plan). */
  thinking?: "low" | "medium" | "high";
  /** Video only, e.g. "720p". */
  resolution?: string;
}

// Read the current generation settings back out of the OPEN settings popover. Flow's controls are
// radio-style toggles; a silent mis-click (the old "1x" vs "x1" label) leaves the previous value
// in place and burns credits on the wrong generation, so callers verify against this.
export async function readPopoverSettings(page: Page): Promise<PopoverSettings> {
  return page.evaluate(() => {
    const visible = (e: Element): boolean => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const on = (e: Element): boolean =>
      ["aria-checked", "aria-pressed", "aria-selected"].some((a) => e.getAttribute(a) === "true") ||
      e.parentElement?.classList.contains("mat-button-toggle-checked") === true;
    const texts = [...document.querySelectorAll("[role=radio]")]
      .filter((e) => visible(e) && on(e))
      .map((e) => ((e as HTMLElement).innerText || e.textContent || "").replace(/\s+/g, " ").trim());
    const out: { mode?: "image" | "video"; ratio?: string; outputs?: number; model?: string; duration?: number; thinking?: "low" | "medium" | "high"; resolution?: string } = {};
    for (const t of texts) {
      if (/\bVideo$/i.test(t)) out.mode = "video";
      else if (/\bImage$/i.test(t)) out.mode = "image";
      const ratio = t.match(/(\d+:\d+)$/);
      if (ratio) out.ratio = ratio[1];
      const n = t.match(/^(?:x(\d)|(\d)x)$/);
      if (n) out.outputs = Number(n[1] ?? n[2]);
      const level = t.match(/^(Low|Medium|High)$/i);
      if (level) out.thinking = level[1].toLowerCase() as "low" | "medium" | "high";
      const res = t.match(/^(\d{3,4}p)\b/);
      if (res) out.resolution = res[1];
    }
    const pill = document.querySelector('button[aria-label="Settings trigger"]') as HTMLElement | null;
    const secs = (pill?.innerText || "").match(/\b(\d+)s\b/);
    if (out.mode === "video" && secs) out.duration = Number(secs[1]);
    const model = [...document.querySelectorAll("button")].find((b) => visible(b) && /arrow_drop_down/.test(b.textContent || ""));
    if (model) out.model = (model.textContent || "").replace(/arrow_drop_down/, "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
    return out;
  });
}

const MENU_ITEMS = "[role=menuitem],[role=option],[role=menuitemradio]";

// Visible items of the currently open model menu, each tagged data-gflow-model="<index>" so one can be
// clicked by position. Falls back to loose elements for dropdowns that are not role=menu/listbox.
async function tagModelItems(page: Page): Promise<string[]> {
  return page.evaluate((sel) => {
    const visible = (e: Element): boolean => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    document.querySelectorAll("[data-gflow-model]").forEach((e) => e.removeAttribute("data-gflow-model"));
    let items = [...document.querySelectorAll(sel)].filter(visible);
    if (items.length === 0) items = [...document.querySelectorAll("button,li")].filter(visible);
    items.forEach((e, i) => e.setAttribute("data-gflow-model", String(i)));
    // First line only: Flow puts badges such as "Leaving Dec 5" on a second line of the same item.
    return items.map((e) => (((e as HTMLElement).innerText || e.textContent || "").split("\n")[0] ?? "").replace(/\s+/g, " ").trim());
  }, MENU_ITEMS);
}

// Choose a model from an ALREADY-OPEN model menu. Returns the option text that was clicked, or the
// reason it could not be (no/ambiguous match, with the real options listed). Split out from pickModel so
// callers that open the dropdown themselves (e.g. a section-scoped Agent Settings dropdown) don't
// re-open and accidentally close it.
export async function selectModelOption(page: Page, model: string): Promise<{ chosen?: string; error?: string }> {
  const items = await tagModelItems(page);
  const res = resolveModel(items, model);
  if (res.match === undefined) {
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(patient(300));
    return { error: res.error };
  }
  const index = items.findIndex((t) => t === res.match);
  const marked = page.locator(`[data-gflow-model="${index}"]`).first();
  await marked.click({ timeout: patient(4000) }).catch(() => marked.click({ force: true, timeout: 2000 }).catch(() => undefined));
  await page.evaluate(() => document.querySelectorAll("[data-gflow-model]").forEach((e) => e.removeAttribute("data-gflow-model")));
  await page.waitForTimeout(patient(300));
  return { chosen: res.match };
}

// Open a model dropdown (arrow_drop_down) and pick the option matching `model` (see resolveModel).
// Verified: after selecting, the dropdown trigger must show exactly the chosen model. A pick can
// fail silently (the option click swallows errors), and continuing would generate with the
// previous model and waste credits — so retry once, then fail loudly. `reopen` restores the
// container holding the dropdown (e.g. the settings popover, which the inter-attempt
// dismissOpenLayers closes); callers whose dropdown sits directly on the page omit it.
export async function pickModel(page: Page, model: string, reopen?: () => Promise<void>): Promise<void> {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) {
      await dismissOpenLayers(page);
      await reopen?.();
    }
    if (!(await pickOption(page, /arrow_drop_down/))) {
      if (attempt === 0) return; // no model dropdown here (e.g. the fixture) — keep current settings
      break;
    }
    // Wait for the menu's options to mount instead of a fixed pause. Fall through on timeout so a
    // markup change degrades to the old fixed-wait behavior.
    await page
      .locator(MENU_ITEMS)
      .first()
      .waitFor({ state: "visible", timeout: patient(3000) })
      .catch(() => page.waitForTimeout(patient(700)));
    const picked = await selectModelOption(page, model);
    if (picked.error) {
      // A wrong name is not transient: retrying cannot fix it.
      await dismissOpenLayers(page);
      throw new UiContractError(`Could not select model "${model}": ${picked.error}`);
    }
    if (picked.chosen && (await modelTriggerShows(page, picked.chosen))) return;
    lastError = "the selection did not take effect";
  }
  // Leave no half-open layers behind: a popover left over the prompt box would silently
  // poison the next command's applySettings.
  await dismissOpenLayers(page);
  throw new UiContractError(`Could not select model "${model}" in Flow${lastError ? ` (${lastError})` : ""}.`);
}

// True when a visible model-dropdown trigger (the arrow_drop_down button) displays exactly `chosen`
// (exact, so "Nano Banana 2" is not satisfied by a trigger still showing "Nano Banana 2.1").
async function modelTriggerShows(page: Page, chosen: string): Promise<boolean> {
  const target = normalizeName(chosen);
  return page.evaluate((t) => {
    const norm = (s: string | null) => (s || "").replace(/arrow_drop_down/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
    return [...document.querySelectorAll("button")]
      .filter((b) => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && /arrow_drop_down/.test(b.textContent || "");
      })
      .some((b) => norm(b.textContent) === t);
  }, target);
}

// Set the video length on paid plans, where it is a slider. Drives it with the keyboard like a person would:
// Home goes to the minimum, then one ArrowRight per second. Returns false when there is no slider (older or free
// UI, where the length is fixed); throws when the length cannot be reached.
export async function setVideoLength(page: Page, seconds: number): Promise<boolean> {
  const slider = page.locator('input[aria-label="Length"]').first();
  if ((await slider.count()) === 0) return false;
  const readSeconds = (): Promise<number | undefined> =>
    page.evaluate(() => {
      const hit = [...document.querySelectorAll(".cdk-overlay-container *")]
        .filter((e) => e.children.length === 0)
        .map((e) => (e.textContent ?? "").match(/^\s*(\d+)\s*Sec/i))
        .find(Boolean);
      return hit ? Number(hit[1]) : undefined;
    });
  await slider.focus();
  await page.keyboard.press("Home");
  await page.waitForTimeout(patient(200));
  const min = await readSeconds();
  if (min === undefined) throw new UiContractError("Could not read the video length from the settings popover.");
  if (seconds < min) throw new UiContractError(`Video length ${seconds}s is below the minimum of ${min}s.`);
  for (let i = 0; i < seconds - min; i += 1) await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(patient(300));
  const now = await readSeconds();
  if (now !== seconds) {
    throw new UiContractError(`Video length ${seconds}s is not available (the slider stops at ${now ?? "?"}s; it starts at ${min}s).`);
  }
  return true;
}

export interface SettingsInfo extends PopoverSettings {
  models: string[];
  ratios: string[];
  /** Video only, e.g. ["4s","6s","8s"] when the length is a set of buttons. */
  durations: string[];
  /** Video only: the length slider's range in seconds (paid plans), e.g. 3 to 15. */
  lengthRange?: { min: number; max: number };
  /** ["low","medium","high"] when the current model has a thinking level. */
  thinkingLevels: string[];
  /** Video only, e.g. ["360p","720p"]. */
  resolutions: string[];
  /** Flow's own cost line, e.g. "0 credits". */
  cost?: string;
}

// Open the settings popover in `mode` and report what is selected and what is on offer, so an agent can
// choose valid values without looking at the screen. Switching mode is harmless: every job re-applies it.
export async function describeSettings(page: Page, settingsButton: Locator, mode: "image" | "video"): Promise<SettingsInfo> {
  await dismissOpenLayers(page);
  await settingsButton.click({ force: true });
  await page.waitForTimeout(patient(700));
  await pickOption(page, mode === "video" ? /Video$/ : /Image$/);
  await page.waitForTimeout(patient(500));

  const current = await readPopoverSettings(page);
  const facts = await page.evaluate(() => {
    const visible = (e: Element): boolean => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const radios = [...document.querySelectorAll("[role=radio]")]
      .filter(visible)
      .map((e) => ((e as HTMLElement).innerText || e.textContent || "").replace(/\s+/g, " ").trim());
    const body = [...document.querySelectorAll(".cdk-overlay-container")].map((e) => (e as HTMLElement).innerText || "").join(" ");
    // The Length slider (paid plans): its value counts from the minimum, and a label next to it reads "8 Sec".
    let lengthRange: { min: number; max: number } | undefined;
    const slider = document.querySelector('input[aria-label="Length"]') as HTMLInputElement | null;
    if (slider) {
      const label = [...document.querySelectorAll(".cdk-overlay-container *")]
        .filter((e) => e.children.length === 0)
        .map((e) => (e.textContent ?? "").match(/^\s*(\d+)\s*Sec/i))
        .find(Boolean);
      if (label) {
        const offset = Number(label[1]) - Number(slider.value);
        lengthRange = { min: offset + Number(slider.min), max: offset + Number(slider.max) };
      }
    }
    return {
      ratios: radios.map((t) => t.match(/(\d+:\d+)$/)?.[1]).filter((t): t is string => Boolean(t)),
      durations: radios.filter((t) => /^\d+s$/.test(t)),
      lengthRange,
      thinkingLevels: radios.filter((t) => /^(Low|Medium|High)$/i.test(t)).map((t) => t.toLowerCase()),
      resolutions: radios.map((t) => t.match(/^(\d{3,4}p)\b/)?.[1]).filter((t): t is string => Boolean(t)),
      cost: body.match(/will use\s+([\d.,]+\s+credits?)/i)?.[1]
    };
  });

  let models: string[] = [];
  if (await pickOption(page, /arrow_drop_down/)) {
    await page.locator(MENU_ITEMS).first().waitFor({ state: "visible", timeout: patient(3000) }).catch(() => undefined);
    models = (await tagModelItems(page)).map((t) => t.replace(/^[^\p{L}\p{N}]+/u, "").trim());
    await page.evaluate(() => document.querySelectorAll("[data-gflow-model]").forEach((e) => e.removeAttribute("data-gflow-model")));
  }
  await dismissOpenLayers(page);
  return { ...current, ...facts, models };
}

// Close every lingering popup layer (settings popover, model menu, asset picker, dialogs). A layer left open
// swallows pointer events aimed at the page underneath, which breaks the NEXT command: a second upload cannot
// open the picker, a click on the prompt box lands on a menu.
//
// Current Flow draws these as Angular CDK overlay panes (".cdk-overlay-container > .cdk-overlay-pane"); older
// builds used Radix wrappers, so both are recognised. Escape closes one layer at a time (model menu first, then
// the popover under it), so repeat until none is visible, and fall back to clicking a backdrop if Escape is
// ignored. Tooltips are overlay panes too but disappear on their own, so they do not count.
// Returns true when nothing is left open.
export async function dismissOpenLayers(page: Page): Promise<boolean> {
  const openLayers = (): Promise<number> =>
    page.evaluate(() => {
      const visible = (e: Element): boolean => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const panes = [...document.querySelectorAll(".cdk-overlay-container .cdk-overlay-pane")].filter(
        (e) => visible(e) && !e.querySelector(".mdc-tooltip, mat-tooltip-component, .mat-mdc-tooltip-surface")
      );
      const radix = [...document.querySelectorAll("[data-radix-popper-content-wrapper], [data-radix-menu-content][data-state=open]")].filter(visible);
      return panes.length + radix.length;
    });

  for (let attempt = 0; attempt < 8; attempt += 1) {
    if ((await openLayers().catch(() => 0)) === 0) return true;
    await page.keyboard.press("Escape").catch(() => undefined);
    await page.waitForTimeout(patient(250));
  }
  if ((await openLayers().catch(() => 0)) === 0) return true;

  // Escape did nothing (focus elsewhere?): click the backdrop, which dismisses a modal layer.
  const backdrop = page.locator(".cdk-overlay-backdrop-showing, .cdk-overlay-backdrop").last();
  if (await backdrop.isVisible().catch(() => false)) {
    await backdrop.click({ force: true, timeout: 2000 }).catch(() => undefined);
    await page.waitForTimeout(patient(300));
  }
  return (await openLayers().catch(() => 0)) === 0;
}

export const FLOW_BASE = "https://flow.google.com";

// Flow serves each signed-in Google account under its own prefix: account 0 is "https://flow.google.com/...",
// account 1 is "https://flow.google.com/u/1/...". A project only exists under the account that owns it (the
// other prefix says "Project not found"), so every URL the tool builds must carry the right prefix. One
// "active account" is kept here and applied by flowBase()/projectSubUrl().
let activeAccount = 0;

export function setFlowAccount(index: number): void {
  activeAccount = Number.isInteger(index) && index > 0 ? index : 0;
}

export const getFlowAccount = (): number => activeAccount;

/** Flow's base URL for the active account. */
export const flowBase = (): string => (activeAccount > 0 ? `${FLOW_BASE}/u/${activeAccount}` : FLOW_BASE);

/** Account index encoded in a Flow URL (0 when there is no /u/N prefix). */
export function accountFromUrl(url: string): number {
  const m = url.match(/^https:\/\/flow\.google\.com\/u\/(\d+)(?=[/?#]|$)/);
  return m ? Number(m[1]) : 0;
}
// "character" is the new-character editor (the old "characters" path is a 404 in current Flow).
export type ProjectSub = "" | "character" | "characters" | "tools" | "create-tool";

/** Card links on the dashboard are root-relative ("/project/<id>"); keep the active account's prefix. */
function withAccountPrefix(href: string): string {
  return activeAccount > 0 && href.startsWith("/") && !href.startsWith("/u/") ? `/u/${activeAccount}${href}` : href;
}

export function projectIdFromUrl(url: string): string | undefined {
  const m = url.match(/\/project\/([0-9a-f-]+)/i);
  return m ? m[1] : undefined;
}

export function projectSubUrl(projectId: string, sub: ProjectSub): string {
  return `${flowBase()}/project/${projectId}${sub ? `/${sub}` : ""}`;
}

// Ensure the page is inside a project and return its id. When `projectName` is given,
// open that named project from the dashboard; otherwise use the project already open
// (or open/create one, matching FlowPage.ensureProject's older behavior).
export async function navigateToProject(page: Page, projectName?: string): Promise<string> {
  const current = projectIdFromUrl(page.url());
  if (!projectName && current) return current;

  if (projectName) {
    // The dashboard renders each project as a thumbnail <a href="…/project/<id>"> with the
    // name/timestamp in a sibling label (projects are named by timestamp unless renamed),
    // so match the card whose surrounding label contains the name and open it by href.
    await page.goto(flowBase(), { waitUntil: "domcontentloaded" });
    await page.locator('a[href*="/project/"]').first().waitFor({ state: "visible", timeout: patient(15000) }).catch(() => undefined);
    const href = await page.evaluate((name) => {
      const linkSel = 'a[href*="/project/"]';
      for (const a of [...document.querySelectorAll(linkSel)]) {
        // Climb to the largest ancestor that still wraps exactly this one card (its label
        // sibling lives there), without reaching the grid that holds every card.
        let card: Element = a;
        while (card.parentElement && card.parentElement.querySelectorAll(linkSel).length === 1) {
          card = card.parentElement;
        }
        if ((card.textContent || "").includes(name)) return a.getAttribute("href");
      }
      return null;
    }, projectName);
    if (!href) throw new Error(`Could not find a Flow project matching "${projectName}".`);
    await page.goto(new URL(withAccountPrefix(href), FLOW_BASE).toString(), { waitUntil: "domcontentloaded" });
    await page.waitForURL(/\/project\/[0-9a-f-]+/i, { timeout: patient(20000) }).catch(() => undefined);
    const opened = projectIdFromUrl(page.url());
    if (!opened) throw new Error(`Could not open project "${projectName}".`);
    return opened;
  }

  // No name, not in a project: open/create the first project.
  const newProject = page.getByRole("button", { name: /new project/i }).first();
  if (await newProject.count()) {
    await newProject.click().catch(() => undefined);
    await page.waitForURL(/\/project\/[0-9a-f-]+/i, { timeout: patient(20000) }).catch(() => undefined);
  }
  const id = projectIdFromUrl(page.url());
  if (!id) throw new Error("No Flow project is open and one could not be created.");
  return id;
}

// Like navigateToProject, but for commands that inspect or modify EXISTING content
// (media list, edit, scenes, extend): never create a project — a brand-new empty project
// cannot contain what the user asked for. With no name and no open project, fall back to
// the most recent project card on the dashboard.
export async function resolveExistingProject(page: Page, projectName?: string): Promise<string> {
  if (projectName) return navigateToProject(page, projectName);
  const current = projectIdFromUrl(page.url());
  if (current) return current;

  await page.goto(flowBase(), { waitUntil: "domcontentloaded" });
  const firstCard = page.locator('a[href*="/project/"]').first();
  await firstCard.waitFor({ state: "visible", timeout: patient(15000) }).catch(() => undefined);
  const href = await firstCard.getAttribute("href").catch(() => null);
  const id = href ? projectIdFromUrl(href) : undefined;
  if (!id) throw new Error("No Flow project found. Pass --project or create one in Flow first.");
  return id;
}

// Pick an option inside the block whose heading matches `sectionLabel` (Agent Settings
// renders identical Image/Video blocks, so global text matching is ambiguous).
export async function pickOptionInSection(page: Page, sectionLabel: RegExp, pattern: RegExp): Promise<boolean> {
  const marked = await page.evaluate(
    ({ sLabel, sFlags, pSource, pFlags }) => {
      const labelRe = new RegExp(sLabel, sFlags);
      const re = new RegExp(pSource, pFlags);
      const heading = [...document.querySelectorAll("*")].find(
        (e) => e.children.length === 0 && labelRe.test((e.textContent || "").trim())
      );
      if (!heading) return false;
      const container = heading.closest("section,div,[role=group]");
      const section = (container && container.querySelectorAll("button,[role=button],[role=radio],[role=menuitemradio],[role=option]").length > 0)
        ? container
        : container?.parentElement ?? document.body;
      const el = [...section.querySelectorAll("button,[role=button],[role=radio],[role=menuitemradio],[role=option]")]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        })
        .find((b) => re.test((b.textContent || "").trim()));
      if (!el) return false;
      el.setAttribute("data-gflow-pick", "1");
      return true;
    },
    { sLabel: sectionLabel.source, sFlags: sectionLabel.flags, pSource: pattern.source, pFlags: pattern.flags }
  );
  if (!marked) return false;
  await clickMarked(page);
  await page.waitForTimeout(patient(250));
  return true;
}

// Open the media picker via a trigger button (its text matches `triggerText`),
// upload a local file, wait for it to auto-select, then confirm with "Add to Prompt".
export async function uploadMedia(page: Page, triggerText: RegExp, filePath: string): Promise<void> {
  const trigger = page.locator("button").filter({ hasText: triggerText }).first();
  await trigger.click().catch(() => undefined);
  const dialog = page.locator("[role=dialog],[aria-modal=true]").first();
  await dialog.waitFor({ state: "visible", timeout: patient(10000) }).catch(() => undefined);

  const uploadButton = dialog.locator("button").filter({ hasText: /upload/i }).first();
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser", { timeout: patient(15000) }),
    uploadButton.click()
  ]);
  await chooser.setFiles(filePath);

  const selected = dialog.locator('[role=option][aria-selected="true"]').first();
  await selected.waitFor({ state: "visible", timeout: patient(30000) }).catch(async () => {
    await dialog.locator("[role=option]").first().click().catch(() => undefined);
  });
  await confirmPicker(page, dialog);
}

// Flow's "Add ingredients" picker lives in the CDK overlay: tabs (All, Images, Videos, Voices, Characters, ...),
// a search box, a list of assets (`[role=option]`, title on the first line, type on the second) and an
// "Add to prompt" button. Pick an asset by its exact title and confirm. A wrong name is a per-job error that
// lists what the picker does contain, rather than a silent no-op that generates without the reference.
const PICKER = ".cdk-overlay-container";

export async function pickAssetByName(page: Page, name: string, tab?: RegExp): Promise<void> {
  const options = page.locator(`${PICKER} [role=option]`);
  await options.first().waitFor({ state: "visible", timeout: patient(10000) }).catch(() => undefined);
  if (tab) {
    await page.locator(`${PICKER} [role=tab]`).filter({ hasText: tab }).first().click().catch(() => undefined);
    await page.waitForTimeout(patient(600));
  }
  const wanted = options.filter({ has: page.getByText(name, { exact: true }) }).first();
  const found = await wanted.waitFor({ state: "visible", timeout: patient(8000) }).then(() => true).catch(() => false);
  if (!found) {
    const titles = (await options.allInnerTexts()).map((t) => t.split("\n")[0]?.trim()).filter(Boolean).slice(0, 12);
    await dismissOpenLayers(page);
    throw new GenerationFailedError(`"${name}" was not found in Flow's asset picker${tab ? ` (${tab.source} tab)` : ""}. It has: ${titles.join(", ") || "nothing"}.`);
  }
  await wanted.click();
  await finishPick(page, options);
}

// Characters are added the moment they are clicked (the picker closes); images show a preview with an
// "Add to prompt" button. Handle both: confirm if the button shows up, otherwise accept that it closed.
async function finishPick(page: Page, options: Locator): Promise<void> {
  const confirm = page.locator(`${PICKER} button`).filter({ hasText: /add to (prompt|scene|character)/i }).first();
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    if (!(await options.first().isVisible().catch(() => false))) return;
    if (await confirm.isVisible().catch(() => false)) {
      await confirm.click();
      break;
    }
    await page.waitForTimeout(patient(200));
  }
  await options.first().waitFor({ state: "hidden", timeout: patient(10000) }).catch(() => undefined);
}

/**
 * Upload a local file through the OPEN ingredient picker: "Upload media" opens a native file chooser; the file
 * then shows in the list as "Uploading" and turns into a normal asset (it is not auto-selected any more).
 * Resolves when the upload has finished.
 */
export async function uploadViaPicker(page: Page, filePath: string): Promise<void> {
  const name = filePath.split(/[\\/]/).pop() ?? filePath;
  const upload = page.locator(`${PICKER} button`).filter({ hasText: /upload media/i }).first();
  await upload.waitFor({ state: "visible", timeout: patient(10000) });
  const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: patient(10000) }), upload.click()]);
  await chooser.setFiles(filePath);
  const done = await page
    .waitForFunction(
      (n) => {
        const item = [...document.querySelectorAll(".cdk-overlay-container [role=option]")].find((o) => ((o as HTMLElement).innerText || "").includes(n));
        return Boolean(item) && !/uploading/i.test((item as HTMLElement).innerText);
      },
      name,
      { timeout: patient(90000) }
    )
    .then(() => true)
    .catch(() => false);
  if (!done) throw new GFlowError("UPLOAD_FAILED", `Flow did not finish uploading "${name}" (unsupported file, a very large file, or a slow connection; set GFLOW_PATIENCE=6 to wait longer).`);
}

/** Flow serves the same image as `.../asb/<token>=s512-rw` (thumbnail), `=s1600-rw`, ...: the token is the identity. */
export const assetToken = (src: string): string => src.split("=")[0] ?? src;

/**
 * Pick an asset in the (already open) picker by the image it shows rather than by its title. Titles are
 * auto-generated and often duplicated ("Ceramic teapot on wooden table" twice); the thumbnail token of the
 * option equals the token of the project grid tile, so it identifies exactly one asset. The list is virtual,
 * so scroll it until the option appears.
 */
export async function pickAssetBySrc(page: Page, tileSrc: string): Promise<void> {
  const options = page.locator(`${PICKER} [role=option]`);
  await options.first().waitFor({ state: "visible", timeout: patient(10000) }).catch(() => undefined);
  const token = assetToken(tileSrc);
  let marked = false;
  for (let attempt = 0; attempt < 12 && !marked; attempt += 1) {
    marked = await page.evaluate((t) => {
      document.querySelectorAll("[data-gflow-asset]").forEach((e) => e.removeAttribute("data-gflow-asset"));
      const hit = [...document.querySelectorAll(".cdk-overlay-container [role=option]")].find(
        (o) => ((o.querySelector("img") as HTMLImageElement | null)?.src ?? "").split("=")[0] === t
      );
      hit?.setAttribute("data-gflow-asset", "1");
      return Boolean(hit);
    }, token);
    if (marked) break;
    // Not rendered yet: scroll every scrollable region inside the picker one page and look again.
    await page.evaluate(() => {
      for (const el of document.querySelectorAll(".cdk-overlay-container *")) {
        if (!/(auto|scroll)/.test(getComputedStyle(el).overflowY) || el.scrollHeight <= el.clientHeight + 4) continue;
        el.scrollTop = el.scrollTop + el.clientHeight;
      }
    });
    await page.waitForTimeout(patient(400));
  }
  if (!marked) {
    await dismissOpenLayers(page);
    throw new GenerationFailedError("That image was not found in Flow's asset picker (it may be in the trash or not synced yet).");
  }
  await page.locator('[data-gflow-asset="1"]').first().click();
  await page.evaluate(() => document.querySelectorAll("[data-gflow-asset]").forEach((e) => e.removeAttribute("data-gflow-asset")));
  await finishPick(page, options);
}

// Open the media picker from `triggerText` and pick an existing project asset by title.
export async function addFromProject(page: Page, triggerText: RegExp, name: string): Promise<void> {
  const trigger = page.locator("button").filter({ hasText: triggerText }).first();
  await trigger.click().catch(() => undefined);
  await pickAssetByName(page, name);
}

export async function confirmPicker(page: Page, dialog: Locator): Promise<void> {
  const confirm = dialog.locator("button").filter({ hasText: /add to (prompt|scene|character)/i }).first();
  await confirm.click();
  await dialog.waitFor({ state: "hidden", timeout: patient(10000) });
}

/**
 * Put `text` into a prompt box (rich-text editor or textarea) that already has focus, and check that it landed.
 *
 * Typing key by key (`pressSequentially`) had two faults. A newline key press does nothing in Flow's editor, so
 * every line break was dropped and "a\nb" became "ab": a prompt made of one instruction per line turned into one
 * run-on line. And at 8 ms a key, a 2,000-character prompt needed 16 s and hit the 20 s step timeout. Inserting
 * the whole text at once keeps line breaks (as paragraphs) and takes a few milliseconds. If the editor does not
 * take it, fall back to typing line by line with Shift+Enter, with a timeout that grows with the text.
 */
export async function enterText(page: Page, box: Locator, text: string): Promise<void> {
  const squash = (t: string): string => t.replace(/\s+/g, "");
  const read = (): Promise<string> =>
    box.evaluate((el) => (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : (el as HTMLElement).innerText ?? ""));
  const want = squash(text);

  await page.keyboard.insertText(text);
  await page.waitForTimeout(patient(150));
  if (squash(await read().catch(() => "")) === want) return;

  await box.press("ControlOrMeta+a").catch(() => undefined);
  await box.press("Backspace").catch(() => undefined);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) await box.press("Shift+Enter");
    if (lines[i]) await box.pressSequentially(lines[i], { delay: 8, timeout: patient(20000) + lines[i].length * 20 });
  }
  if (squash(await read().catch(() => "")) !== want) {
    throw new UiContractError("the prompt text did not land in Flow's prompt box intact");
  }
}
