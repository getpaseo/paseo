import { describe, expect, test } from "vitest";
import { getRowSweep, getShimmerDurationMs, getTextSweep } from "./sweep";

describe("label shimmer sweep", () => {
  test("takes longer on longer labels, between one and 2.3 seconds", () => {
    expect(getShimmerDurationMs("Shell", "sleep 600")).toBeCloseTo(1362);
    expect(getShimmerDurationMs("Read", undefined)).toBeCloseTo(1032);
    expect(getShimmerDurationMs("  Edit  ", "  a.ts  ")).toBe(getShimmerDurationMs("Edit", "a.ts"));
    expect(getShimmerDurationMs("", undefined)).toBe(1000);
    expect(getShimmerDurationMs("x".repeat(400), undefined)).toBe(2300);
  });

  test("crosses the text from one band width before the label to the end of the last text", () => {
    const sweep = getTextSweep({
      labelSpan: { x: 20, width: 36 },
      secondarySpan: { x: 64, width: 400 },
    });

    expect(sweep.peakWidth).toBeCloseTo(97.68);
    expect(sweep.fromX).toBeCloseTo(20 - 97.68);
    expect(sweep.toX).toBe(464);
  });

  test("ends at the label when there is no secondary text", () => {
    expect(getTextSweep({ labelSpan: { x: 20, width: 36 }, secondarySpan: null })).toEqual({
      peakWidth: 42,
      fromX: -22,
      toX: 56,
    });
  });

  test("keeps the band between 42 and 120 wide on text", () => {
    const wide = getTextSweep({ labelSpan: { x: 0, width: 2000 }, secondarySpan: null });
    const unmeasured = getTextSweep({ labelSpan: { x: 0, width: 0 }, secondarySpan: null });

    expect(wide.peakWidth).toBe(120);
    expect(unmeasured).toEqual({ peakWidth: 42, fromX: -42, toX: 0 });
  });

  test("crosses the whole row with one band width of run-in and run-out", () => {
    const sweep = getRowSweep(300);
    expect(sweep.peakWidth).toBeCloseTo(84);
    expect(sweep.fromX).toBeCloseTo(-84);
    expect(sweep.toX).toBeCloseTo(384);
    expect(getRowSweep(50)).toEqual({ peakWidth: 32, fromX: -32, toX: 82 });
    expect(getRowSweep(2000)).toEqual({ peakWidth: 120, fromX: -120, toX: 2120 });
  });
});
