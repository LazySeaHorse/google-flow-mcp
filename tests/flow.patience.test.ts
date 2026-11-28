import { afterEach, describe, expect, it } from "vitest";
import { bumpPatience, getPatience, observeLoad, patient as patience, patienceFromLoad, resetPatience } from "../src/flow/patience.js";

describe("patience", () => {
  afterEach(() => {
    delete process.env.GFLOW_PATIENCE;
    resetPatience();
  });

  it("maps a measured load time to a factor", () => {
    expect(patienceFromLoad(1200)).toBe(1);
    expect(patienceFromLoad(4000)).toBe(1);
    expect(patienceFromLoad(9000)).toBe(3);
    expect(patienceFromLoad(60000)).toBe(6); // capped
  });

  it("goes up at once and comes back down one step at a time", () => {
    expect(observeLoad(13000)).toBe(4);
    expect(patience(1000)).toBe(4000);
    expect(observeLoad(1500)).toBe(3);
    expect(observeLoad(1500)).toBe(2);
    expect(observeLoad(1500)).toBe(1);
    expect(getPatience()).toBe(1);
  });

  it("a timeout doubles it, up to the cap", () => {
    expect(bumpPatience()).toBe(2);
    expect(bumpPatience()).toBe(4);
    expect(bumpPatience()).toBe(6);
    expect(bumpPatience()).toBe(6);
  });

  it("GFLOW_PATIENCE fixes the factor and ignores measurements", () => {
    process.env.GFLOW_PATIENCE = "3";
    resetPatience();
    expect(getPatience()).toBe(3);
    expect(observeLoad(500)).toBe(3);
    expect(observeLoad(40000)).toBe(3);
  });

  it("treats junk or 'auto' as measured", () => {
    process.env.GFLOW_PATIENCE = "auto";
    resetPatience();
    expect(getPatience()).toBe(1);
    process.env.GFLOW_PATIENCE = "nonsense";
    resetPatience();
    expect(getPatience()).toBe(1);
  });
});
