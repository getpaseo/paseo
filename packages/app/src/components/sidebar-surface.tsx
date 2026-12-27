import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import type { RegionPlacement } from "@/shell-layout";
import {
  getSidebarSurfaceBackdrops,
  type SidebarSurface,
  type SidebarSurfaceBackdrop,
  type SidebarSurfaceBackdrops,
} from "@/styles/surface-backdrop";

export type { SidebarSurface, SidebarSurfaceBackdrop, SidebarSurfaceBackdrops };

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

const BACKDROP_STYLE_KEYS = {
  surfaceSidebar: "sidebarBase",
  surfaceSidebarHover: "sidebarHover",
  surfaceSidebarSelected: "sidebarSelected",
  surface0: "surface0Base",
  surfaceHover: "surface0Hover",
  surfaceSelected: "surface0Selected",
} as const;

/**
 * Returns the Unistyles background style identity matching a specific `SidebarSurfaceBackdrop`
 * token, so a row's painted fill and its badge cutout always derive from one mapping.
 */
export function getSidebarBackdropStyle(backdrop: SidebarSurfaceBackdrop) {
  if (backdrop === "surface2") return undefined;
  return styles[BACKDROP_STYLE_KEYS[backdrop]];
}

/**
 * Returns Unistyles background style identities matching the given `SidebarSurface`.
 * Always called at render time so Unistyles style proxies are never materialized at module scope.
 */
export function getSidebarSurfaceStyles(surface: SidebarSurface) {
  const backdrops = getSidebarSurfaceBackdrops(surface);
  return {
    base: styles[BACKDROP_STYLE_KEYS[backdrops.base]],
    hover: styles[BACKDROP_STYLE_KEYS[backdrops.hover]],
    selected: styles[BACKDROP_STYLE_KEYS[backdrops.selected]],
  };
}

function subscribeToThemeChanges(onChange: () => void): () => void {
  return StyleSheet.addChangeListener(onChange);
}

function readSurfacePaint(): string {
  const { colors } = UnistylesRuntime.getTheme();
  return [
    colors.surfaceSidebar,
    colors.surfaceSidebarHover,
    colors.surfaceSidebarSelected,
    colors.surface0,
    colors.surfaceHover,
    colors.surfaceSelected,
  ].join();
}

/**
 * `getSidebarSurfaceStyles` for the enclosing sidebar, re-read when the theme repaints it. On native
 * a style object keeps the colors it was read with. Unistyles updates the views that already use it,
 * but a press or hover fill added later paints whatever the object in hand says.
 */
export function useSidebarSurfaceStyles() {
  // React Compiler would cache this on `surface` alone and drop `paint`, keeping the previous theme.
  "use no memo";
  const surface = useSidebarSurface();
  const paint = useSyncExternalStore(subscribeToThemeChanges, readSurfacePaint, readSurfacePaint);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new `paint` means a new read
  return useMemo(() => getSidebarSurfaceStyles(surface), [surface, paint]);
}

const styles = StyleSheet.create((theme) => ({
  sidebarBase: { backgroundColor: theme.colors.surfaceSidebar },
  sidebarHover: { backgroundColor: theme.colors.surfaceSidebarHover },
  sidebarSelected: { backgroundColor: theme.colors.surfaceSidebarSelected },
  surface0Base: { backgroundColor: theme.colors.surface0 },
  surface0Hover: { backgroundColor: theme.colors.surfaceHover },
  surface0Selected: { backgroundColor: theme.colors.surfaceSelected },
}));
