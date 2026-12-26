import { useIsCompactFormFactor } from "@/constants/layout";
import { useHosts } from "@/runtime/host-runtime";
import { usePanelStore } from "@/stores/panel-store";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import {
  ScrollView,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type View,
} from "react-native";
import { useIsFocused, useNavigation, type ParamListBase } from "expo-router/react-navigation";
import type { NativeStackNavigationProp } from "expo-router/native-stack";
import { getScrollOffsetToRevealItem } from "@/components/ui/scroll-reveal";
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

/** Where a list still at its top must scroll for `row` to show, or null until both are laid out. */
function offsetToShow(list: ScrollView | null, row: View | null): number | null {
  const viewport = list?.getNativeScrollRef()?.getBoundingClientRect();
  const bounds = row?.getBoundingClientRect();
  if (!viewport?.height || !bounds?.height) return null;
  return getScrollOffsetToRevealItem({
    currentOffset: 0,
    viewportHeight: viewport.height,
    itemTop: bounds.top - viewport.top,
    itemHeight: bounds.height,
  });
}

/**
 * Keeps one scrolling part of Settings where the user left it. `openItem` names the item whose page
 * is open beside it: a list first shown that way scrolls to the row handed to `revealRow`.
 */
export function useSettingsScrollPosition(
  key: string,
  enabled: boolean,
  openItem: string | null = null,
) {
  const focused = useIsFocused();
  const ref = useRef<ScrollView>(null);
  const owner = useRef<ReturnType<typeof selection.attachScroll> | null>(null);
  const selectedRow = useRef<View | null>(null);
  const restore = useCallback(() => {
    const position = owner.current;
    if (!position) return;
    if (!position.isPlaced) {
      const offset = offsetToShow(ref.current, selectedRow.current);
      if (offset === null) return;
      position.reveal(offset);
    }
    ref.current?.scrollTo({ y: position.offset, animated: false });
  }, []);
  useLayoutEffect(() => {
    if (!enabled || !focused) return;
    const position = selection.attachScroll(key, openItem);
    owner.current = position;
    restore();
    return () => {
      position.detach();
      owner.current = null;
    };
  }, [enabled, focused, key, openItem, restore]);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    owner.current?.scrolled(event.nativeEvent.contentOffset.y);
  }, []);
  // A row that arrives after the list is shown is revealed before it paints.
  const revealRow = useCallback(
    (row: View | null) => {
      selectedRow.current = row;
      if (row && owner.current?.isPlaced === false) restore();
    },
    [restore],
  );
  const scroll = { ref, onScroll, onContentSizeChange: restore, scrollEventThrottle: 16 };
  return { scroll, revealRow };
}

/** Keeps a list's search query across route transitions inside Settings. */
export function useSettingsSearch(key: string) {
  const query = useStore(selection.store, (state) => state.searches[key] ?? "");
  const setQuery = useCallback((text: string) => selection.rememberSearch(key, text), [key]);
  return [query, setQuery] as const;
}
