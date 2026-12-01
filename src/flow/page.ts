import { patient } from "./patience.js";
import { basename, join } from "node:path";
import type { Page } from "playwright";
import {
  CreditLimitError,
  GenerationBlockedError,
  GenerationFailedError,
  LoginRequiredError,
  ManualActionRequiredError,
  RateLimitedError
} from "../errors.js";
import { artifactBasename, writeArtifactMetadata } from "../output/artifacts.js";
import { clickTileMenuItem, downloadFromTile, downloadResult, openTileMenu, tileForMedia, type DownloadQuality } from "./download.js";
import { type MediaSnapshot, scrollGridToTop, findMediaSrc, mediaIdForSrc, mediaKey, newResultSrcs, readMediaRefs, snapshotKeys } from "./media.js";
import type { GFlowJob } from "../jobs/schema.js";
import type { DownloadedFile, FlowAutomation, FlowAutomationRunInput, FlowJobResult, UploadedFile } from "./types.js";
import { flowLocators } from "./locators.js";
import { GFlowError, UiContractError } from "../errors.js";
import { assetToken, enterText, dismissOpenLayers, pickAssetByName, pickAssetBySrc, setVideoLength, uploadViaPicker, pickOption, pickModel, confirmPicker, navigateToProject, readPopoverSettings } from "./ui.js";

// Flow's canonical home. It used to live at labs.google/fx/tools/flow, which still redirects here.
export const FLOW_URL = "https://flow.google.com";

