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

  it("maps rows on surface0 to page hover and selected backdrops", () => {
    expect(getSidebarRowBackdrop({ surface: "surface0" })).toBe("surface0");
    expect(getSidebarRowBackdrop({ surface: "surface0", isHovered: true })).toBe("surfaceHover");
    expect(getSidebarRowBackdrop({ surface: "surface0", selected: true, isHovered: true })).toBe(
      "surfaceSelected",
    );
    expect(getSidebarRowBackdrop({ surface: "surface0", isHighlighted: true })).toBe(
      "surfaceSelected",
    );
    expect(getSidebarRowBackdrop({ surface: "surface0", isDragging: true })).toBe(
      "surfaceSelected",
    );
  });
});
