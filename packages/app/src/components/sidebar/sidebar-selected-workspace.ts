import { useMemo } from "react";
import { useSettingsSidebarWorkspace } from "@/navigation/settings-presentation/sidebar-workspace";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { parseHostWorkspaceRouteFromPathname } from "@/utils/host-routes";

/**
 * Single source for the sidebar's selected workspace.
 *
 * When the current route has a workspace, that workspace wins; when the route has no workspace
 * (such as during a compact Settings visit opened from the sidebar), falls back to the visit's
 * originating workspace.
 */
export function useSidebarSelectedWorkspace(): ActiveWorkspaceSelection | null {
  const routeWorkspace = useActiveWorkspaceSelection();
  const settingsSidebarWorkspace = useSettingsSidebarWorkspace();
  return routeWorkspace ?? settingsSidebarWorkspace;
}

/**
 * Whether project-mode sidebar rows should highlight the selected workspace.
 *
 * Mirrors `useSidebarSelectedWorkspace` while keeping cold root mounts (`/` with route params)
 * unhighlighted until the host workspace route itself is active.
 */
export function useSidebarWorkspaceHighlightEnabled(pathname: string | null | undefined): boolean {
  const isWorkspaceRoute = useMemo(
    () => Boolean(pathname && parseHostWorkspaceRouteFromPathname(pathname)),
    [pathname],
  );
  const settingsSidebarWorkspace = useSettingsSidebarWorkspace();
  return isWorkspaceRoute || settingsSidebarWorkspace !== null;
}
