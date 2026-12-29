/**
 * The surface something is drawn on top of.
 *
 * A knockout — an element that punches a hole in whatever it overlaps, like the status badge on
 * the corner of a project icon — has to be filled with the colour *behind* it, or the hole reads
 * as a bright halo instead of a gap. It cannot work that colour out for itself: it lives inside a
 * row whose background changes on hover, on selection, while dragging. So the row names its
 * surface and anything knocking out of it matches.
 *
 * A token name rather than a colour because theme colours are only legible inside
 * `StyleSheet.create` — see docs/unistyles.md. Each knockout maps the name to a style of its own.
 * Add a token here when a knockout lands on a surface that isn't listed.
 */
export type SurfaceBackdrop =
  | "surface0"
  | "surface1"
  | "surface2"
  | "surfaceHover"
  | "surfaceSelected"
  | "surfaceSidebar"
  | "surfaceSidebarHover"
  | "surfaceSidebarSelected";

/**
 * The background surface role owned by a sidebar (`LeftSidebar` or `Explorer`).
 * - `"surfaceSidebar"`: docked sidebar beside workspace content.
 * - `"surface0"`: overlay sidebar, or docked Explorer flush against a trailing vertical bar.
 */
export type SidebarSurface = "surfaceSidebar" | "surface0";

export type SidebarSurfaceBackdrop = Extract<
  SurfaceBackdrop,
  | "surface0"
  | "surfaceHover"
  | "surfaceSelected"
  | "surfaceSidebar"
  | "surfaceSidebarHover"
  | "surfaceSidebarSelected"
  | "surface2"
>;

export interface SidebarSurfaceBackdrops {
  readonly base: Extract<SurfaceBackdrop, "surfaceSidebar" | "surface0">;
  readonly hover: Extract<SurfaceBackdrop, "surfaceSidebarHover" | "surfaceHover">;
  readonly selected: Extract<SurfaceBackdrop, "surfaceSidebarSelected" | "surfaceSelected">;
}

const SIDEBAR_SURFACE_BACKDROPS: Record<SidebarSurface, SidebarSurfaceBackdrops> = {
  surfaceSidebar: {
    base: "surfaceSidebar",
    hover: "surfaceSidebarHover",
    selected: "surfaceSidebarSelected",
  },
  surface0: {
    base: "surface0",
    hover: "surfaceHover",
    selected: "surfaceSelected",
  },
};

export function getSidebarSurfaceBackdrops(surface: SidebarSurface): SidebarSurfaceBackdrops {
  return SIDEBAR_SURFACE_BACKDROPS[surface];
}
