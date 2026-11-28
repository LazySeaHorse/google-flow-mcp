import { patient } from "../flow/patience.js";
import type { Page } from "playwright";
import { applyPatienceToPage, openBrowserSession, type BrowserChannel, type BrowserSession } from "../browser/session.js";
import { bumpPatience, getPatience, observeLoad } from "../flow/patience.js";
import { GFlowError } from "../errors.js";
import { AgentPage } from "../flow/agent.js";
import { CharacterPage } from "../flow/characters.js";
import { EditPage, scrapeProjectMedia } from "../flow/edit.js";
import { flowLocators } from "../flow/locators.js";
import { FlowPage, isFlowUrl } from "../flow/page.js";
import { ScenePage } from "../flow/scene.js";
import type { AgentAutomation, CharacterAutomation, EditAutomation, FlowAutomation, ProjectMedia, SceneAutomation } from "../flow/types.js";
import { accountFromUrl, describeSettings, getFlowAccount, navigateToProject, projectIdFromUrl, projectSubUrl, setFlowAccount, type SettingsInfo } from "../flow/ui.js";
import { isUuid } from "./registry.js";

export class ProjectRequiredError extends GFlowError {
  constructor() {
    super(
      "PROJECT_REQUIRED",
      "No Flow project is selected. Open a project in the browser window, or call project(set=<name or id>)."
    );
  }
}

export interface Automations {
  flow: FlowAutomation;
  characters: CharacterAutomation;
  edit: EditAutomation;
  scenes: SceneAutomation;
  agent: AgentAutomation;
}

/**
 * Everything the MCP server needs from the browser side. The real implementation drives Flow through
 * gflow's page classes; tests supply fakes, so the whole server is verifiable without a browser.
 */
export interface FlowBackend {
  automations(): Promise<Automations>;
  /** Pinned project id, else the project the tab is currently on. May start the browser; never navigates. */
  activeProjectId(): Promise<string | undefined>;
  /**
   * Pin a project by id or (partial) name and navigate there. Never creates a project. A project id is looked up in
   * each signed-in Google account in turn (or only `opts.account` when given); the account that has it is remembered.
   */
  setProject(idOrName: string, opts?: { account?: number }): Promise<string>;
  /**
   * Make sure the tab is on the active project (by URL, never by name) and return its id.
   * `root` also leaves any sub-view (characters, scene editor...) so the prompt box is available.
   * `fresh` always reloads the project root: jobs start from a clean page (no leftover references in the prompt bar,
   * All-media view, grid scrolled to the top).
   * Throws instead of ever creating a new project.
   */
  ensureProject(opts?: { root?: boolean; fresh?: boolean }): Promise<string>;
  /**
   * Scan the active project's media. `complete` is true only when the grid was scrolled to its end and
   * stopped growing, i.e. an id missing from `media` really is gone from Flow (not merely scrolled out
   * of a lazily-rendered list). Only a complete scan may be used to retire aliases.
   */
  scanMedia(): Promise<{ media: ProjectMedia[]; complete: boolean }>;
  /** Current selection and the valid options of Flow's settings popover for a mode (opens/closes it). */
  readSettings(mode: "image" | "video"): Promise<SettingsInfo>;
  screenshot(): Promise<Buffer>;
  close(): Promise<void>;
}

export interface RealBackendOptions {
  profile: string;
  headed: boolean;
  browser: BrowserChannel;
  /**
   * Called once right after the browser session opens and before the first navigation. Test seam:
   * lets integration tests install request routes or pre-position the tab.
   */
  onSession?: (session: BrowserSession) => Promise<void> | void;
}

const SCROLL_STEP_PAUSE_MS = 700;
const SCROLL_MAX_STEPS = 120;
const SCROLL_STABLE_ROUNDS = 2;

/**
 * Collect every media tile of the project grid. Flow virtualises the grid: only tiles near the scroll position
 * exist in the DOM, so a single scrape at one position sees a window, not the project. Walk the grid from top to
 * bottom in overlapping steps, remembering each tile by media id, and stop when every scroll container is at
 * its end and nothing new has appeared for a couple of rounds. `complete` is false if it gave up first, in which
 * case the caller must not treat a missing id as deleted.
 */
