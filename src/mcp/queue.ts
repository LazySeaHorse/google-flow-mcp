/**
 * Serial job queue for the single Flow browser tab.
 *
 * - Everything that touches the page runs strictly one at a time (one browser, one UI).
 * - Generations are *background jobs*: `submit` returns immediately with a short id (j1, j2, ...), and
 *   the caller polls `wait(id, ms)`. Video can take up to ~30 min, far beyond any MCP request timeout.
 * - Foreground operations (`exclusive`) queue behind running jobs and resolve with their result.
 * - After a "hard stop" error (login wall, rate limit, credit exhaustion, blocked UI...) the queue halts:
 *   remaining queued jobs fail fast instead of hammering Flow, until `resume()` is called.
 */

export type JobState = "queued" | "running" | "done" | "failed";

export interface JobError {
  code: string;
  message: string;
}

export interface JobRecord<T = unknown> {
  id: string;
  kind: string;
  /** Short human label for status lines (e.g. a truncated prompt). */
  label: string;
  state: JobState;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  result?: T;
  error?: JobError;
}

interface Item {
  record?: JobRecord<unknown>;
  run: () => Promise<unknown>;
  settle: (outcome: { ok: true; value: unknown } | { ok: false; error: unknown }) => void;
}

export interface QueueOptions {
  /** How many finished jobs to remember. */
  maxHistory?: number;
  /** Errors that halt the queue. */
  isHardStop?: (error: unknown) => boolean;
  now?: () => number;
  /** Minimum pause between the end of one job and the start of the next (0 = none). */
  gapMs?: number;
}

export class QueueHaltedError extends Error {
  readonly code = "QUEUE_HALTED";
  constructor(reason: string) {
    super(`Skipped: the queue is halted (${reason}). Fix the cause, then resume the queue and resubmit.`);
    this.name = "QueueHaltedError";
  }
}

function toJobError(error: unknown): JobError {
  const code = (error as { code?: unknown } | null)?.code;
  return {
    code: typeof code === "string" ? code : "ERROR",
    message: error instanceof Error ? error.message : String(error)
  };
}

export class SerialQueue {
  private readonly items: Item[] = [];
  private readonly records = new Map<string, JobRecord<unknown>>();
  private readonly finishWaiters = new Map<string, Array<() => void>>();
  private readonly maxHistory: number;
  private readonly isHardStop: (error: unknown) => boolean;
  private readonly now: () => number;
  private readonly gapMs: number;
  private lastJobEnd = 0;
  private running = false;
  private counter = 0;
  private halted?: string;

  constructor(options: QueueOptions = {}) {
    this.maxHistory = options.maxHistory ?? 50;
    this.isHardStop = options.isHardStop ?? (() => false);
    this.now = options.now ?? Date.now;
    this.gapMs = Math.max(0, options.gapMs ?? 0);
  }

  /** Queue a background job and return its record immediately. */
  submit<T>(kind: string, label: string, run: () => Promise<T>): JobRecord<T> {
    const record: JobRecord<T> = {
      id: `j${++this.counter}`,
      kind,
      label,
      state: "queued",
      createdAt: this.now()
    };
    this.records.set(record.id, record as JobRecord<unknown>);
    this.items.push({ record: record as JobRecord<unknown>, run, settle: () => undefined });
    this.trimHistory();
    void this.pump();
    return record;
  }

  /** Run `run` in turn (behind queued/running jobs) and resolve with its result. Not recorded as a job. */
  exclusive<T>(run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.items.push({
        run,
        settle: (outcome) => (outcome.ok ? resolve(outcome.value as T) : reject(outcome.error))
      });
      void this.pump();
    });
  }

  get(id: string): JobRecord | undefined {
    return this.records.get(id.trim().toLowerCase());
  }

  /** Resolve with the record once it finishes, or after `ms` milliseconds, whichever comes first. */
  async wait(id: string, ms: number): Promise<JobRecord | undefined> {
    const record = this.get(id);
    if (!record) return undefined;
    if (record.state === "done" || record.state === "failed" || ms <= 0) return record;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, ms);
      const waiters = this.finishWaiters.get(record.id) ?? [];
      waiters.push(done);
      this.finishWaiters.set(record.id, waiters);
      function done(): void {
        clearTimeout(timer);
        resolve();
      }
    });
    return record;
  }

  list(): JobRecord[] {
    return [...this.records.values()];
  }

  /** True while anything is running or waiting. */
  get busy(): boolean {
    return this.running || this.items.length > 0;
  }

  get pending(): number {
    return this.items.length + (this.running ? 1 : 0);
  }

  get haltReason(): string | undefined {
    return this.halted;
  }

  resume(): void {
    this.halted = undefined;
    void this.pump();
  }

  /** Cancel a job that has not started. Running jobs cannot be interrupted safely. */
  cancel(id: string): boolean {
    const record = this.get(id);
    if (!record || record.state !== "queued") return false;
    const index = this.items.findIndex((item) => item.record === record);
    if (index === -1) return false;
    this.items.splice(index, 1);
    this.finish(record, { code: "CANCELLED", message: "Cancelled before it started." });
    return true;
  }

  // ------------------------------------------------------------------ internals

  private async pump(): Promise<void> {
    if (this.running) return;
    const item = this.items.shift();
    if (!item) return;
    this.running = true;

    try {
      if (this.halted && item.record) {
        this.finish(item.record, toJobError(new QueueHaltedError(this.halted)));
        return;
      }

      // Pace back-to-back jobs: Flow flagged rapid-fire generations as "unusual activity" and failed them.
      if (item.record && this.gapMs > 0 && this.lastJobEnd > 0) {
        const wait = this.lastJobEnd + this.gapMs - Date.now();
        if (wait > 0) await new Promise<void>((resolve) => setTimeout(resolve, wait));
      }

      if (item.record) {
        item.record.state = "running";
        item.record.startedAt = this.now();
      }

      try {
        const value = await item.run();
        if (item.record) {
          item.record.result = value;
          item.record.state = "done";
          item.record.finishedAt = this.now();
          this.notify(item.record.id);
        }
        item.settle({ ok: true, value });
      } catch (error) {
        if (this.isHardStop(error)) this.halted = toJobError(error).code;
        if (item.record) this.finish(item.record, toJobError(error));
        item.settle({ ok: false, error });
      }
    } finally {
      if (item.record) this.lastJobEnd = Date.now();
      this.running = false;
      void this.pump();
    }
  }

  private finish(record: JobRecord<unknown>, error: JobError): void {
    record.state = "failed";
    record.error = error;
    record.finishedAt = this.now();
    this.notify(record.id);
  }

  private notify(id: string): void {
    const waiters = this.finishWaiters.get(id);
    if (!waiters) return;
    this.finishWaiters.delete(id);
    for (const wake of waiters) wake();
  }

  private trimHistory(): void {
    if (this.records.size <= this.maxHistory) return;
    for (const [id, record] of this.records) {
      if (this.records.size <= this.maxHistory) break;
      if (record.state === "done" || record.state === "failed") this.records.delete(id);
    }
  }
}
