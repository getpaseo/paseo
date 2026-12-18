import { useMemo } from "react";
import { useSettingsSidebarWorkspace } from "@/navigation/settings-presentation/sidebar-workspace";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { parseHostWorkspaceRouteFromPathname } from "@/utils/host-routes";

/**
 * Resolves the sidebar's selected workspace: the route's active workspace wins, and when the route
 * has no workspace (such as during a compact Settings visit opened from the sidebar) it falls back
 * to the visit's originating workspace.
 */
export function resolveSidebarSelectedWorkspace(input: {
  routeWorkspace: ActiveWorkspaceSelection | null;
  settingsSidebarWorkspace: ActiveWorkspaceSelection | null;
}): ActiveWorkspaceSelection | null {
  return input.routeWorkspace ?? input.settingsSidebarWorkspace;
}

export function useSidebarSelectedWorkspace(): ActiveWorkspaceSelection | null {
  const routeWorkspace = useActiveWorkspaceSelection();
  const settingsSidebarWorkspace = useSettingsSidebarWorkspace();
  return resolveSidebarSelectedWorkspace({ routeWorkspace, settingsSidebarWorkspace });
}

/**
 * Resolves whether project-mode sidebar rows should highlight the selected workspace while keeping
 * cold root mounts (`/` with route params) unhighlighted until a workspace route is active.
 */
export function resolveSidebarWorkspaceHighlightEnabled(input: {
  pathname: string | null | undefined;
  settingsSidebarWorkspace: ActiveWorkspaceSelection | null;
}): boolean {
  const isWorkspaceRoute = Boolean(
    input.pathname && parseHostWorkspaceRouteFromPathname(input.pathname),
  );
  return isWorkspaceRoute || input.settingsSidebarWorkspace !== null;
}

export function useSidebarWorkspaceHighlightEnabled(pathname: string | null | undefined): boolean {
  const settingsSidebarWorkspace = useSettingsSidebarWorkspace();
  return useMemo(
    () => resolveSidebarWorkspaceHighlightEnabled({ pathname, settingsSidebarWorkspace }),
    [pathname, settingsSidebarWorkspace],
  );
}
