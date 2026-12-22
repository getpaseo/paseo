import { useIsCompactFormFactor } from "@/constants/layout";
import { useHosts } from "@/runtime/host-runtime";
import { usePanelStore } from "@/stores/panel-store";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { ScrollView, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { useIsFocused, useNavigation, type ParamListBase } from "expo-router/react-navigation";
import type { NativeStackNavigationProp } from "expo-router/native-stack";
import { isWeb } from "@/constants/platform";
import { useRouteLocationSelector, type RouteLocation } from "@/navigation/route-location";
import { useStore } from "zustand";
import {
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceServerId,
} from "@/stores/navigation-active-workspace-store";
import { settingsPresentation as selection } from "./session";
import {
  attachSettingsNativeTransitions,
  attachSettingsRootBackGuard,
  presentSettingsWebContent,
} from "./content-presentation";
export {
  getSettingsSidebarWorkspace,
  isSettingsPathname,
  resolveSettingsSidebarGesturesEnabled,
  useSettingsSidebarWorkspace,
} from "./sidebar-workspace";

function presentSettingsContent(): void {
  if (selection.presentContent()) {
    usePanelStore.getState().showMobileAgent();
  }
}

function isMobileSidebarOpen(): boolean {
  return usePanelStore.getState().mobilePanel.target === "agent-list";
}

function openMobileSidebar(): void {
  usePanelStore.getState().showMobileAgentList();
}

interface ActiveSettingsRouteEntry {
  readonly key: string;
  readonly pathname: string;
}

function selectActiveSettingsRouteEntry(location: RouteLocation): ActiveSettingsRouteEntry | null {
  if (!location.isSettingsRoute || !location.rootRouteKey) return null;
  return { key: location.rootRouteKey, pathname: location.pathname };
}

function areActiveSettingsRouteEntriesEqual(
  a: ActiveSettingsRouteEntry | null,
  b: ActiveSettingsRouteEntry | null,
): boolean {
  return a?.key === b?.key && a?.pathname === b?.pathname;
}

function selectHasRootRoute(location: RouteLocation): boolean {
  return location.rootRouteKey !== null;
}

// Mount once above the sibling Settings routes so replacements and Back share
// one visit, and leaving Settings gives the next workspace entry a fresh default.
export function useSettingsRouteEntry(): void {
  const settingsEntry = useRouteLocationSelector(
    selectActiveSettingsRouteEntry,
    areActiveSettingsRouteEntriesEqual,
  );
  const hasRootRoute = useRouteLocationSelector(selectHasRootRoute);
  const isCompact = useIsCompactFormFactor();
  const workspaceServerId = useLastWorkspaceServerId();
  const isWorkspaceHydrated = useIsLastWorkspaceSelectionHydrated();

  useLayoutEffect(() => {
    if (!isWorkspaceHydrated || !hasRootRoute) return;
    if (!isCompact) selection.clearSidebarVisit();
    selection.enterRoute(settingsEntry, workspaceServerId);
  }, [settingsEntry, hasRootRoute, workspaceServerId, isWorkspaceHydrated, isCompact]);
}

export function useSettingsHostSelection(): string | null {
  return useStore(selection.store, (state) => state.selectedServerId);
}

// Native layout precedes screen appearance; start sliding the sidebar away once the native
// navigator begins presenting Settings, and open it over the root on hardware Back.
export function useSettingsContentPresented(isRoot = false) {
  const focused = useIsFocused();
  const isCompact = useIsCompactFormFactor();
  const canOpenSidebar = useHosts().length > 0;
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
      canOpenSidebar,
      navigation,
      isSidebarOpen: isMobileSidebarOpen,
      onOpenSidebar: openMobileSidebar,
    });
  }, [canOpenSidebar, isCompact, isRoot, navigation]);

  return useCallback(() => {
    presentSettingsWebContent({
      isWebPlatform: isWeb,
      focused,
      onPresent: presentSettingsContent,
    });
  }, [focused]);
}

export const selectSettingsHost = selection.selectHost;

/** The text in the settings search. Lasts until Settings is left. */
export function useSettingsSearchQuery(): string {
  return useStore(selection.store, (state) => state.searchQuery);
}

export const setSettingsSearchQuery = selection.setSearchQuery;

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
