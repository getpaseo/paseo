import { describe, expect, test } from "vitest";
import { getRowSweep, getShimmerCycle, getTextSweep } from "./sweep";

const STEP_MS = 1000 / 30;

describe("label shimmer sweep", () => {
  test("takes longer on longer labels, between one and 2.3 seconds", () => {
    expect(getShimmerCycle("Shell", "sleep 600").durationMs).toBeCloseTo(1362, -1);
    expect(getShimmerCycle("Read", undefined).durationMs).toBeCloseTo(1032, -1);
    expect(getShimmerCycle("  Edit  ", "  a.ts  ")).toEqual(getShimmerCycle("Edit", "a.ts"));
    expect(getShimmerCycle("", undefined).durationMs).toBeCloseTo(1000);
    expect(getShimmerCycle("x".repeat(400), undefined).durationMs).toBeCloseTo(2300);
  });

  test("moves thirty times a second, so a pass is a whole number of steps", () => {
    for (const label of ["", "Read", "Shell", "x".repeat(40), "x".repeat(400)]) {
      const { durationMs, steps } = getShimmerCycle(label, "sleep 600");
      expect(Number.isInteger(steps)).toBe(true);
      expect(durationMs / steps).toBeCloseTo(STEP_MS, 9);
    }
    // The nearest whole step: within half a step of the smooth pass, so the speed reads the same.
    expect(getShimmerCycle("Shell", "sleep 600").steps).toBe(41);
    expect(getShimmerCycle("Read", undefined).steps).toBe(31);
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
