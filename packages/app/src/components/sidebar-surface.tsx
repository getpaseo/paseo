import { createContext, useContext, useMemo, type ReactNode } from "react";
import { StyleSheet } from "react-native-unistyles";
import type { RegionPlacement } from "@/shell-layout";
import {
  getSidebarSurfaceBackdrops,
  type SidebarSurface,
  type SidebarSurfaceBackdrops,
} from "@/styles/surface-backdrop";

export type { SidebarSurface, SidebarSurfaceBackdrops };

export function resolveLeadingSidebarSurface(placement: RegionPlacement): SidebarSurface {
  return placement === "overlay" ? "surface0" : "surfaceSidebar";
}

export function resolveTrailingSidebarSurface(trailing: {
  placement: RegionPlacement;
  touchesVerticalBar: boolean;
}): SidebarSurface {
  if (trailing.placement === "overlay") return "surface0";
  if (trailing.placement === "dock" && trailing.touchesVerticalBar) return "surface0";
  return "surfaceSidebar";
}

const SidebarSurfaceContext = createContext<SidebarSurface>("surfaceSidebar");

/**
 * Declares the background surface role painted by an enclosing sidebar (`LeftSidebar` or
 * `Explorer`). Descendant rows, headers, scrims, skeletons, and tree chrome read this role
 * instead of branching on viewport placement or form factor.
 */
export function SidebarSurfaceProvider({
  surface,
  children,
}: {
  surface: SidebarSurface;
  children: ReactNode;
}) {
  return (
    <SidebarSurfaceContext.Provider value={surface}>{children}</SidebarSurfaceContext.Provider>
  );
}

export function useSidebarSurface(): SidebarSurface {
  return useContext(SidebarSurfaceContext);
}

export function useSidebarSurfaceBackdrops(): SidebarSurfaceBackdrops {
  return getSidebarSurfaceBackdrops(useSidebarSurface());
}

/**
 * Returns Unistyles background style identities matching the given `SidebarSurface`.
 * Always called at render time so Unistyles style proxies are never materialized at module scope.
 */
export function getSidebarSurfaceStyles(surface: SidebarSurface) {
  if (surface === "surface0") {
    return {
      base: styles.surface0Base,
      hover: styles.surface0Hover,
      selected: styles.surface0Selected,
    };
  }
  return {
    base: styles.sidebarBase,
    hover: styles.sidebarHover,
    selected: styles.sidebarSelected,
  };
}

export function useSidebarSurfaceStyles() {
  const surface = useSidebarSurface();
  return useMemo(() => getSidebarSurfaceStyles(surface), [surface]);
}

const styles = StyleSheet.create((theme) => ({
  sidebarBase: { backgroundColor: theme.colors.surfaceSidebar },
  sidebarHover: { backgroundColor: theme.colors.surfaceSidebarHover },
  sidebarSelected: { backgroundColor: theme.colors.surfaceSidebarSelected },
  surface0Base: { backgroundColor: theme.colors.surface0 },
  surface0Hover: { backgroundColor: theme.colors.surfaceHover },
  surface0Selected: { backgroundColor: theme.colors.surfaceSelected },
}));
