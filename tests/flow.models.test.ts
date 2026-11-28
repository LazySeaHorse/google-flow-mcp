import { describe, expect, it } from "vitest";
import { resolveModel } from "../src/flow/models.js";

const IMAGE = ["🍌 Nano Banana Pro", "🍌 Nano Banana 2 Lite", "🍌 Nano Banana 2.1"];

describe("resolveModel", () => {
  it("prefers an exact match over longer names that merely contain it", () => {
    expect(resolveModel([...IMAGE, "🍌 Nano Banana 2"], "Nano Banana 2").match).toBe("🍌 Nano Banana 2");
  });

  it("accepts a unique substring, ignoring case and punctuation", () => {
    expect(resolveModel(IMAGE, "pro").match).toBe("🍌 Nano Banana Pro");
    expect(resolveModel(IMAGE, "nano-banana-2.1").match).toBe("🍌 Nano Banana 2.1");
    expect(resolveModel(IMAGE, "lite").match).toBe("🍌 Nano Banana 2 Lite");
  });

  it("matches multi-word queries across a version number", () => {
    const video = ["Veo 3.1 - Lite", "Veo 3.1 - Fast", "Veo 3.1 - Quality"];
    expect(resolveModel(video, "veo fast").match).toBe("Veo 3.1 - Fast");
    expect(resolveModel(video, "veo 3.1 quality").match).toBe("Veo 3.1 - Quality");
    expect(resolveModel(video, "veo").error).toContain("ambiguous");
  });

  it("refuses an ambiguous query instead of guessing", () => {
    const res = resolveModel(IMAGE, "nano banana 2");
    expect(res.match).toBeUndefined();
    expect(res.error).toContain("ambiguous");
    expect(res.error).toContain("Nano Banana 2 Lite");
    expect(res.error).toContain("Nano Banana 2.1");
  });

  it("lists the options when nothing matches", () => {
    const res = resolveModel(IMAGE, "imagen 4");
    expect(res.error).toContain("No model matches");
    expect(res.error).toContain("Nano Banana Pro");
  });
});
