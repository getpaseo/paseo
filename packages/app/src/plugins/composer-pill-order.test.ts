import { describe, expect, it } from "vitest";
import {
  composerPillOrderOf,
  matchesComposerPillSlot,
  normalizeComposerPillOrder,
  sortByComposerPillOrder,
} from "./composer-pill-order";

describe("composer-pill-order", () => {
  it("normalizes optional finite numbers and rejects invalid values", () => {
    expect(normalizeComposerPillOrder("Pill", undefined)).toBeUndefined();
    expect(normalizeComposerPillOrder("Pill", 0)).toBe(0);
    expect(Object.is(normalizeComposerPillOrder("Pill", -0), 0)).toBe(true);
    expect(normalizeComposerPillOrder("Pill", -5)).toBe(-5);
    expect(normalizeComposerPillOrder("Pill", 10.5)).toBe(10.5);

    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "10",
      null,
      true,
    ]) {
      expect(() => normalizeComposerPillOrder("Pill", invalid)).toThrow(
        "Pill order must be a finite number",
      );
    }
  });

  it("assigns negative values to leading, zero/undefined to default, and positive values to trailing", () => {
    expect(composerPillOrderOf(undefined)).toBe(0);
    expect(composerPillOrderOf(-1)).toBe(-1);
    expect(composerPillOrderOf(10)).toBe(10);

    expect(matchesComposerPillSlot(-1, "leading")).toBe(true);
    expect(matchesComposerPillSlot(0, "leading")).toBe(false);
    expect(matchesComposerPillSlot(undefined, "leading")).toBe(false);
    expect(matchesComposerPillSlot(1, "leading")).toBe(false);

    expect(matchesComposerPillSlot(undefined, "default")).toBe(true);
    expect(matchesComposerPillSlot(0, "default")).toBe(true);
    expect(matchesComposerPillSlot(-1, "default")).toBe(false);
    expect(matchesComposerPillSlot(1, "default")).toBe(false);

    expect(matchesComposerPillSlot(1, "trailing")).toBe(true);
    expect(matchesComposerPillSlot(0, "trailing")).toBe(false);
    expect(matchesComposerPillSlot(undefined, "trailing")).toBe(false);
    expect(matchesComposerPillSlot(-1, "trailing")).toBe(false);

    expect(matchesComposerPillSlot(-1)).toBe(true);
    expect(matchesComposerPillSlot(undefined)).toBe(true);
    expect(matchesComposerPillSlot(10)).toBe(true);
  });

  it("sorts ascending by order while preserving input order on ties", () => {
    const items = [
      { id: "d1", order: undefined },
      { id: "t2", order: 20 },
      { id: "l1", order: -1 },
      { id: "d2", order: 0 },
      { id: "t1", order: 10 },
      { id: "l0", order: -5 },
      { id: "t1b", order: 10 },
    ];
    expect(sortByComposerPillOrder(items, (item) => item.order).map((item) => item.id)).toEqual([
      "l0",
      "l1",
      "d1",
      "d2",
      "t1",
      "t1b",
      "t2",
    ]);
  });
});
