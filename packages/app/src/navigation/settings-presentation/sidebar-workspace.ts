import { useIsCompactFormFactor } from "@/constants/layout";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { LeftSidebarPresentation } from "@/stores/panel-store";
import { usePathname } from "expo-router";
import { useStore } from "zustand";
import { selectSettingsSidebarWorkspace } from "./model";
import { settingsPresentation as selection } from "./session";

function isSettingsPathname(pathname: string | null | undefined): boolean {
  return pathname === "/settings" || Boolean(pathname?.startsWith("/settings/"));
}

export function resolveSettingsSidebarPresentation(input: {
  presentation: LeftSidebarPresentation;
  hasSidebarVisit: boolean;
  pathname: string | null | undefined;
  isCompact: boolean;
}): LeftSidebarPresentation {
  if (input.isCompact && input.hasSidebarVisit && isSettingsPathname(input.pathname)) {
    return "suspended";
  }
  return input.presentation;
}

export function useSettingsSidebarPresentation(
  presentation: LeftSidebarPresentation,
): LeftSidebarPresentation {
  const hasSidebarVisit = useStore(selection.store, (state) => state.sidebarReturn !== null);
  const pathname = usePathname();
  const compact = useIsCompactFormFactor();
  return resolveSettingsSidebarPresentation({
    presentation,
    hasSidebarVisit,
    pathname,
    isCompact: compact,
  });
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
  return (
    input.presentation === "overlay" ||
    (input.presentation === "suspended" && input.pathname === "/settings")
  );
}

export function useHasSettingsSidebarVisit(): boolean {
  return useStore(selection.store, (state) => state.sidebarReturn !== null);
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
