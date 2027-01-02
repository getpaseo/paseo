import { describe, expect, it } from "vitest";
import {
  buildContextWindowContext,
  contextWindowAccessibilityLabel,
  formatContextPercentage,
} from "./context-window-meter.utils";

describe("context window meter formatting", () => {
  it("localizes percentages without hiding context overflow", () => {
    expect(formatContextPercentage(125, "en")).toBe("125%");
    expect(formatContextPercentage(42, "fr")).toBe("42\u00a0%");
  });
});

describe("context window meter context", () => {
  it("shows the used tokens without a percentage while the window size is unknown", () => {
    expect(buildContextWindowContext(null, 20_300)).toEqual({
      percentage: null,
      maxTokens: null,
      usedTokens: 20_300,
    });
    expect(contextWindowAccessibilityLabel(buildContextWindowContext(null, 20_300))).toEqual({
      key: "contextWindow.accessibilityUsed",
      options: { used: "20k" },
    });
  });

  it("keeps the percentage label when the window size is known", () => {
    const context = buildContextWindowContext(200_000, 56_200);
    expect(context).toEqual({ percentage: 28, maxTokens: 200_000, usedTokens: 56_200 });
    expect(contextWindowAccessibilityLabel(context)).toEqual({
      key: "contextWindow.accessibility",
      options: { percentage: 28 },
    });
  });

  it("reports no context without a usable used token count", () => {
    expect(buildContextWindowContext(200_000, null)).toBeNull();
    expect(buildContextWindowContext(200_000, Number.NaN)).toBeNull();
    expect(contextWindowAccessibilityLabel(null)).toEqual({
      key: "contextWindow.accessibilityNoData",
      options: {},
    });
  });
});