export async function collectMedia(page: Page): Promise<{ media: ProjectMedia[]; complete: boolean }> {
  const found = new Map<string, ProjectMedia>();
  const harvest = async (): Promise<void> => {
    for (const item of await scrapeProjectMedia(page)) if (!found.has(item.id)) found.set(item.id, item);
  };
  // One pass over every scroll container (and the window): move it by `fraction` of its height (0 = to the top)
  // and report whether all of them are now at their end.
  const scrollAll = (mode: "top" | "step"): Promise<boolean> =>
    page.evaluate((m) => {
      let allAtEnd = true;
      const regions: Array<Element | Window> = [window];
      for (const el of document.querySelectorAll("*")) {
        const style = getComputedStyle(el);
        if (/(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4) regions.push(el);
      }
      for (const region of regions) {
        if (region instanceof Window) {
          const doc = document.scrollingElement ?? document.documentElement;
          if (m === "top") region.scrollTo(0, 0);
          else region.scrollBy(0, Math.round(region.innerHeight * 0.8));
          if (doc.scrollTop + region.innerHeight < doc.scrollHeight - 4) allAtEnd = false;
        } else if (m === "top") {
          region.scrollTop = 0;
          allAtEnd = false;
        } else {
          region.scrollTop += Math.round(region.clientHeight * 0.8);
          if (region.scrollTop + region.clientHeight < region.scrollHeight - 4) allAtEnd = false;
        }
      }
      return allAtEnd;
    }, mode);

  await scrollAll("top");
  await page.waitForTimeout(SCROLL_STEP_PAUSE_MS);
  let stable = 0;
  let last = -1;
  for (let step = 0; step < SCROLL_MAX_STEPS; step++) {
    await harvest();
    const atEnd = await scrollAll("step");
    await page.waitForTimeout(SCROLL_STEP_PAUSE_MS);
    stable = atEnd && found.size === last ? stable + 1 : 0;
    last = found.size;
    if (stable >= SCROLL_STABLE_ROUNDS) {
      await harvest();
      await scrollAll("top");
      return { media: [...found.values()], complete: true };
    }
  }
  await scrollAll("top");
  return { media: [...found.values()], complete: false };
}

export function createRealBackend(options: RealBackendOptions): FlowBackend {
  let session: BrowserSession | undefined;
  let starting: Promise<{ session: BrowserSession; automations: Automations }> | undefined;
  let pinned: string | undefined;
  /** Which signed-in Google account (the /u/N prefix) owns each project we have opened. */
  const accounts = new Map<string, number>();

  async function start(): Promise<{ session: BrowserSession; automations: Automations }> {
    // A closed tab/window invalidates the session; reconnect transparently.
    if (session && session.page.isClosed()) {
      await session.close().catch(() => undefined);
      session = undefined;
      starting = undefined;
    }
    starting ??= (async () => {
      const opened = await openBrowserSession(options);
      await options.onSession?.(opened);
      const flow = new FlowPage(opened.page);
      if (!isFlowUrl(opened.page.url())) {
        await flow.open();
      } else {
        // The tab is already on Flow (possibly inside a project the user opened): keep it there.
        const locators = flowLocators(opened.page);
        await locators.promptBox
          .first()
          .or(locators.dashboardMarker.first())
          .waitFor({ state: "visible", timeout: patient(20000) })
          .catch(() => undefined);
      }
      await flow.assertReady();
      session = opened;
      const automations: Automations = {
        flow,
        characters: new CharacterPage(opened.page),
        edit: new EditPage(opened.page),
        scenes: new ScenePage(opened.page),
        agent: new AgentPage(opened.page)
      };
      return { session: opened, automations };
    })().catch((error: unknown) => {
      starting = undefined; // allow a retry after e.g. LOGIN_REQUIRED is fixed
      throw error;
    });
    return starting;
  }

  const pageOf = async (): Promise<Page> => (await start()).session.page;

  /** Make every URL built from here on use the account that owns `projectId`. */
  function useAccountFor(projectId: string, page: Page): void {
    const fromTab = projectIdFromUrl(page.url()) === projectId ? accountFromUrl(page.url()) : undefined;
    const account = accounts.get(projectId) ?? fromTab ?? 0;
    accounts.set(projectId, account);
    setFlowAccount(account);
  }

  /** How long Flow took to become usable tells how patient to be with every later step (slow connections). */
  function noteLoadTime(page: Page, loadMs: number): void {
    const before = getPatience();
    const factor = observeLoad(loadMs);
    applyPatienceToPage(page);
    if (factor !== before && factor > 1) {
      console.error(`gflow mcp: slow connection (Flow took ${Math.round(loadMs / 1000)}s to load); waiting ${factor}x longer for its UI`);
    }
  }

  const isTimeoutError = (error: unknown): boolean => error instanceof Error && error.name === "TimeoutError";

  /** Be twice as patient and say so. */
  function beMorePatient(page: Page, why: string): void {
    const factor = bumpPatience();
    applyPatienceToPage(page);
    console.error(`gflow mcp: ${why}; waiting ${factor}x longer for Flow from now on`);
  }

  /** page.goto that retries with more patience when the page is simply slow (a timeout), up to twice. */
  async function gotoPatiently(page: Page, url: string): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await page.goto(url, { waitUntil: "domcontentloaded" });
        return;
      } catch (error) {
        if (!isTimeoutError(error) || attempt >= 2) throw error;
        beMorePatient(page, "page load timed out");
      }
    }
  }

  const MAX_ACCOUNTS = 4;

  /** Open a project by id, trying the accounts in turn until the one that owns it shows the prompt box. */
  async function openProjectById(page: Page, id: string, hint?: number): Promise<void> {
    const known = accounts.get(id);
    const order = hint !== undefined ? [hint] : [known, 0, ...Array.from({ length: MAX_ACCOUNTS - 1 }, (_, i) => i + 1)];
    const candidates = order.filter((v, i, all): v is number => v !== undefined && all.indexOf(v) === i);
    const locators = flowLocators(page);
    for (let round = 0; round < 3; round += 1) {
      let timedOut = false;
      for (const account of candidates) {
        setFlowAccount(account);
        const startedAt = Date.now();
        await gotoPatiently(page, projectSubUrl(id, ""));
        // Another account's project shows "Project not found" instead of the editor, so this decides quickly.
        const outcome = await Promise.race([
          locators.promptBox.first().waitFor({ state: "visible", timeout: patient(15000) }).then(() => "found" as const),
          page.getByText(/project not found/i).first().waitFor({ state: "visible", timeout: patient(15000) }).then(() => "missing" as const)
        ]).catch(() => "timeout" as const);
        if (outcome === "found" && projectIdFromUrl(page.url()) === id) {
          accounts.set(id, account);
          noteLoadTime(page, Date.now() - startedAt);
          return;
        }
        if (outcome === "timeout") timedOut = true;
      }
      // Every account answered "not found": a real miss. A timeout means a slow page, so wait longer and look again.
      if (!timedOut) break;
      beMorePatient(page, "Flow did not show the project in time");
    }
    setFlowAccount(accounts.get(pinned ?? "") ?? 0);
    throw new Error(
      hint !== undefined
        ? `Project ${id} was not found in Google account ${hint}.`
        : `Project ${id} was not found in any signed-in Google account (tried accounts 0 to ${MAX_ACCOUNTS - 1}).`
    );
  }

  async function ensureProject(opts?: { root?: boolean; fresh?: boolean }): Promise<string> {
    const page = await pageOf();
    const target = pinned ?? projectIdFromUrl(page.url());
    if (!target) throw new ProjectRequiredError();
    useAccountFor(target, page);

    const rootUrl = projectSubUrl(target, "");
    const onProject = projectIdFromUrl(page.url()) === target;
    const atRoot = onProject && page.url().replace(/[?#].*$/, "").replace(/\/$/, "") === rootUrl;
    if (!onProject || opts?.fresh || (opts?.root && !atRoot)) {
      const startedAt = Date.now();
      await gotoPatiently(page, rootUrl);
      const prompt = flowLocators(page).promptBox.first();
      let ready = await prompt.waitFor({ state: "visible", timeout: patient(20000) }).then(() => true).catch(() => false);
      if (!ready) {
        beMorePatient(page, "the project page was slow to show its prompt box");
        ready = await prompt.waitFor({ state: "visible", timeout: patient(20000) }).then(() => true).catch(() => false);
      }
      noteLoadTime(page, Date.now() - startedAt);
    }
    if (projectIdFromUrl(page.url()) !== target) {
      throw new Error(`Could not return to the active Flow project (${target}); the tab is at ${page.url()}.`);
    }
    pinned = target;
    return target;
  }


  return {
    async automations() {
      return (await start()).automations;
    },

    async activeProjectId() {
      const page = await pageOf();
      return pinned ?? projectIdFromUrl(page.url());
    },

    async setProject(idOrName: string, opts?: { account?: number }) {
      const page = await pageOf();
      let id: string | undefined;
      if (isUuid(idOrName)) {
        id = idOrName.trim().toLowerCase();
        await openProjectById(page, id, opts?.account);
      } else {
        // By name: search the dashboard of the given account (default: the one in use) and remember where it was.
        if (opts?.account !== undefined) setFlowAccount(opts.account);
        id = await navigateToProject(page, idOrName); // throws if no card matches; never creates
        accounts.set(id, getFlowAccount());
      }
      pinned = id;
      return id;
    },

    ensureProject,

    async scanMedia() {
      const id = await ensureProject({ root: true });
      const page = await pageOf();
      // Always load fresh: a tab already sitting on the project root may hold a stale grid (Flow is a
      // single-page app and does not necessarily re-fetch after server-side deletions), and a stale scan
      // would wrongly keep dead aliases alive. Reloading also resets any lazy-rendering state.
      await page.goto(projectSubUrl(id, ""), { waitUntil: "domcontentloaded" });
      await flowLocators(page).promptBox.first().waitFor({ state: "visible", timeout: patient(20000) }).catch(() => undefined);
      await page.waitForTimeout(patient(1000));
      return collectMedia(page);
    },

    async readSettings(mode) {
      await ensureProject({ root: true });
      const page = await pageOf();
      return describeSettings(page, flowLocators(page).settingsButton.first(), mode);
    },

    async screenshot() {
      return (await pageOf()).screenshot({ type: "png" });
    },

    async close() {
      const current = session;
      session = undefined;
      starting = undefined;
      await current?.close().catch(() => undefined);
    }
  };
}
