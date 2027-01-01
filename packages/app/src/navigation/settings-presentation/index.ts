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
import { settingsPresentation as selection } from "./session";
import {
  attachSettingsNativeTransitions,
  attachSettingsRootBackGuard,
  presentSettingsWebContent,
} from "./content-presentation";
export { useSettingsRailHost, type SettingsRailHost } from "./rail-host";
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

function selectSettingsPathname(location: RouteLocation): string | null {
  return location.isSettingsRoute ? location.pathname : null;
}

function selectHasRootRoute(location: RouteLocation): boolean {
  return location.rootRouteKey !== null;
}

// Mount once above the sibling Settings routes so replacements and Back share one visit.
export function useSettingsRouteEntry(): void {
  const settingsPathname = useRouteLocationSelector(selectSettingsPathname);
  const hasRootRoute = useRouteLocationSelector(selectHasRootRoute);
  const isCompact = useIsCompactFormFactor();

  useLayoutEffect(() => {
    if (!hasRootRoute) return;
    if (!isCompact) selection.clearSidebarVisit();
    selection.enterRoute(settingsPathname);
  }, [settingsPathname, hasRootRoute, isCompact]);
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

/** How far down everything that scrolls the list starts, or null until both are laid out. */
function listStart(content: View | null, list: View | null): number | null {
  const contentBounds = content?.getBoundingClientRect();
  const listBounds = list?.getBoundingClientRect();
  if (!contentBounds?.height || !listBounds) return null;
  return listBounds.top - contentBounds.top;
}

/**
 * Keeps one scrolling part of Settings where the user left it. `openItem` names the item whose page
 * is open beside it: a list first shown that way scrolls to the row handed to `revealRow`.
 *
 * A list under a title that changes size hands over `contentRef`, around all that scrolls, and
 * `listRef`, around the list alone. Its rows then stay put when the title changes.
 */
export function useSettingsScrollPosition(
  key: string,
  enabled: boolean,
  openItem: string | null = null,
) {
  const focused = useIsFocused();
  const ref = useRef<ScrollView>(null);
  const contentRef = useRef<View>(null);
  const listRef = useRef<View>(null);
  const owner = useRef<ReturnType<typeof selection.attachScroll> | null>(null);
  const selectedRow = useRef<View | null>(null);
  const restore = useCallback(() => {
    const position = owner.current;
    if (!position) return;
    const start = listStart(contentRef.current, listRef.current);
    if (start !== null) position.startsAt(start);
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
  // The list was drawn again, this many times as tall. Its top row stays its top row.
  const rescale = useCallback(
    (ratio: number) => {
      const position = owner.current;
      if (!position?.isPlaced) return;
      position.scrolled(position.offset * ratio);
      restore();
    },
    [restore],
  );
  const scroll = { ref, onScroll, onContentSizeChange: restore, scrollEventThrottle: 16 };
  return { scroll, contentRef, listRef, revealRow, rescale };
}

/** Keeps a list's search query across route transitions inside Settings. */
export function useSettingsSearch(key: string) {
  const query = useStore(selection.store, (state) => state.searches[key] ?? "");
  const setQuery = useCallback((text: string) => selection.rememberSearch(key, text), [key]);
  return [query, setQuery] as const;
}
