import { describe, expect, it } from "vitest";
import { parseSettings } from "../src/mcp/settings.js";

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
