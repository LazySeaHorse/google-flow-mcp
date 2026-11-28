import { join } from "node:path";
import type { Page } from "playwright";
import { GenerationBlockedError, GenerationFailedError } from "../errors.js";
import { artifactBasename, writeArtifactMetadata } from "../output/artifacts.js";
import { downloadResult } from "./download.js";
import { lookupMedia, readMediaRefs, resultSrcs } from "./media.js";
import { flowLocators } from "./locators.js";
import type { EditAutomation, EditMediaInput, EditMediaResult, FlowArtifact, ProjectMedia } from "./types.js";
import { addFromProject, projectSubUrl, resolveExistingProject, uploadMedia } from "./ui.js";

// Reads every Flow-hosted image/video currently rendered on the page (ids come from the media URL).
// Exported so callers that control scrolling themselves (e.g. the MCP server) can reuse the exact scrape.
export async function scrapeProjectMedia(page: Page): Promise<ProjectMedia[]> {
  const results: ProjectMedia[] = [];
  const seen = new Set<string>();
  for (const ref of await readMediaRefs(page)) {
    if (!ref.id || seen.has(ref.id)) continue;
    seen.add(ref.id);
    // Current Flow titles each tile (aria-label on the grid tile); older builds used a meaningful img alt.
    const alt = ref.alt.trim();
    const name = ref.label ?? (alt && !/generated image|user profile|^tile displaying/i.test(alt) ? alt : undefined);
    results.push({ id: ref.id, type: ref.type, src: ref.src, name });
  }
  return results;
}

export class EditPage implements EditAutomation {
  constructor(private readonly page: Page) {}

  async listProjectMedia(project?: string): Promise<ProjectMedia[]> {
    const projectId = await resolveExistingProject(this.page, project);
    await this.page.goto(projectSubUrl(projectId, ""), { waitUntil: "domcontentloaded" });
    await this.page.waitForTimeout(1000);

    return scrapeProjectMedia(this.page);
  }

  async editMedia(input: EditMediaInput): Promise<EditMediaResult> {
    const projectId = await resolveExistingProject(this.page, input.project);
    await this.page.goto(projectSubUrl(projectId, ""), { waitUntil: "domcontentloaded" });
    await this.page.waitForTimeout(1000);

    const mediaSrc = await this.findMediaById(input.mediaId);
    if (!mediaSrc) {
      throw new GenerationFailedError(`Media with id "${input.mediaId}" not found in the project.`);
    }

    await this.openMediaForEdit(mediaSrc);

    for (const file of input.referenceImages) await uploadMedia(this.page, /upload|add/i, file);
    for (const ref of input.fromProject) await addFromProject(this.page, /add from project/i, ref);

    const editBox = this.page.locator('[role="textbox"][contenteditable="true"]').first();
    await editBox.waitFor({ state: "visible", timeout: 15000 });
    await editBox.click();
    await editBox.press("ControlOrMeta+a").catch(() => undefined);
    await editBox.press("Backspace").catch(() => undefined);
    await editBox.pressSequentially(input.prompt, { delay: 8 });

    const locators = flowLocators(this.page);
    const before = new Set(await this.resultSrcs());
    const submit = this.page.locator("button").filter({ hasText: /arrow_forward/ }).first();
    await submit.click();

    const newSrcs = await this.waitForResults(before, (input.timeout ?? 900) * 1000, locators);

    const context = this.page.context();
    const artifacts: FlowArtifact[] = [];
    for (let index = 0; index < newSrcs.length; index += 1) {
      const basename = artifactBasename(`edit-${input.mediaId.slice(0, 8)}`, index + 1);
      const { id: resultId, type } = await lookupMedia(this.page, newSrcs[index]);
      const { assetPath } = await downloadResult({
        page: this.page, context, src: newSrcs[index], type, quality: "original", outDir: input.outDir, basename
      });
      const metadataPath = join(input.outDir, `${basename}.json`);
      await writeArtifactMetadata(metadataPath, {
        jobId: `edit-${input.mediaId.slice(0, 8)}`, type, prompt: input.prompt,
        project: input.project, requestedOutputs: newSrcs.length, quality: "original",
        downloadedAt: new Date().toISOString(), source: "google-flow-browser",
        flowUrl: this.page.url(), status: "downloaded"
      });
      artifacts.push({ path: assetPath, metadataPath, mediaId: resultId, type });
    }

    if (artifacts.length === 0) {
      throw new GenerationFailedError("Edit produced no downloadable results.");
    }

    return { mediaId: input.mediaId, artifacts, flowUrl: this.page.url() };
  }

  private async findMediaById(mediaId: string): Promise<string | undefined> {
    const refs = await readMediaRefs(this.page);
    return (refs.find((r) => r.id === mediaId) ?? refs.find((r) => r.src.includes(mediaId)))?.src;
  }

  private async openMediaForEdit(src: string): Promise<void> {
    const found = await this.page.evaluate((s) => {
      const els = [...document.querySelectorAll("img,video")] as Array<HTMLImageElement | HTMLVideoElement>;
      const el = els.find((e) => ((e as HTMLVideoElement).currentSrc || e.src) === s);
      if (!el) return false;
      const clickable = (el.closest("a,button,[role=button]") as HTMLElement) || (el as HTMLElement);
      clickable.setAttribute("data-gflow-edit", "1");
      return true;
    }, src);
    if (!found) throw new GenerationFailedError("Could not locate the media element to edit.");
    await this.page.locator('[data-gflow-edit="1"]').first().click();
    await this.page.evaluate(() => document.querySelector('[data-gflow-edit="1"]')?.removeAttribute("data-gflow-edit"));
    // Wait for the edit/character detail view to load — it shows "What do you want to change?"
    await this.page.getByText(/What do you want to change/i).first()
      .waitFor({ state: "visible", timeout: 15000 }).catch(() => undefined);
    await this.page.waitForTimeout(500);
  }

  private resultSrcs(): Promise<string[]> {
    return resultSrcs(this.page);
  }

  private async waitForResults(
    before: Set<string>,
    timeoutMs: number,
    locators: ReturnType<typeof flowLocators>
  ): Promise<string[]> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await locators.blockedMarker.first().isVisible().catch(() => false)) {
        throw new GenerationBlockedError("Flow blocked this edit.");
      }
      if (await locators.failedMarker.first().isVisible().catch(() => false)) {
        throw new GenerationFailedError("Flow reported the edit failed.");
      }
      const added = (await this.resultSrcs()).filter((s) => !before.has(s));
      if (added.length > 0) return added;
      await this.page.waitForTimeout(1500);
    }
    const added = (await this.resultSrcs()).filter((s) => !before.has(s));
    if (added.length > 0) return added;
    throw new GenerationFailedError("Timed out waiting for edit results.");
  }
}
