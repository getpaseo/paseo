import { useIsCompactFormFactor } from "@/constants/layout";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { LeftSidebarPresentation } from "@/stores/panel-store";
import { usePathname } from "expo-router";
import { useStore } from "zustand";
import { selectSettingsSidebarWorkspace } from "./model";
import { settingsPresentation as selection } from "./session";

export function isSettingsPathname(pathname: string | null | undefined): boolean {
  return pathname === "/settings" || Boolean(pathname?.startsWith("/settings/"));
}

export function resolveSettingsSidebarWorkspace(input: {
  workspace: ActiveWorkspaceSelection | null;
  pathname: string | null | undefined;
  isCompact: boolean;
}): ActiveWorkspaceSelection | null {
  if (input.isCompact && isSettingsPathname(input.pathname)) {
    return input.workspace;
  }
  return null;
}

export function resolveSettingsSidebarGesturesEnabled(input: {
  presentation: LeftSidebarPresentation;
  pathname: string | null | undefined;
}): boolean {
  if (input.presentation !== "overlay") {
    return false;
  }
  if (isSettingsPathname(input.pathname)) {
    return input.pathname === "/settings";
  }
  return true;
}

export function useSettingsSidebarWorkspace(): ActiveWorkspaceSelection | null {
  const workspace = useStore(selection.store, selectSettingsSidebarWorkspace);
  const pathname = usePathname();
  const compact = useIsCompactFormFactor();
  return resolveSettingsSidebarWorkspace({
    workspace,
    pathname,
    isCompact: compact,
  });
}
