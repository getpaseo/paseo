import { describe, expect, it } from "vitest";
import { resolveResizeHandleGeometry } from "./geometry";

const MIN_TOUCH_TARGET = 24;

describe("resolveResizeHandleGeometry", () => {
  it("keeps the touch hit area inside the panel so native hit-testing reaches it", () => {
    const geometry = resolveResizeHandleGeometry("right-edge", false);

    expect(geometry.offset).toBe(0);
    expect(geometry.thickness).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
    expect(geometry.length ?? 0).toBeGreaterThanOrEqual(MIN_TOUCH_TARGET);
  });

  it("keeps the fine pointer hit area inside the panel along the full border", () => {
    const geometry = resolveResizeHandleGeometry("right-edge", true);

    expect(geometry.offset).toBe(0);
    // No wider than the 5px of the sidebar the handle covered before it moved inside, so the
    // footer buttons and scrollable lists beside it keep the same clickable area.
    expect(geometry.thickness).toBe(5);
    expect(geometry.length).toBeNull();
  });

  it.each([true, false])("centres a divider hit area on its line (fine pointer: %s)", (fine) => {
    const geometry = resolveResizeHandleGeometry("column-divider", fine);

    expect(geometry.offset).toBe(-geometry.thickness / 2);
  });
});
