import { useIsWorkspaceRoute } from "@/navigation/route-location";
import { useSettingsSidebarWorkspace } from "@/navigation/settings-presentation/sidebar-workspace";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";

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
 * cold root mounts unhighlighted until a workspace route or compact Settings origin is active.
 */
export function resolveSidebarWorkspaceHighlightEnabled(input: {
  isWorkspaceRoute: boolean;
  settingsSidebarWorkspace: ActiveWorkspaceSelection | null;
}): boolean {
  return input.isWorkspaceRoute || input.settingsSidebarWorkspace !== null;
}

export function useSidebarWorkspaceHighlightEnabled(): boolean {
  const isWorkspaceRoute = useIsWorkspaceRoute();
  const settingsSidebarWorkspace = useSettingsSidebarWorkspace();
  return resolveSidebarWorkspaceHighlightEnabled({
    isWorkspaceRoute,
    settingsSidebarWorkspace,
  });
}
