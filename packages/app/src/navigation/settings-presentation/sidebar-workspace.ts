import { useIsCompactFormFactor } from "@/constants/layout";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { LeftSidebarPresentation } from "@/stores/panel-store";
import { usePathname } from "expo-router";
import { useStore } from "zustand";
import { selectSettingsSidebarWorkspace } from "./model";
import { settingsPresentation as selection } from "./session";

export function useSettingsSidebarPresentation(
  presentation: LeftSidebarPresentation,
): LeftSidebarPresentation {
  const hasSidebarVisit = useStore(selection.store, (state) => state.sidebarReturn !== null);
  const pathname = usePathname();
  const compact = useIsCompactFormFactor();
  if (
    compact &&
    hasSidebarVisit &&
    (pathname === "/settings" || pathname.startsWith("/settings/"))
  ) {
    return "suspended";
  }
  return presentation;
}

export function useSettingsSidebarWorkspace(): ActiveWorkspaceSelection | null {
  const workspace = useStore(selection.store, selectSettingsSidebarWorkspace);
  const pathname = usePathname();
  const compact = useIsCompactFormFactor();
  if (compact && (pathname === "/settings" || pathname.startsWith("/settings/"))) {
    return workspace;
  }
  return null;
}
