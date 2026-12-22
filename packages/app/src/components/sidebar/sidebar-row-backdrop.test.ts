import { describe, expect, it } from "vitest";
import { getSidebarRowBackdrop } from "./sidebar-row-backdrop";

describe("getSidebarRowBackdrop", () => {
  it("keeps selected rows on the selected surface while hovered", () => {
    expect(getSidebarRowBackdrop({ selected: true, isHovered: true })).toBe(
      "surfaceSidebarSelected",
    );
  });

  it("uses the hover surface for an unselected hovered row", () => {
    expect(getSidebarRowBackdrop({ isHovered: true })).toBe("surfaceSidebarHover");
  });

  it("uses the selected sidebar surface when pressed or dragging", () => {
    expect(getSidebarRowBackdrop({ isHighlighted: true })).toBe("surfaceSidebarSelected");
    expect(getSidebarRowBackdrop({ isDragging: true })).toBe("surfaceSidebarSelected");
  });
});
