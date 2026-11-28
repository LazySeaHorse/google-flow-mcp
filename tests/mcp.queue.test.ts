import { describe, expect, it } from "vitest";
import { RateLimitedError } from "../src/errors.js";
import { SerialQueue } from "../src/mcp/queue.js";

/** A promise you resolve by hand, to control exactly when a fake job "finishes". */
function gate<T = void>(): { promise: Promise<T>; open: (value: T) => void; fail: (error: unknown) => void } {
  let open!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    open = res;
    fail = rej;
  });
  return { promise, open, fail };
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("SerialQueue", () => {
  it("returns a short id immediately and never runs two things at once", async () => {
    const q = new SerialQueue();
    const log: string[] = [];
    const g1 = gate();
    const g2 = gate();

    const a = q.submit("image", "first", async () => {
      log.push("a:start");
      await g1.promise;
      log.push("a:end");
      return "A";
    });
    const b = q.submit("image", "second", async () => {
      log.push("b:start");
      await g2.promise;
      log.push("b:end");
      return "B";
    });

    expect([a.id, b.id]).toEqual(["j1", "j2"]);
    await tick();
    expect(log).toEqual(["a:start"]); // b is waiting
    expect(q.get("j1")?.state).toBe("running");
    expect(q.get("j2")?.state).toBe("queued");

    g1.open();
    await q.wait("j1", 1000);
    await tick();
    expect(log).toEqual(["a:start", "a:end", "b:start"]);

    g2.open();
    const done = await q.wait("j2", 1000);
    expect(done?.state).toBe("done");
    expect(done?.result).toBe("B");
  });

  it("wait() times out and reports the job still running", async () => {
    const q = new SerialQueue();
    const g = gate();
    q.submit("video", "slow", () => g.promise);
    const record = await q.wait("j1", 20);
    expect(record?.state).toBe("running");
    g.open();
    expect((await q.wait("j1", 1000))?.state).toBe("done");
  });

  it("wait() returns undefined for unknown ids and is case/space tolerant for known ones", async () => {
    const q = new SerialQueue();
    q.submit("image", "x", async () => 1);
    expect(await q.wait("nope", 10)).toBeUndefined();
    expect((await q.wait(" J1 ", 1000))?.state).toBe("done");
  });

  it("captures error code and message when a job fails, and keeps going", async () => {
    const q = new SerialQueue();
    q.submit("image", "bad", async () => {
      throw Object.assign(new Error("boom"), { code: "GENERATION_FAILED" });
    });
    q.submit("image", "good", async () => "ok");
    const bad = await q.wait("j1", 1000);
    expect(bad?.state).toBe("failed");
    expect(bad?.error).toEqual({ code: "GENERATION_FAILED", message: "boom" });
    expect((await q.wait("j2", 1000))?.state).toBe("done");
  });

  it("exclusive() runs in turn behind queued jobs and returns its value", async () => {
    const q = new SerialQueue();
    const order: string[] = [];
    const g = gate();
    q.submit("video", "long", async () => {
      await g.promise;
      order.push("job");
    });
    const listing = q.exclusive(async () => {
      order.push("list");
      return 42;
    });
    await tick();
    expect(order).toEqual([]); // list waits for the job
    g.open();
    expect(await listing).toBe(42);
    expect(order).toEqual(["job", "list"]);
  });

  it("exclusive() propagates errors without poisoning the queue", async () => {
    const q = new SerialQueue();
    await expect(q.exclusive(async () => Promise.reject(new Error("nope")))).rejects.toThrow("nope");
    expect(await q.exclusive(async () => "fine")).toBe("fine");
  });

  it("reports busy/pending so read-only tools can serve cached data instead of waiting", async () => {
    const q = new SerialQueue();
    expect(q.busy).toBe(false);
    const g = gate();
    q.submit("image", "x", () => g.promise);
    q.submit("image", "y", async () => undefined);
    await tick();
    expect(q.busy).toBe(true);
    expect(q.pending).toBe(2);
    g.open();
    await q.wait("j2", 1000);
    await tick();
    expect(q.busy).toBe(false);
  });

  it("cancels queued jobs but refuses to cancel a running one", async () => {
    const q = new SerialQueue();
    const g = gate();
    q.submit("image", "running", () => g.promise);
    q.submit("image", "waiting", async () => "never");
    await tick();
    expect(q.cancel("j1")).toBe(false);
    expect(q.cancel("j2")).toBe(true);
    expect(q.get("j2")?.state).toBe("failed");
    expect(q.get("j2")?.error?.code).toBe("CANCELLED");
    g.open();
    expect((await q.wait("j1", 1000))?.state).toBe("done");
  });

  describe("halting on hard-stop errors", () => {
    const hardStop = (e: unknown): boolean => e instanceof RateLimitedError;

    it("fails remaining queued jobs fast instead of hammering Flow, then resumes on request", async () => {
      const q = new SerialQueue({ isHardStop: hardStop });
      const ran: string[] = [];
      q.submit("image", "trips", async () => {
        ran.push("j1");
        throw new RateLimitedError("slow down");
      });
      q.submit("image", "skipped-1", async () => void ran.push("j2"));
      q.submit("image", "skipped-2", async () => void ran.push("j3"));

      await q.wait("j3", 1000);
      expect(ran).toEqual(["j1"]);
      expect(q.haltReason).toBe("RATE_LIMITED");
      expect(q.get("j2")?.error?.code).toBe("QUEUE_HALTED");
      expect(q.get("j3")?.error?.message).toContain("resume");

      q.resume();
      expect(q.haltReason).toBeUndefined();
      q.submit("image", "after", async () => void ran.push("j4"));
      await q.wait("j4", 1000);
      expect(ran).toEqual(["j1", "j4"]);
    });

    it("lets foreground reads through while halted (so the user can still inspect state)", async () => {
      const q = new SerialQueue({ isHardStop: hardStop });
      q.submit("image", "trips", async () => {
        throw new RateLimitedError("slow down");
      });
      await q.wait("j1", 1000);
      expect(await q.exclusive(async () => "list-ok")).toBe("list-ok");
    });

    it("does not halt on ordinary failures", async () => {
      const q = new SerialQueue({ isHardStop: hardStop });
      q.submit("image", "bad", async () => {
        throw new Error("meh");
      });
      q.submit("image", "good", async () => "ok");
      expect((await q.wait("j2", 1000))?.state).toBe("done");
      expect(q.haltReason).toBeUndefined();
    });
  });

  it("trims old finished jobs but never drops queued or running ones", async () => {
    const q = new SerialQueue({ maxHistory: 3 });
    for (let i = 0; i < 6; i++) q.submit("image", `n${i}`, async () => i);
    await q.wait("j6", 1000);
    q.submit("image", "latest", async () => "x");
    await q.wait("j7", 1000);
    expect(q.list().length).toBeLessThanOrEqual(4);
    expect(q.get("j7")?.state).toBe("done");
  });
});

describe("job pacing", () => {
  it("waits the configured gap between back-to-back jobs, but not before the first", async () => {
    const queue = new SerialQueue({ gapMs: 150 });
    const starts: number[] = [];
    const job = async (): Promise<void> => {
      starts.push(Date.now());
    };
    const first = queue.submit("image", "a", job);
    const second = queue.submit("image", "b", job);
    await queue.wait(first.id, 5000);
    await queue.wait(second.id, 5000);
    expect(starts).toHaveLength(2);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(140);
  });
});
