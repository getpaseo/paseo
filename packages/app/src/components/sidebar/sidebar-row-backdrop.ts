import {
  getSidebarSurfaceBackdrops,
  type SidebarSurface,
  type SidebarSurfaceBackdrop,
} from "@/styles/surface-backdrop";

/**
 * Which surface a sidebar row is currently painting, so anything knocking out of it — the status
 * badge on a project icon — can match.
 *
 * This restates the precedence of the row style arrays, which live in three separate renderers
 * (`sidebar/workspaces`). One copy of the rule
 * here rather than three ternaries beside three stylesheets: drifting from them is how the badge
 * ends up with a halo, and a halo in one grouping mode but not the other is worse than either.
 *
 */
export function getSidebarRowBackdrop({
  surface = "surfaceSidebar",
  isDragging = false,
  isHighlighted = false,
  selected = false,
  isHovered = false,
}: {
  surface?: SidebarSurface;
  isDragging?: boolean;
  /** The press highlight is painting the row's pressed fill. */
  isHighlighted?: boolean;
  selected?: boolean;
  isHovered?: boolean;
}): SidebarSurfaceBackdrop {
  const backdrops = getSidebarSurfaceBackdrops(surface);
  if (isDragging || isHighlighted || selected) return backdrops.selected;
  if (isHovered) return backdrops.hover;
  return backdrops.base;
}
