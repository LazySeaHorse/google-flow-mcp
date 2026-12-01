import { describe, expect, it } from "vitest";
import { parseSettings, validateChanges } from "../src/mcp/settings.js";

describe("parseSettings", () => {
  it("reads tokens by shape, in any order", () => {
    expect(parseSettings("video veo fast 16:9 8s x2")).toEqual({
      mode: "video",
      reset: false,
      changes: { ratio: "16:9", duration: 8, outputs: 2 },
      modelQuery: "veo fast"
    });
    expect(parseSettings("x4 1:1 PRO image")).toMatchObject({ mode: "image", changes: { ratio: "1:1", outputs: 4 }, modelQuery: "PRO" });
  });

  it("accepts 2x as a count and treats an empty string as a pure query", () => {
    expect(parseSettings("3x").changes).toEqual({ outputs: 3 });
    expect(parseSettings("")).toEqual({ reset: false, changes: {} });
    expect(parseSettings("video").changes).toEqual({});
  });

  it("recognises reset", () => {
    expect(parseSettings("video reset")).toMatchObject({ mode: "video", reset: true });
  });
});

describe("changing the model and the length in one request", () => {
  it("does not judge the length against the model that is selected right now", () => {
    const veo = { models: ["Omni 1.2 Flash", "Veo 3.1 - Fast"], ratios: ["16:9"], durations: [], thinkingLevels: [], resolutions: ["720p"], model: "Veo 3.1 - Fast", duration: 8 } as unknown as Parameters<typeof validateChanges>[2];
    const r = validateChanges("video", { changes: { duration: 5 }, modelQuery: "omni 1.2 flash" } as never, veo);
    expect(r.error).toBeUndefined();
    expect(r.defaults).toMatchObject({ model: "Omni 1.2 Flash", duration: 5 });
    // Same length without switching is still rejected, because Veo has no choice.
    expect(validateChanges("video", { changes: { duration: 5 } } as never, veo).error).toMatch(/no duration choice/);
  });
});
