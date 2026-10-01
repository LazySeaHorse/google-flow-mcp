import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * What the server knows about each media item, beyond Flow's own id: the file we downloaded and the
 * parameters we generated it with. Flow's DOM only gives us ids and thumbnails, so without this the
 * `list` tool could not show prompts, and the image viewer would not know where the file is.
 */

export interface MediaInfo {
  type: "image" | "video";
  /** Absolute path of the downloaded file, if we have one. */
  path?: string;
  prompt?: string;
  model?: string;
  ratio?: string;
  /** Seconds, for video. */
  duration?: number;
  /** A name Flow shows for the item, if any. */
  name?: string;
  createdAt: number;
}

interface CatalogFile {
  version: 1;
  projects: Record<string, Record<string, MediaInfo>>;
}

export class MediaCatalog {
  private data: CatalogFile;

  constructor(private readonly filePath?: string, private readonly now: () => number = Date.now) {
    this.data = this.load();
  }

  /** Create or update an entry; unspecified fields keep their previous values. */
  set(projectId: string, uuid: string, patch: Partial<MediaInfo> & Pick<MediaInfo, "type">): MediaInfo {
    const project = (this.data.projects[projectId] ??= {});
    const id = uuid.trim().toLowerCase();
    const previous = project[id];
    const merged: MediaInfo = { ...previous, ...stripUndefined(patch), createdAt: previous?.createdAt ?? this.now() };
    project[id] = merged;
    this.save();
    return merged;
  }

  get(projectId: string, uuid: string): MediaInfo | undefined {
    return this.data.projects[projectId]?.[uuid.trim().toLowerCase()];
  }

  /** Drop entries for media that no longer exist in Flow. */
  remove(projectId: string, uuids: Iterable<string>): void {
    const project = this.data.projects[projectId];
    if (!project) return;
    for (const uuid of uuids) delete project[uuid.trim().toLowerCase()];
    this.save();
  }

  private load(): CatalogFile {
    if (!this.filePath) return { version: 1, projects: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as CatalogFile;
      if (parsed?.version === 1 && typeof parsed.projects === "object" && parsed.projects !== null) return parsed;
    } catch {
      // Missing or corrupt: start fresh; the catalog is a cache of convenience data.
    }
    return { version: 1, projects: {} };
  }

  private save(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data)}\n`, "utf8");
    renameSync(tmp, this.filePath);
  }
}

function stripUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}
