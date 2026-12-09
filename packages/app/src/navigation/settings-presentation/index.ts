import { useIsCompactFormFactor } from "@/constants/layout";
<<<<<<< HEAD
import { useSettledMobilePanel } from "@/mobile-panels/settled-panel";
import { usePanelStore } from "@/stores/panel-store";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
=======
import { usePanelStore } from "@/stores/panel-store";
import { useCallback, useLayoutEffect, useRef } from "react";
>>>>>>> b8e2f5b789 (fix(app): address Phase 2 shell layout review findings)
import { ScrollView, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { usePathname, useRootNavigationState } from "expo-router";
import { useIsFocused, useNavigation, type ParamListBase } from "expo-router/react-navigation";
import type { NativeStackNavigationProp } from "expo-router/native-stack";
import { isWeb } from "@/constants/platform";
import { useStore } from "zustand";
import {
  navigateToWorkspace,
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { requestSettingsSidebarClose, settingsPresentation as selection } from "./session";
import {
  attachSettingsNativeTransitions,
  attachSettingsRootBackGuard,
  presentSettingsWebContent,
} from "./content-presentation";
export {
  resolveSettingsSidebarGesturesEnabled,
  useHasSettingsSidebarVisit,
  useSettingsSidebarPresentation,
  useSettingsSidebarWorkspace,
} from "./sidebar-workspace";

function presentSettingsContent(): void {
  if (selection.presentContent()) {
    usePanelStore.getState().showMobileAgent();
  }
}

function navigateToOriginWorkspace(destination: ActiveWorkspaceSelection): void {
  navigateToWorkspace({
    serverId: destination.serverId,
    workspaceId: destination.workspaceId,
    surface: "sidebar",
  });
}

// Mount once above the sibling Settings routes so replacements and Back share
// one visit, and leaving Settings gives the next workspace entry a fresh default.
export function useSettingsRouteEntry(): void {
  const pathname = usePathname();
  const isCompact = useIsCompactFormFactor();
  const navigationState = useRootNavigationState();
  const routeKey = navigationState?.routes[navigationState.index]?.key;
  const workspace = useLastWorkspaceSelection();
  const isWorkspaceHydrated = useIsLastWorkspaceSelectionHydrated();
  const workspaceServerId = workspace?.serverId ?? null;
  const settledPanel = useSettledMobilePanel();

  useLayoutEffect(() => {
    const destination = selection.syncSettledPanel(settledPanel);
    if (destination) {
      navigateToWorkspace({
        serverId: destination.serverId,
        workspaceId: destination.workspaceId,
        surface: "sidebar",
      });
    }
  }, [settledPanel]);

  useLayoutEffect(() => {
    if (isWorkspaceHydrated && routeKey) {
      if (!isCompact) selection.clearSidebarReturn();
      const action = selection.enterRoute({ key: routeKey, pathname }, workspaceServerId);
      if (action === "discard") {
        usePanelStore.getState().showMobileAgent();
      } else if (action === "restore") {
        // An uncoordinated return already removed Settings, so snap the sidebar over the
        // workspace before paint instead of sliding it in across an uncovered workspace frame.
        usePanelStore.getState().snapMobileAgentList();
      }
    }
  }, [pathname, routeKey, workspaceServerId, isWorkspaceHydrated, isCompact]);
}

export function useSettingsHostSelection(): string | null {
  return useStore(selection.store, (state) => state.selectedServerId);
}

export function useSettingsSidebarSuspension(): { suspended: boolean; visible: boolean } {
  const hasSidebarVisit = useStore(selection.store, (state) => state.sidebarReturn !== null);
  const pathname = usePathname();
  const compact = useIsCompactFormFactor();
  if (compact && hasSidebarVisit && (pathname === "/settings" || pathname.startsWith("/settings/"))) {
    return { suspended: true, visible: true };
  }
  return { suspended: false, visible: false };
}

// Native layout precedes screen appearance; start sliding the sidebar away once the native
// navigator begins presenting Settings, and slide it back in over the root before removal.
export function useSettingsContentPresented(isRoot = false) {
  const focused = useIsFocused();
  const isCompact = useIsCompactFormFactor();
  const navigation = useNavigation<NativeStackNavigationProp<ParamListBase>>();

  useLayoutEffect(() => {
    return attachSettingsNativeTransitions({
      isWebPlatform: isWeb,
      navigation,
      onPresent: presentSettingsContent,
    });
  }, [navigation]);

  useEffect(() => {
    return attachSettingsRootBackGuard({
      isWebPlatform: isWeb,
      isRoot,
      isCompact,
      navigation,
      onRequestClose: requestSettingsSidebarClose,
      onNavigateToWorkspace: navigateToOriginWorkspace,
    });
  }, [isCompact, isRoot, navigation]);

  return useCallback(() => {
    presentSettingsWebContent({
      isWebPlatform: isWeb,
      focused,
      onPresent: presentSettingsContent,
    });
  }, [focused]);
}

export const selectSettingsHost = selection.selectHost;

// Sibling routes remount the wide sidebar. Only the current mount owns its
// offset: RN Web can deliver its final scroll callback after unmount.
export function useSettingsSidebarScroll(enabled: boolean) {
  const ref = useRef<ScrollView>(null);
  const owner = useRef<ReturnType<typeof selection.attachSidebar> | null>(null);
  const restore = useCallback(() => {
    if (owner.current) ref.current?.scrollTo({ y: owner.current.offset, animated: false });
  }, []);
  useLayoutEffect(() => {
    if (!enabled) return;
    const sidebar = selection.attachSidebar();
    owner.current = sidebar;
    restore();
    return () => {
      sidebar.detach();
      owner.current = null;
    };
  }, [enabled, restore]);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    owner.current?.remember(event.nativeEvent.contentOffset.y);
  }, []);
  return { ref, onScroll, onContentSizeChange: restore, scrollEventThrottle: 16 };
}
