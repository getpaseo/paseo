import { usePanelStore } from "@/stores/panel-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { resolveWorkspaceLayoutMode } from "./layout-mode";
import { isCompactViewportWidth } from "./viewport-model";

/**
 * Synchronizes viewport-derived store state at the OS geometry/resize event boundary
 * before React renders the new viewport, eliminating post-commit `useLayoutEffect` bounces
 * and preventing stale compact overlay targets from animating for a frame on rotation.
 */
export function syncShellStoresForViewportWidth(width: number): void {
  if (!Number.isFinite(width) || width <= 0) return;
  const canDockSidebars = !isCompactViewportWidth(width);
  const nextMode = resolveWorkspaceLayoutMode({ canDockSidebars });
  const workspaceStore = useWorkspaceLayoutStore.getState();
  if (workspaceStore.layoutMode !== nextMode) {
    workspaceStore.setLayoutMode(nextMode);
  }
  if (canDockSidebars) {
    usePanelStore.getState().dropCompactTrailingOverlay();
  }
}
