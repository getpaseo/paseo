import { describe, expect, it } from "vitest";
import { resolveResizeHandleCursor, resolveResizeHandleInteraction } from "./split-drag";

describe("resolveResizeHandleInteraction", () => {
  it("uses DOM pointer events only on fine-pointer web targets, gesture pan on fine-pointer non-web targets, and touch grip on touch targets", () => {
    expect(resolveResizeHandleInteraction({ finePointer: true, isWeb: true })).toBe("web-pointer");
    expect(resolveResizeHandleInteraction({ finePointer: true, isWeb: false })).toBe(
      "native-pointer",
    );
    expect(resolveResizeHandleInteraction({ finePointer: false, isWeb: false })).toBe("touch");
    expect(resolveResizeHandleInteraction({ finePointer: false, isWeb: true })).toBe("touch");
  });
});

describe("resolveResizeHandleCursor", () => {
  it("shows the column cursor over a vertical divider that resizes horizontally", () => {
    expect(resolveResizeHandleCursor("horizontal")).toBe("col-resize");
  });

  it("shows the row cursor over a horizontal divider that resizes vertically", () => {
    expect(resolveResizeHandleCursor("vertical")).toBe("row-resize");
  });
});
