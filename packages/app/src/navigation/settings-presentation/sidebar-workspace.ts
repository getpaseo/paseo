import { useIsCompactFormFactor } from "@/constants/layout";
import { useIsSettingsRoute } from "@/navigation/route-location";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { LeftSidebarPresentation } from "@/stores/panel-store";
import { isSettingsPathname } from "@/utils/host-routes";
import { useStore } from "zustand";
import { selectSettingsSidebarWorkspace } from "./model";
import { settingsPresentation as selection } from "./session";

export { isSettingsPathname };

export function resolveSettingsSidebarWorkspace(input: {
  workspace: ActiveWorkspaceSelection | null;
  isSettingsRoute: boolean;
  isCompact: boolean;
}): ActiveWorkspaceSelection | null {
  if (input.isCompact && input.isSettingsRoute) {
    return input.workspace;
  }
  return null;
}

export function resolveSettingsSidebarGesturesEnabled(input: {
  presentation: LeftSidebarPresentation;
  isSettingsRoute: boolean;
  isSettingsRoot: boolean;
}): boolean {
  if (input.presentation !== "overlay") {
    return false;
  }
  if (input.isSettingsRoute) {
    return input.isSettingsRoot;
  }
  return true;
}

export function getSettingsSidebarWorkspace(input: {
  isSettingsRoute: boolean;
  isCompact: boolean;
}): ActiveWorkspaceSelection | null {
  return resolveSettingsSidebarWorkspace({
    workspace: selection.getSidebarWorkspace(),
    isSettingsRoute: input.isSettingsRoute,
    isCompact: input.isCompact,
  });
}

export function useSettingsSidebarWorkspace(): ActiveWorkspaceSelection | null {
  const workspace = useStore(selection.store, selectSettingsSidebarWorkspace);
  const isSettingsRoute = useIsSettingsRoute();
  const compact = useIsCompactFormFactor();
  return resolveSettingsSidebarWorkspace({
    workspace,
    isSettingsRoute,
    isCompact: compact,
  });
}