/** True for a tab that is on Flow, under either the current or the legacy host. */
export function isFlowUrl(url: string): boolean {
  return /^https:\/\/(flow\.google\.com|labs\.google\/fx\/tools\/flow)(?=[/?#]|$)/.test(url);
}

// Flow's aspect-ratio buttons render a Material icon ligature prefix; this maps the visible
// ratio label to that ligature so we can target the right popover button.
const RATIO_ICON: Record<string, string> = {
  "16:9": "crop_16_9",
  "9:16": "crop_9_16",
  "4:3": "crop_landscape",
  "1:1": "crop_square",
  "3:4": "crop_portrait"
};


export class FlowPage implements FlowAutomation {
  constructor(private readonly page: Page, private readonly flowUrl = FLOW_URL) {}

  async open(): Promise<void> {
    await this.page.goto(this.flowUrl, { waitUntil: "domcontentloaded" });
    // Flow is a single-page app. Wait for either the signed-in dashboard or, when already
    // inside a project, the prompt box. A login/consent wall shows neither, so the wait
    // times out and assertReady() reports the real problem.
    const locators = flowLocators(this.page);
    await locators.promptBox
      .first()
      .or(locators.dashboardMarker.first())
      .waitFor({ state: "visible", timeout: patient(20000) })
      .catch(() => undefined);
  }

  async assertReady(): Promise<void> {
    const locators = flowLocators(this.page);

    // Flow is a single-page app: right after a navigation neither marker exists yet. Give it a moment
    // before concluding the session is signed out (a real login wall shows neither, so this just
    // delays that verdict).
    await locators.promptBox
      .first()
      .or(locators.dashboardMarker.first())
      .waitFor({ state: "visible", timeout: patient(8000) })
      .catch(() => undefined);

    // A signed-in session shows the Flow dashboard (project list) or, inside a project, the
    // prompt box. Either one means we are authenticated and ready.
    const dashboardReady = await locators.dashboardMarker.first().isVisible().catch(() => false);
    const promptReady = (await locators.promptBox.count()) > 0;
    if (dashboardReady || promptReady) return;

    if (await locators.manualActionMarker.first().isVisible().catch(() => false)) {
      throw new ManualActionRequiredError("Flow requires login, consent, or verification.");
    }
    // On a project URL with no editor yet, the page is almost certainly still loading (slow connection), not signed
    // out; a signed-out Flow does not stay on a project URL. Do not send the user to log in again for that.
    if (/\/project\/[0-9a-f-]+/i.test(this.page.url())) {
      throw new GenerationFailedError("Flow's project page did not finish loading in time (slow connection?). Try again.");
    }
    throw new LoginRequiredError();
  }

  async runJob(input: FlowAutomationRunInput): Promise<FlowJobResult> {
    const locators = flowLocators(this.page);
    if (input.job.project) {
      await navigateToProject(this.page, input.job.project);
      await locators.promptBox.first().waitFor({ state: "visible", timeout: patient(20000) }).catch(() => undefined);
    } else {
      await this.ensureProject();
    }
    await this.assertReady();
    // Unnamed UI errors ("locator.click: Timeout 20000ms") say nothing about where they happened; name the step.
    const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (error) {
        if (error instanceof Error && !(error instanceof GFlowError) && !error.message.startsWith("[")) error.message = `[${name}] ${error.message}`;
        throw error;
      }
    };
    await step("clear prompt bar", () => this.clearPromptBar());
    await step("apply settings", () => this.applySettings(input.job));

    if (input.job.type === "video") {
      const { startFrame, endFrame } = input.job;
      if (startFrame) await step("start frame", () => this.uploadFrame("Start", startFrame));
      if (endFrame) await step("end frame", () => this.uploadFrame("End", endFrame));
    }

    if ((await locators.promptBox.count()) === 0) {
      throw new GenerationFailedError("Could not find the Flow prompt box. Open or create a project first.");
    }

    for (const name of input.job.character ?? []) {
      await step(`attach character ${name}`, () => this.referenceCharacter(name));
    }
    if (input.job.ingredients.length > 0) await step("attach reference images", () => this.addIngredients(input.job.ingredients));

    const before = await snapshotKeys(this.page, input.job.type, { allowData: true });
    await step("type prompt", () => this.fillPrompt(input.job.prompt));
    await step("submit", () => this.submit());

    const generationTimeoutSeconds = input.job.timeout ?? (input.job.type === "video" ? 1800 : 900);
    const newSrcs = await this.waitForResults(before, input.job.outputs, generationTimeoutSeconds * 1000, input.job.type);

    const context = this.page.context();
    const quality: DownloadQuality = input.job.upscale ?? "original";
    const artifacts = [];
    const notes: string[] = [];
    for (let index = 0; index < Math.min(input.job.outputs, newSrcs.length); index += 1) {
      const basename = artifactBasename(input.job.id, index + 1);
      const mediaId = await mediaIdForSrc(this.page, newSrcs[index]);
      const { assetPath, quality: savedQuality, preview, mediaId: viewerId } = await downloadResult({
        page: this.page,
        context,
        src: newSrcs[index],
        type: input.job.type,
        quality,
        outDir: input.outDir,
        basename,
        mediaId
      });
      if (preview && !notes.some((n) => n.startsWith("preview only"))) {
        notes.push("preview only: Flow's download menu failed, so a small (512px) copy was saved. Call download(media=[alias]) to fetch the full image");
      }
      if (savedQuality !== quality && !notes.some((n) => n.startsWith(quality))) {
        notes.push(`${quality} is not available on this plan; saved ${savedQuality === "original" ? "1k" : savedQuality} instead`);
      }
      const metadataPath = join(input.outDir, `${basename}.json`);
      await writeArtifactMetadata(metadataPath, {
        jobId: input.job.id,
        type: input.job.type,
        prompt: input.job.prompt,
        project: input.job.project,
        model: input.job.model,
        ratio: input.job.ratio,
        duration: input.job.type === "video" ? input.job.duration : undefined,
        requestedOutputs: input.job.outputs,
        quality: savedQuality,
        characters: input.job.character?.length ? input.job.character : undefined,
        downloadedAt: new Date().toISOString(),
        source: "google-flow-browser",
        flowUrl: this.page.url(),
        status: "downloaded"
      });
      artifacts.push({ path: assetPath, metadataPath, mediaId: mediaId ?? viewerId, type: input.job.type });
    }

    if (artifacts.length === 0) {
      throw new GenerationFailedError("No downloadable results appeared.");
    }

    return {
      jobId: input.job.id,
      artifacts,
      flowUrl: this.page.url(),
      notes: notes.length > 0 ? notes : undefined
    };
  }

  // Result media currently on the page (authenticated media URLs, or data: in fixtures).
  // Video results render as <video> elements; image results as full (non-thumbnail) <img>.
  // Video posters/thumbnails carry mediaUrlType=...THUMBNAIL and must be excluded.
  // Enter a project so the prompt box exists. If the editor is already showing (real Flow
  // project or the test fixture), do nothing; otherwise open a fresh project from the dashboard.
  private async ensureProject(): Promise<void> {
    const locators = flowLocators(this.page);
    if ((await locators.promptBox.count()) > 0) return;
    const newProject = locators.newProjectButton.first();
    if (await newProject.count()) {
      await newProject.click().catch(() => undefined);
      await locators.promptBox.first().waitFor({ state: "visible", timeout: patient(20000) }).catch(() => undefined);
    }
  }

  // Best-effort: open the settings popover and set mode/model/ratio/duration/outputs. The
  // controls live in a portal and are driven by React, so each option must be picked with a
  // real (trusted) Playwright click — a DOM .click() in page.evaluate is ignored and leaves
  // the mode on Image. When the popover is absent (e.g. the fixture) we leave current settings.
  private async applySettings(job: GFlowJob): Promise<void> {
    const settings = flowLocators(this.page).settingsButton.first();
    if (!(await settings.count())) return;

    // A layer left open by a previous (failed) command would make this click TOGGLE the
    // popover closed and every pick below silently miss — start from a clean slate.
    await dismissOpenLayers(this.page);
    await settings.click({ force: true }).catch(() => undefined);
    await this.page.waitForTimeout(patient(700));

    // Mode first — switching it changes which ratios/durations/models are offered.
    await pickOption(this.page, job.type === "video" ? /Video$/ : /Image$/);
    await this.page.waitForTimeout(patient(400));

    // Video input mode: Frames (first/last frame images) vs Ingredients (text-to-video).
    if (job.type === "video") {
      const wantsFrames = Boolean(job.startFrame || job.endFrame);
      await pickOption(this.page, wantsFrames ? /Frames$/ : /Ingredients$/);
      await this.page.waitForTimeout(patient(300));
    }

    if (job.ratio && RATIO_ICON[job.ratio]) await pickOption(this.page, new RegExp(`^${RATIO_ICON[job.ratio]}`));
    // The model decides which rows exist below it (thinking level, resolution, length slider), so choose it first.
    if (job.model) {
      // pickModel's retry dismisses every layer, including this popover — hand it a way back in.
      await pickModel(this.page, job.model, async () => {
        await settings.click({ force: true }).catch(() => undefined);
        await this.page.waitForTimeout(patient(700));
      });
    }
    await this.applyModelRows(job);
    const outputsPattern = new RegExp(`^(x${job.outputs}|${job.outputs}x)$`);
    await pickOption(this.page, outputsPattern);

    await this.verifySettings(job, outputsPattern);

    // The model dropdown and the settings popover are separate layers; a single Escape can
    // leave one of them open over the prompt box, so close them all.
    await dismissOpenLayers(this.page);
  }

  // Rows whose presence depends on the chosen model/plan: thinking level (image), resolution and length (video).
  private async applyModelRows(job: GFlowJob): Promise<void> {
    if (job.type === "image") {
      if (job.thinking) await pickOption(this.page, new RegExp(`^${job.thinking}$`, "i"));
      return;
    }
    if (job.resolution) await pickOption(this.page, new RegExp(`^${job.resolution}\\b`));
    if (job.duration && !(await setVideoLength(this.page, job.duration))) {
      // No slider: older/free UI where the length is a row of buttons (or fixed; verifySettings reports that).
      await pickOption(this.page, new RegExp(`^${job.duration}s$`));
    }
  }

  // The picks above never throw (a missed label just returns false), so read the popover back
  // and retry/fail instead of generating with stale settings. Model is verified in pickModel.
  private async verifySettings(job: GFlowJob, outputsPattern: RegExp): Promise<void> {
    const wantMode = job.type;
    const check = async (): Promise<string[]> => {
      const got = await readPopoverSettings(this.page);
      const bad: string[] = [];
      if (got.mode && got.mode !== wantMode) bad.push(`mode ${wantMode} (Flow has ${got.mode})`);
      if (job.ratio && got.ratio && got.ratio !== job.ratio) bad.push(`ratio ${job.ratio} (Flow has ${got.ratio})`);
      if (got.outputs !== undefined && got.outputs !== job.outputs) bad.push(`outputs x${job.outputs} (Flow has x${got.outputs})`);
      if (job.type === "video" && job.duration && got.duration !== undefined && got.duration !== job.duration) {
        bad.push(`duration ${job.duration}s (Flow has ${got.duration}s)`);
      }
      if (job.type === "image" && job.thinking && got.thinking !== job.thinking) {
        bad.push(got.thinking ? `thinking ${job.thinking} (Flow has ${got.thinking})` : `thinking ${job.thinking} (this model or plan has no thinking levels)`);
      }
      if (job.type === "video" && job.resolution && got.resolution !== undefined && got.resolution !== job.resolution) {
        bad.push(`resolution ${job.resolution} (Flow has ${got.resolution})`);
      }
      return bad;
    };
    let bad = await check();
    if (bad.length > 0) {
      await pickOption(this.page, wantMode === "video" ? /Video$/ : /Image$/);
      if (job.ratio && RATIO_ICON[job.ratio]) await pickOption(this.page, new RegExp(`^${RATIO_ICON[job.ratio]}`));
      await pickOption(this.page, outputsPattern);
      await this.applyModelRows(job);
      bad = await check();
    }
    if (bad.length > 0) {
      await dismissOpenLayers(this.page);
      // Not a UiContractError: that halts the whole queue. A setting this one job cannot have (a 6 s clip on a model
      // that only makes 8 s ones) must fail this job only, and the jobs behind it may well be fine.
      throw new GenerationFailedError(`Could not apply Flow setting(s): ${bad.join(", ")}.`);
    }
  }

  // Frames mode: fill the Start/End frame slot. Clicking the slot opens the Add Media dialog;
  // "Upload media" triggers a file chooser; the upload is auto-selected, and the dialog's
  // confirm button ("Add to Prompt") assigns it to the slot and closes the dialog. A slot
  // already filled has no "Start"/"End" label, so we skip it rather than overwrite.
  private async uploadFrame(slot: "Start" | "End", filePath: string): Promise<void> {
    const slotEl = this.page.getByText(slot, { exact: true }).first();
    if ((await slotEl.count()) === 0) return;
    await slotEl.click().catch(() => undefined);

    const dialog = this.page.locator("[role=dialog],[aria-modal=true]").first();
    await dialog.waitFor({ state: "visible", timeout: patient(10000) }).catch(() => undefined);

    const uploadButton = dialog.locator("button").filter({ hasText: /upload media/i }).first();
    const [chooser] = await Promise.all([
      this.page.waitForEvent("filechooser", { timeout: patient(15000) }),
      uploadButton.click()
    ]);
    await chooser.setFiles(filePath);

    // The freshly uploaded image is auto-selected; wait for that, falling back to selecting
    // the first tile if needed, then confirm.
    const selected = dialog.locator('[role=option][aria-selected="true"]').first();
    await selected.waitFor({ state: "visible", timeout: patient(30000) }).catch(async () => {
      await dialog.locator("[role=option]").first().click().catch(() => undefined);
    });

    await confirmPicker(this.page, dialog);
  }

  async downloadMedia(items: Array<{ mediaId: string; basename: string }>, quality: DownloadQuality, outDir: string): Promise<DownloadedFile[]> {
    const out: DownloadedFile[] = [];
    for (const { mediaId, basename } of items) {
      const src = await findMediaSrc(this.page, mediaId, 15000);
      if (!src) throw new GenerationFailedError(`Media ${mediaId.slice(0, 8)} is not visible in the project grid (deleted, or an original hidden behind its edited version).`);
      const saved = await downloadFromTile(this.page, tileForMedia(this.page, mediaId), quality, outDir, basename);
      out.push({ mediaId, path: saved.assetPath, quality: saved.quality });
    }
    return out;
  }

  async uploadFiles(files: string[]): Promise<UploadedFile[]> {
    const out: UploadedFile[] = [];
    for (const file of files) {
      const name = basename(file);
      const before = await snapshotKeys(this.page);
      await dismissOpenLayers(this.page);
      await this.openIngredientPicker();
      await uploadViaPicker(this.page, file);
      await dismissOpenLayers(this.page);

      // The new asset becomes a grid tile titled with the file name. Look for one we have not seen; if the grid
      // does not pick it up on its own, reload once (it is already saved server-side by now).
      const find = async (): Promise<string | undefined> =>
        (await readMediaRefs(this.page)).find((r) => r.label === name && r.id !== undefined && !before.has(mediaKey(r)))?.id;
      let id: string | undefined;
      for (let i = 0; i < 10 && !id; i += 1) {
        id = await find();
        if (!id) await this.page.waitForTimeout(patient(600));
      }
      if (!id) {
        await this.page.reload({ waitUntil: "domcontentloaded" });
        await flowLocators(this.page).promptBox.first().waitFor({ state: "visible", timeout: patient(20000) }).catch(() => undefined);
        for (let i = 0; i < 10 && !id; i += 1) {
          id = await find();
          if (!id) await this.page.waitForTimeout(patient(600));
        }
      }
      if (!id) throw new GFlowError("UPLOAD_FAILED", `"${name}" uploaded, but its tile did not show up in the project grid.`);
      out.push({ file, mediaId: id });
    }
    return out;
  }

  // Flow keeps references on the prompt bar after a job is submitted, and an attached character or image is then
  // hidden from the picker, so re-attaching it fails ("not found ... It has: nothing"). Start from an empty bar.
  private async clearPromptBar(): Promise<void> {
    const clear = this.page.locator('button[aria-label="Clear prompt"]').first();
    if (await clear.isVisible().catch(() => false)) {
      await clear.click().catch(() => undefined);
      await this.page.waitForTimeout(patient(500));
    }
  }

  // Attach existing project media (by media id) as reference ingredients: the tile's right-click "Add to prompt",
  // else dragging the tile onto the prompt bar, else the picker behind the prompt bar's "+". Either way, confirm that a chip with
  // the same image landed in the prompt bar, so a job never silently generates without its references.
  private async addIngredients(mediaIds: string[]): Promise<void> {
    const waitForChip = (token: string, timeout: number): Promise<boolean> =>
      this.page
        .waitForFunction(
          (t) => [...document.querySelectorAll('img[alt="Ingredient image"]')].some((i) => ((i as HTMLImageElement).src ?? "").split("=")[0] === t),
          token,
          { timeout }
        )
        .then(() => true)
        .catch(() => false);

    for (const id of mediaIds) {
      const src = await findMediaSrc(this.page, id, 15000);
      if (!src) throw new GenerationFailedError(`Reference media ${id.slice(0, 8)} is not visible in the project grid (deleted, or an original hidden behind its edited version; use the newer alias).`);
      const token = assetToken(src);
      await dismissOpenLayers(this.page);

      // 1) the tile's right-click menu: "Add to prompt" (one deterministic click).
      const image = this.page.locator(`img[data-media-id="${id}"]`).first();
      const tile = tileForMedia(this.page, id);
      try {
        await openTileMenu(this.page, tile);
        if (await clickTileMenuItem(this.page, /add to prompt/i)) {
          await dismissOpenLayers(this.page);
          if (await waitForChip(token, 4000)) continue;
        }
      } catch {
        // fall through to dragging
      }
      await dismissOpenLayers(this.page);

      // 2) drag the tile onto the prompt bar, like a person would.
      const source = (await tile.count()) > 0 ? tile : image;
      await source.dragTo(flowLocators(this.page).promptBox.first(), { timeout: patient(8000) }).catch(() => undefined);
      if (await waitForChip(token, 4000)) continue;

      // 3) the ingredient picker behind the prompt bar's "+".
      await dismissOpenLayers(this.page);
      await this.openIngredientPicker();
      await pickAssetBySrc(this.page, src);
      if (!(await waitForChip(token, 8000))) throw new UiContractError("Could not attach the reference image to the prompt bar.");
    }
  }

  private async openIngredientPicker(): Promise<void> {
    const add = this.page
      .locator('button[aria-label="Add ingredients to the prompt box"]')
      .or(this.page.locator('button[aria-haspopup="dialog"]').filter({ hasText: /add_2/i }))
      .first();
    if ((await add.count()) === 0) throw new UiContractError("Could not find Flow's 'Add ingredients' button.");
    await add.click();
  }

  // Reference a saved character in the current generation: open the ingredient picker from the prompt bar,
  // switch to its Characters tab, pick the character by name and confirm. Throws if it is not there.
  private async referenceCharacter(name: string): Promise<void> {
    await dismissOpenLayers(this.page);
    await this.openIngredientPicker();
    await pickAssetByName(this.page, name, /Characters/i);
  }

  private async fillPrompt(prompt: string): Promise<void> {
    const box = flowLocators(this.page).promptBox.first();
    // A leftover popover layer over the prompt box swallows the click; clear layers first,
    // and if a click is still intercepted, clear again and fall back to focusing directly.
    await dismissOpenLayers(this.page);
    // Short timeout: layers were just dismissed, so a still-intercepted click should reach
    // the recovery path quickly instead of burning the full 20s session default.
    await box.click({ timeout: 2000 }).catch(async () => {
      await dismissOpenLayers(this.page);
      await box.click({ timeout: patient(5000) }).catch(() => box.evaluate((el) => (el as HTMLElement).focus()));
    });
    // Clear any existing text (sequential/batch jobs reuse the same prompt box) with real
    // key events, then type so the contenteditable's framework registers the input.
    await box.press("ControlOrMeta+a").catch(() => undefined);
    await box.press("Backspace").catch(() => undefined);
    await enterText(this.page, box, prompt);
  }

  private async submit(): Promise<void> {
    const submit = flowLocators(this.page).submitButton.first();
    await submit.waitFor({ state: "visible", timeout: patient(15000) });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const enabled = await submit.evaluate((b) => !((b as HTMLButtonElement).disabled || b.getAttribute("aria-disabled") === "true")).catch(() => false);
      if (enabled) break;
      await this.page.waitForTimeout(patient(300));
    }
    await submit.click({ timeout: 2000 }).catch(async () => {
      await dismissOpenLayers(this.page);
      await submit.click();
    });
  }

  private async waitForResults(before: MediaSnapshot, expected: number, timeoutMs: number, type: "image" | "video"): Promise<string[]> {
    const locators = flowLocators(this.page);
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      if (await locators.rateLimitMarker.first().isVisible().catch(() => false)) {
        throw new RateLimitedError("Flow displayed a rate limit or unusual activity message.");
      }
      if (await locators.creditMarker.first().isVisible().catch(() => false)) {
        throw new CreditLimitError("Flow displayed a credit or quota message.");
      }
      if (await locators.blockedMarker.first().isVisible().catch(() => false)) {
        throw new GenerationBlockedError("Flow displayed a policy block message.");
      }
      if (await locators.failedMarker.first().isVisible().catch(() => false)) {
        throw new GenerationFailedError("Flow displayed a generation failed message.");
      }

      // A partial snapshot is only valid with the grid at its newest end.
      if (!before.complete) await scrollGridToTop(this.page).catch(() => undefined);
      const added = await newResultSrcs(this.page, before, type, { allowData: true });
      if (added.length >= expected) return added.slice(0, expected);
      await this.page.waitForTimeout(patient(1500));
    }

    const added = await newResultSrcs(this.page, before, type, { allowData: true });
    if (added.length > 0) return added;
    throw new GenerationFailedError(`Timed out waiting for ${expected} result(s).`);
  }
}
