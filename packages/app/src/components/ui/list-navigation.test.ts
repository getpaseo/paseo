import { describe, expect, it, vi } from "vitest";
import {
  findFirstEnabledItem,
  focusElementNode,
  hasPointerMoved,
  resolveVerticalNavigationTarget,
  type NavigableItem,
} from "./list-navigation";

const ITEMS: readonly NavigableItem[] = [
  { id: "a", disabled: true },
  { id: "b", disabled: false },
  { id: "c", disabled: true },
  { id: "d", disabled: false },
  { id: "e", disabled: false },
  { id: "f", disabled: true },
];

describe("list-navigation", () => {
  it("finds first enabled item and handles all-disabled or empty lists", () => {
    expect(findFirstEnabledItem(ITEMS)?.id).toBe("b");
    expect(findFirstEnabledItem([{ id: "only", disabled: true }])).toBeNull();
    expect(findFirstEnabledItem([])).toBeNull();
  });

  it("resolves ArrowDown, ArrowUp, Home, and End across enabled items with wrapping", () => {
    expect(resolveVerticalNavigationTarget(ITEMS, null, "ArrowDown")?.id).toBe("b");
    expect(resolveVerticalNavigationTarget(ITEMS, null, "ArrowUp")?.id).toBe("e");
    expect(resolveVerticalNavigationTarget(ITEMS, "b", "ArrowDown")?.id).toBe("d");
    expect(resolveVerticalNavigationTarget(ITEMS, "d", "ArrowDown")?.id).toBe("e");
    expect(resolveVerticalNavigationTarget(ITEMS, "e", "ArrowDown")?.id).toBe("b");
    expect(resolveVerticalNavigationTarget(ITEMS, "b", "ArrowUp")?.id).toBe("e");
    expect(resolveVerticalNavigationTarget(ITEMS, "e", "ArrowUp")?.id).toBe("d");
    expect(resolveVerticalNavigationTarget(ITEMS, "d", "ArrowUp")?.id).toBe("b");
    expect(resolveVerticalNavigationTarget(ITEMS, "d", "Home")?.id).toBe("b");
    expect(resolveVerticalNavigationTarget(ITEMS, "d", "End")?.id).toBe("e");
    expect(resolveVerticalNavigationTarget(ITEMS, "missing", "ArrowDown")?.id).toBe("b");
    expect(resolveVerticalNavigationTarget(ITEMS, "missing", "ArrowUp")?.id).toBe("e");
    expect(resolveVerticalNavigationTarget([{ id: "x", disabled: true }], "x", "Home")).toBeNull();
  });

  it("detects stationary vs moved pointer coordinates", () => {
    expect(hasPointerMoved(null, { x: 10, y: 20 })).toBe(true);
    expect(hasPointerMoved({ x: 10, y: 20 }, { x: 10, y: 20 })).toBe(false);
    expect(hasPointerMoved({ x: 10, y: 20 }, { x: 11, y: 20 })).toBe(true);
    expect(hasPointerMoved({ x: 10, y: 20 }, { x: 10, y: 21 })).toBe(true);
  });

  it("focuses valid focusable nodes safely", () => {
    const focus = vi.fn();
    focusElementNode({ focus }, { preventScroll: true });
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(() => focusElementNode(null)).not.toThrow();
    expect(() => focusElementNode({})).not.toThrow();
  });
});
