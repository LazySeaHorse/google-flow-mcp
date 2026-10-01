import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { GFlowError } from "../errors.js";
import { ALIAS_WORDS } from "./wordlist.js";

/**
 * Per-project alias registry.
 *
 * Flow media ids are UUIDs (~20+ tokens each, and Claude repeats them in every follow-up call).
 * Each project gets its own table mapping a UUID to a short, deliberately bland word (1-2 tokens).
 *
 * Allocation rules:
 *  - Tier 1: single words from ALIAS_WORDS, handed out round-robin from a persisted cursor. A word is
 *    only reused after the cursor wraps back to it, so a stale alias sitting in an old conversation
 *    is unlikely to silently point at different media.
 *  - Tier 2 (overflow, only when every tier-1 word is live in this project): "word-word" compounds.
 *  - Evicted media (gone from Flow) keep a tombstone so tools can say "no longer exists" rather than
 *    "unknown", until their word is recycled.
 */

export class AliasUnknownError extends GFlowError {
  constructor(alias: string, projectId: string) {
    super("ALIAS_UNKNOWN", `"${alias}" is not a known media alias in this project (${shortProject(projectId)}).`);
  }
}

export class AliasDeadError extends GFlowError {
  constructor(alias: string) {
    super("ALIAS_DEAD", `"${alias}" no longer exists in Flow (it was deleted or evicted).`);
  }
}

export class AliasExhaustedError extends GFlowError {
  constructor(projectId: string) {
    super("ALIAS_EXHAUSTED", `Could not allocate a free alias in project ${shortProject(projectId)}.`);
  }
}

function shortProject(projectId: string): string {
  return projectId.length > 8 ? `${projectId.slice(0, 8)}…` : projectId;
}

type EntryState = "live" | "dead";

interface Entry {
  alias: string;
  state: EntryState;
  /** Epoch ms of the last time this media was seen in a scan. */
  seenAt: number;
}

interface ProjectTable {
  /** Next tier-1 index to try. */
  cursor1: number;
  /** Next tier-2 index to try. */
  cursor2: number;
  entries: Record<string, Entry>; // uuid -> entry
}

interface RegistryFile {
  version: 1;
  projects: Record<string, ProjectTable>;
}

export interface ReconcileResult {
  /** Newly aliased media, in the order they were assigned. */
  added: Array<{ uuid: string; alias: string }>;
  /** Aliases that were live and are now gone from Flow (only populated on a complete scan). */
  died: string[];
  /** The media ids behind `died`, so callers can prune their own per-media data. */
  diedIds: string[];
}

export interface RegistryOptions {
  /** JSON file to persist to. Omit for a purely in-memory registry (tests). */
  filePath?: string;
  /** Override the word list (tests). */
  words?: readonly string[];
  /** Clock override (tests). */
  now?: () => number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

/** Lower-case, trim, and strip a leading "@" so `@Wren`, `wren`, ` WREN ` all match. */
export function normalizeRef(ref: string): string {
  return ref.trim().replace(/^@/, "").toLowerCase();
}

export class AliasRegistry {
  private readonly words: readonly string[];
  private readonly filePath?: string;
  private readonly now: () => number;
  private data: RegistryFile;
  /** projectId -> alias -> uuid. Rebuilt from `data`; never persisted. */
  private index = new Map<string, Map<string, string>>();

  constructor(options: RegistryOptions = {}) {
    this.words = options.words ?? ALIAS_WORDS;
    this.filePath = options.filePath;
    this.now = options.now ?? Date.now;
    if (this.words.length < 2) throw new Error("AliasRegistry needs at least 2 words");
    this.data = this.load();
    for (const projectId of Object.keys(this.data.projects)) this.reindex(projectId);
  }

  // ---------------------------------------------------------------- public API

  /** Alias for a media id, allocating one if this is the first time the project has seen it. */
  aliasFor(projectId: string, uuid: string): string {
    const id = uuid.trim().toLowerCase();
    const table = this.table(projectId);
    const existing = table.entries[id];
    if (existing) {
      if (existing.state === "dead") existing.state = "live";
      existing.seenAt = this.now();
      this.save();
      return existing.alias;
    }
    const alias = this.allocate(projectId, table);
    table.entries[id] = { alias, state: "live", seenAt: this.now() };
    this.indexOf(projectId).set(alias, id);
    this.save();
    return alias;
  }

  /**
   * Turn an alias (or a raw UUID) into a media id.
   * Throws AliasDeadError for evicted media and AliasUnknownError for anything else.
   */
  resolve(projectId: string, ref: string): string {
    const norm = normalizeRef(ref);
    if (isUuid(norm)) return norm;
    const uuid = this.indexOf(projectId).get(norm);
    if (!uuid) throw new AliasUnknownError(norm, projectId);
    const entry = this.table(projectId).entries[uuid];
    if (entry.state === "dead") throw new AliasDeadError(norm);
    return uuid;
  }

  /** Alias for an already-known media id, or undefined. Does not allocate. */
  peekAlias(projectId: string, uuid: string): string | undefined {
    return this.data.projects[projectId]?.entries[uuid.trim().toLowerCase()]?.alias;
  }

