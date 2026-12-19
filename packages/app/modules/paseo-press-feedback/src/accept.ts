import type { LeftSidebarPresentation, MobilePanelView } from "@/stores/panel-store";

export interface WorkspaceRowPress {
  cancelled: boolean;
  native: boolean;
  selected: boolean;
  sidebar: LeftSidebarPresentation;
  target: MobilePanelView;
  acknowledge(): void;
  navigate(): void;
}

export function acceptWorkspaceRowPress(press: WorkspaceRowPress): boolean {
  if (press.cancelled) return false;
  if (press.native && press.sidebar !== "dock" && press.target !== "agent-list") return false;
  // A selected docked row neither changes selection nor leaves the screen to clear the fill.
  if (!press.selected || press.sidebar !== "dock") press.acknowledge();
  press.navigate();
  return true;
}

export interface WorkspaceRowPressDown {
  commitsOnPointerDown: boolean;
  /** The press-in came from a mouse button, not a finger or the keyboard. */
  mouse: boolean;
  sidebar: LeftSidebarPresentation;
}

/**
 * A docked sidebar row opens on mouse-down. Touch, keyboard, and the overlay sidebar open on
 * release: a finger that lands on a row may be starting a scroll, and the overlay closes on
 * selection.
 */
export function acceptsWorkspaceRowPressDown(press: WorkspaceRowPressDown): boolean {
  return press.commitsOnPointerDown && press.mouse && press.sidebar === "dock";
}
