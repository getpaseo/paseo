import { describe, expect, it } from "vitest";
import { formatContextPercentage, getContextPercentage } from "./context-window-meter.utils";

describe("context window meter formatting", () => {
  it("distinguishes empty context, reported usage, overflow and unavailable readings", () => {
    expect(getContextPercentage(200_000, 52_000)).toBe(26);
    expect(getContextPercentage(10, 0)).toBe(0);
    expect(getContextPercentage(10, 12)).toBe(120);
    for (const invalid of [null, -1, NaN, Infinity]) {
      expect(getContextPercentage(invalid, 10)).toBeNull();
      expect(getContextPercentage(10, invalid)).toBeNull();
    }
    expect(getContextPercentage(0, 0)).toBeNull();
  });

  it("localizes percentages without hiding context overflow", () => {
    expect(formatContextPercentage(125, "en")).toBe("125%");
    expect(formatContextPercentage(42, "fr")).toBe("42\u00a0%");
  });
});
