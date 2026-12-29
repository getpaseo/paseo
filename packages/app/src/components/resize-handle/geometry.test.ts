import { resizeEdgeOffset } from "./geometry";
import { describe, expect, it } from "vitest";
import { resolvePointerHandleGeometry, resolveTouchHandleGeometry } from "./geometry";

const MIN_TOUCH_TARGET = 24;

describe("resize handle geometry", () => {
  it("keeps the touch hit area inside the panel so native hit-testing reaches it", () => {
    const geometry = resolveTouchHandleGeometry("right-edge");

    expect(geometry.offset).toBe(0);
    expect(geometry.thickness).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
    expect(geometry.length).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
  });

  it("keeps a 10px pointer strip inside the panel", () => {
    expect(resolvePointerHandleGeometry("right-edge")).toEqual({ offset: 0, thickness: 10 });
  });

  it("halves the pointer strip where a scrollbar runs along the edge", () => {
    expect(resolvePointerHandleGeometry("right-edge", { scrollbarOnEdge: true })).toEqual({
      offset: 0,
      thickness: 5,
    });
  });

  it.each([resolvePointerHandleGeometry, resolveTouchHandleGeometry])(
    "centres a divider hit area on its line (%o)",
    (resolve) => {
      const geometry = resolve("column-divider");

      expect(geometry.offset).toBe(-geometry.thickness / 2);
    },
  );
});

it("moves the native edge without changing the settled panel width", () => {
  expect(resizeEdgeOffset("left", 300, 400)).toBe(-100);
  expect(resizeEdgeOffset("right", 300, 400)).toBe(100);
  expect(resizeEdgeOffset("left", 300, 240)).toBe(60);
});
