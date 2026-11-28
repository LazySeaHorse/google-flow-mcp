import type { Page } from "playwright";
import { openBrowserSession, type BrowserChannel, type BrowserSession } from "../browser/session.js";
import { GFlowError } from "../errors.js";
import { AgentPage } from "../flow/agent.js";
import { CharacterPage } from "../flow/characters.js";
import { EditPage, scrapeProjectMedia } from "../flow/edit.js";
import { flowLocators } from "../flow/locators.js";
import { readMediaRefs } from "../flow/media.js";
import { FlowPage, isFlowUrl } from "../flow/page.js";
import { ScenePage } from "../flow/scene.js";
import type { AgentAutomation, CharacterAutomation, EditAutomation, FlowAutomation, ProjectMedia, SceneAutomation } from "../flow/types.js";
import { describeSettings, navigateToProject, projectIdFromUrl, projectSubUrl, type SettingsInfo } from "../flow/ui.js";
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
  /** Pin a project by id or (partial) name and navigate there. Never creates a project. */
  setProject(idOrName: string): Promise<string>;
  /**
   * Make sure the tab is on the active project (by URL, never by name) and return its id.
   * `root` also leaves any sub-view (characters, scene editor...) so the prompt box is available.
   * Throws instead of ever creating a new project.
   */
  ensureProject(opts?: { root?: boolean }): Promise<string>;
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
const SCROLL_MAX_STEPS = 40;
const SCROLL_STABLE_ROUNDS = 3;

/**
 * Scroll every scrollable region (and the window) to the bottom until the number of Flow-hosted media
 * elements stops growing. Returns true when it stabilised, false if it gave up (so the caller must not
 * treat the scan as complete). Heuristic by design: Flow's grid container is not known in advance, so we
 * scroll every overflow container we can find.
 */
export async function scrollMediaToEnd(page: Page): Promise<boolean> {
  const countMedia = async (): Promise<number> => (await readMediaRefs(page)).length;

  let last = await countMedia();
  let stable = 0;
  for (let step = 0; step < SCROLL_MAX_STEPS; step++) {
    await page.evaluate(() => {
      window.scrollTo(0, document.body.scrollHeight);
      for (const el of document.querySelectorAll("*")) {
        const style = getComputedStyle(el);
        const scrollable = /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 4;
        if (scrollable) el.scrollTop = el.scrollHeight;
      }
    });
    await page.waitForTimeout(SCROLL_STEP_PAUSE_MS);
    const now = await countMedia();
    stable = now === last ? stable + 1 : 0;
    last = now;
    if (stable >= SCROLL_STABLE_ROUNDS) {
      await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
      return true;
    }
  }
  return false;
}

export function createRealBackend(options: RealBackendOptions): FlowBackend {
  let session: BrowserSession | undefined;
  let starting: Promise<{ session: BrowserSession; automations: Automations }> | undefined;
  let pinned: string | undefined;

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
          .waitFor({ state: "visible", timeout: 20000 })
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

  async function ensureProject(opts?: { root?: boolean }): Promise<string> {
    const page = await pageOf();
    const target = pinned ?? projectIdFromUrl(page.url());
    if (!target) throw new ProjectRequiredError();

    const rootUrl = projectSubUrl(target, "");
    const onProject = projectIdFromUrl(page.url()) === target;
    const atRoot = onProject && page.url().replace(/[?#].*$/, "").replace(/\/$/, "") === rootUrl;
    if (!onProject || (opts?.root && !atRoot)) {
      await page.goto(rootUrl, { waitUntil: "domcontentloaded" });
      await flowLocators(page).promptBox.first().waitFor({ state: "visible", timeout: 20000 }).catch(() => undefined);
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

    async setProject(idOrName: string) {
      const page = await pageOf();
      let id: string | undefined;
      if (isUuid(idOrName)) {
        id = idOrName.trim().toLowerCase();
        await page.goto(projectSubUrl(id, ""), { waitUntil: "domcontentloaded" });
        if (projectIdFromUrl(page.url()) !== id) throw new Error(`Could not open Flow project ${id}.`);
        // domcontentloaded fires before Flow's UI renders; wait for it so the next job does not mistake a
        // half-loaded page for a signed-out one.
        await flowLocators(page).promptBox.first().waitFor({ state: "visible", timeout: 20000 }).catch(() => undefined);
      } else {
        id = await navigateToProject(page, idOrName); // throws if no card matches; never creates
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
      await flowLocators(page).promptBox.first().waitFor({ state: "visible", timeout: 20000 }).catch(() => undefined);
      await page.waitForTimeout(1000);
      const complete = await scrollMediaToEnd(page);
      return { media: await scrapeProjectMedia(page), complete };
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
