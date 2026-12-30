import { describe, expect, it } from "vitest";
import {
  findFirstEnabledRowId,
  findLastEnabledRowId,
  hasPointerMoved,
  stepEnabledRowId,
  type NewTabNavigableRow,
} from "./new-tab-navigation";

const ROWS: readonly NewTabNavigableRow[] = [
  { id: "a", disabled: true },
  { id: "b", disabled: false },
  { id: "c", disabled: true },
  { id: "d", disabled: false },
  { id: "e", disabled: false },
  { id: "f", disabled: true },
];

describe("new-tab-navigation", () => {
  it("finds first and last enabled rows while skipping disabled entries", () => {
    expect(findFirstEnabledRowId(ROWS)).toBe("b");
    expect(findLastEnabledRowId(ROWS)).toBe("e");
    expect(findFirstEnabledRowId([{ id: "x", disabled: true }])).toBeNull();
    expect(findLastEnabledRowId([])).toBeNull();
  });

  it("steps forward and backward across enabled rows with wrapping", () => {
    expect(stepEnabledRowId(ROWS, null, 1)).toBe("b");
    expect(stepEnabledRowId(ROWS, null, -1)).toBe("e");
    expect(stepEnabledRowId(ROWS, "b", 1)).toBe("d");
    expect(stepEnabledRowId(ROWS, "d", 1)).toBe("e");
    expect(stepEnabledRowId(ROWS, "e", 1)).toBe("b");
    expect(stepEnabledRowId(ROWS, "b", -1)).toBe("e");
    expect(stepEnabledRowId(ROWS, "e", -1)).toBe("d");
    expect(stepEnabledRowId(ROWS, "d", -1)).toBe("b");
    expect(stepEnabledRowId([{ id: "only", disabled: true }], "only", 1)).toBeNull();
  });

  it("detects actual pointer movement", () => {
    expect(hasPointerMoved(null, { x: 10, y: 20 })).toBe(true);
    expect(hasPointerMoved({ x: 10, y: 20 }, { x: 10, y: 20 })).toBe(false);
    expect(hasPointerMoved({ x: 10, y: 20 }, { x: 11, y: 20 })).toBe(true);
    expect(hasPointerMoved({ x: 10, y: 20 }, { x: 10, y: 21 })).toBe(true);
  });
});
