import { describe, expect, it } from "vitest";
import {
  computeHorizontalIndicatorMetrics,
  computeVisibleLineRange,
  lineVisualColumns,
  MAX_SOURCE_CONTENT_WIDTH,
  measureSourceCodeWidth,
  SOURCE_GUTTER_WIDTH,
  sourceLineHeight,
} from "./layout";

describe("source readonly native layout", () => {
  it("counts ASCII, tabs, and wide CJK characters", () => {
    expect(lineVisualColumns("hello")).toBe(5);
    expect(lineVisualColumns("\tabc")).toBe(7);
    expect(lineVisualColumns("a\tb")).toBe(5);
    expect(lineVisualColumns("日本語")).toBe(6);
  });

  it("expands code width past available viewport width for long lines", () => {
    const longLine = "a".repeat(120);
    const width = measureSourceCodeWidth({
      content: `short\n${longLine}\nend`,
      codeFontSize: 12,
      viewportWidth: 390,
    });
    expect(width).toBeGreaterThan(390 - SOURCE_GUTTER_WIDTH);
    expect(width).toBeGreaterThan(120 * 12 * 0.6);
  });

  it("never shrinks below the available viewport width for short files", () => {
    const width = measureSourceCodeWidth({
      content: "{\n}\n",
      codeFontSize: 12,
      viewportWidth: 390,
    });
    expect(width).toBe(390 - SOURCE_GUTTER_WIDTH);
  });

  it("caps width for minified single-line files", () => {
    const width = measureSourceCodeWidth({
      content: "x".repeat(50_000),
      codeFontSize: 12,
      viewportWidth: 390,
    });
    expect(width).toBe(MAX_SOURCE_CONTENT_WIDTH);
  });

  it("computes single-line height from code font size", () => {
    expect(sourceLineHeight(12)).toBe(18);
  });

  it("computes bucketed visible line range with overscan", () => {
    const rangeAtTop = computeVisibleLineRange({
      scrollY: 0,
      viewportHeight: 600,
      lineHeight: 20,
      lineCount: 1000,
    });
    expect(rangeAtTop.start).toBe(0);
    expect(rangeAtTop.end).toBe(100);

    // Small scroll within the same 20-line bucket keeps the exact same range (no re-render).
    const rangeWithinBucket = computeVisibleLineRange({
      scrollY: 200,
      viewportHeight: 600,
      lineHeight: 20,
      lineCount: 1000,
    });
    expect(rangeWithinBucket).toEqual(rangeAtTop);

    // Scrolling deeper shifts the window cleanly.
    const rangeMid = computeVisibleLineRange({
      scrollY: 4000,
      viewportHeight: 600,
      lineHeight: 20,
      lineCount: 1000,
    });
    expect(rangeMid.start).toBe(150);
    expect(rangeMid.end).toBe(300);
  });

  it("computes horizontal scrollbar thumb metrics when code overflows", () => {
    const fits = computeHorizontalIndicatorMetrics({ viewportWidth: 390, codeWidth: 300 });
    expect(fits.visible).toBe(false);

    const overflows = computeHorizontalIndicatorMetrics({ viewportWidth: 390, codeWidth: 900 });
    expect(overflows.visible).toBe(true);
    expect(overflows.maxScrollX).toBe(900 - (390 - SOURCE_GUTTER_WIDTH));
    expect(overflows.thumbWidth).toBeGreaterThanOrEqual(32);
    expect(overflows.maxThumbX).toBeGreaterThan(0);
  });
});
