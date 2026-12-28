import { describe, expect, it } from "vitest";
import { archivedRowRecedes } from "@/components/archived-mark";
import {
  resolveLeadingSidebarSurface,
  resolveTrailingSidebarSurface,
} from "@/components/sidebar-surface";
import { getSidebarSurfaceBackdrops } from "@/styles/surface-backdrop";
import { darkPureBlackTheme, darkTheme, lightTheme } from "@/styles/theme";
import { contrastRatio } from "@/utils/color";

describe("sidebar surface resolution", () => {
  it("uses surface0 for overlay leading sidebars and surfaceSidebar otherwise", () => {
    expect(resolveLeadingSidebarSurface("overlay")).toBe("surface0");
    expect(resolveLeadingSidebarSurface("dock")).toBe("surfaceSidebar");
    expect(resolveLeadingSidebarSurface("hidden")).toBe("surfaceSidebar");
  });

  it("uses surface0 for overlay Explorer and docked Explorer touching a trailing vertical bar", () => {
    expect(resolveTrailingSidebarSurface({ placement: "overlay", touchesVerticalBar: false })).toBe(
      "surface0",
    );
    expect(resolveTrailingSidebarSurface({ placement: "overlay", touchesVerticalBar: true })).toBe(
      "surface0",
    );
    expect(resolveTrailingSidebarSurface({ placement: "dock", touchesVerticalBar: true })).toBe(
      "surface0",
    );
    expect(resolveTrailingSidebarSurface({ placement: "dock", touchesVerticalBar: false })).toBe(
      "surfaceSidebar",
    );
    expect(resolveTrailingSidebarSurface({ placement: "hidden", touchesVerticalBar: true })).toBe(
      "surfaceSidebar",
    );
    expect(resolveTrailingSidebarSurface({ placement: "hidden", touchesVerticalBar: false })).toBe(
      "surfaceSidebar",
    );
  });

  it("maps each sidebar surface role to its matching backdrop ladder", () => {
    expect(getSidebarSurfaceBackdrops("surfaceSidebar")).toEqual({
      base: "surfaceSidebar",
      hover: "surfaceSidebarHover",
      selected: "surfaceSidebarSelected",
    });
    expect(getSidebarSurfaceBackdrops("surface0")).toEqual({
      base: "surface0",
      hover: "surfaceHover",
      selected: "surfaceSelected",
    });
  });

  it("recedes archived rows at rest on both surfaceSidebar and surface0", () => {
    expect(archivedRowRecedes("surfaceSidebar")).toBe(true);
    expect(archivedRowRecedes("surface0")).toBe(true);
    expect(archivedRowRecedes("surfaceSidebarHover")).toBe(false);
    expect(archivedRowRecedes("surfaceSidebarSelected")).toBe(false);
    expect(archivedRowRecedes("surfaceHover")).toBe(false);
    expect(archivedRowRecedes("surfaceSelected")).toBe(false);
  });

  it("preserves Light mode surface0 < surfaceHover < surfaceSelected < surface3 contrast order", () => {
    const hover = contrastRatio(lightTheme.colors.surface0, lightTheme.colors.surfaceHover);
    const selected = contrastRatio(lightTheme.colors.surface0, lightTheme.colors.surfaceSelected);
    const fill3 = contrastRatio(lightTheme.colors.surface0, lightTheme.colors.surface3);
    expect(hover).toBeGreaterThan(1);
    expect(selected).toBeGreaterThan(hover);
    expect(fill3).toBeGreaterThan(selected);
  });

  it("steps Default Dark and Pure Black surface0 states monotonically", () => {
    for (const theme of [darkTheme, darkPureBlackTheme]) {
      const hover = contrastRatio(theme.colors.surface0, theme.colors.surfaceHover);
      const selected = contrastRatio(theme.colors.surface0, theme.colors.surfaceSelected);
      expect(hover).toBeGreaterThan(1);
      expect(selected).toBeGreaterThan(hover);
    }
  });
});