  /**
   * Sync the table with what a scan of the project just found.
   * New ids get aliases (in the order given). If `complete` is true, live ids that were NOT in the scan
   * are marked dead; pass false for partial scans (e.g. a paginated or truncated listing).
   */
  reconcile(projectId: string, scanned: Iterable<string>, opts: { complete: boolean }): ReconcileResult {
    const table = this.table(projectId);
    const seen = new Set<string>();
    const added: ReconcileResult["added"] = [];
    const t = this.now();

    for (const raw of scanned) {
      const uuid = raw.trim().toLowerCase();
      if (seen.has(uuid)) continue;
      seen.add(uuid);
      const existing = table.entries[uuid];
      if (existing) {
        existing.state = "live";
        existing.seenAt = t;
      } else {
        const alias = this.allocate(projectId, table);
        table.entries[uuid] = { alias, state: "live", seenAt: t };
        this.indexOf(projectId).set(alias, uuid);
        added.push({ uuid, alias });
      }
    }

    const died: string[] = [];
    const diedIds: string[] = [];
    if (opts.complete) {
      for (const [uuid, entry] of Object.entries(table.entries)) {
        if (entry.state === "live" && !seen.has(uuid)) {
          entry.state = "dead";
          died.push(entry.alias);
          diedIds.push(uuid);
        }
      }
    }
    this.save();
    return { added, died, diedIds };
  }

  /** Aliases currently live in the project; the prompt guard checks prompts against this set. */
  liveAliases(projectId: string): Set<string> {
    const out = new Set<string>();
    const table = this.data.projects[projectId];
    if (!table) return out;
    for (const entry of Object.values(table.entries)) {
      if (entry.state === "live") out.add(entry.alias);
    }
    return out;
  }

  /** Live entries for a project (alias + media id + last-seen time), unordered. */
  liveEntries(projectId: string): Array<{ alias: string; uuid: string; seenAt: number }> {
    const table = this.data.projects[projectId];
    if (!table) return [];
    return Object.entries(table.entries)
      .filter(([, entry]) => entry.state === "live")
      .map(([uuid, entry]) => ({ alias: entry.alias, uuid, seenAt: entry.seenAt }));
  }

  /** Drop a project's table entirely (e.g. the project was deleted). */
  forgetProject(projectId: string): void {
    delete this.data.projects[projectId];
    this.index.delete(projectId);
    this.save();
  }

  // ---------------------------------------------------------------- allocation

  private get n(): number {
    return this.words.length;
  }

  private tier2Alias(k: number): string {
    const n = this.n;
    const a = k % n;
    const step = (Math.floor(k / n) % (n - 1)) + 1; // 1..n-1  => b != a
    const b = (a + step) % n;
    return `${this.words[a]}-${this.words[b]}`;
  }

  private allocate(projectId: string, table: ProjectTable): string {
    const idx = this.indexOf(projectId);

    const free = (alias: string): boolean => {
      const holder = idx.get(alias);
      if (holder === undefined) return true;
      return table.entries[holder].state === "dead"; // tombstone: recyclable
    };
    const claim = (alias: string): string => {
      const holder = idx.get(alias);
      if (holder !== undefined) {
        // Recycle a tombstone: the old alias now means something new.
        delete table.entries[holder];
        idx.delete(alias);
      }
      return alias;
    };

    // Tier 1: scan one full lap from the cursor for a word that is not live.
    for (let i = 0; i < this.n; i++) {
      const pos = (table.cursor1 + i) % this.n;
      const word = this.words[pos];
      if (free(word)) {
        table.cursor1 = (pos + 1) % this.n;
        return claim(word);
      }
    }

    // Tier 2: every single word is live -> compounds.
    const total = this.n * (this.n - 1);
    for (let i = 0; i < total; i++) {
      const pos = (table.cursor2 + i) % total;
      const alias = this.tier2Alias(pos);
      if (free(alias)) {
        table.cursor2 = (pos + 1) % total;
        return claim(alias);
      }
    }
    throw new AliasExhaustedError(projectId);
  }

  // ---------------------------------------------------------------- state / persistence

  private table(projectId: string): ProjectTable {
    let table = this.data.projects[projectId];
    if (!table) {
      table = { cursor1: 0, cursor2: 0, entries: {} };
      this.data.projects[projectId] = table;
      this.index.set(projectId, new Map());
    }
    return table;
  }

  private indexOf(projectId: string): Map<string, string> {
    this.table(projectId);
    return this.index.get(projectId)!;
  }

  private reindex(projectId: string): void {
    const map = new Map<string, string>();
    for (const [uuid, entry] of Object.entries(this.data.projects[projectId].entries)) {
      map.set(entry.alias, uuid);
    }
    this.index.set(projectId, map);
  }

  private load(): RegistryFile {
    if (!this.filePath) return { version: 1, projects: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as RegistryFile;
      if (parsed?.version === 1 && typeof parsed.projects === "object" && parsed.projects !== null) return parsed;
    } catch {
      // Missing or corrupt file: start fresh. Aliases are a convenience layer over Flow's real ids.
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
