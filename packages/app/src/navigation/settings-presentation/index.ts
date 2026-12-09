import { useIsCompactFormFactor } from "@/constants/layout";
import { useSettledMobilePanel } from "@/mobile-panels/provider";
import { usePanelStore, type LeftSidebarPresentation } from "@/stores/panel-store";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { ScrollView, type NativeScrollEvent, type NativeSyntheticEvent } from "react-native";
import { usePathname, useRootNavigationState, useNavigation } from "expo-router";
import { useIsFocused, type ParamListBase } from "expo-router/react-navigation";
import type { NativeStackNavigationProp } from "expo-router/native-stack";
import { isWeb } from "@/constants/platform";
import { useStore } from "zustand";
import {
  navigateToWorkspace,
  useIsLastWorkspaceSelectionHydrated,
  useLastWorkspaceSelection,
} from "@/stores/navigation-active-workspace-store";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { selectSettingsSidebarWorkspace } from "./model";
import { requestSettingsSidebarClose, settingsPresentation as selection } from "./session";

function presentSettingsContent(): void {
  if (selection.presentContent()) {
    usePanelStore.getState().showMobileAgent();
  }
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
        usePanelStore.getState().showMobileAgentList();
      }
    }
  }, [pathname, routeKey, workspaceServerId, isWorkspaceHydrated, isCompact]);
}

export function useSettingsHostSelection(): string | null {
  return useStore(selection.store, (state) => state.selectedServerId);
}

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

// Native layout precedes screen appearance; start sliding the sidebar away once the native
// navigator begins presenting Settings, and slide it back in over the root before removal.
export function useSettingsContentPresented(isRoot = false) {
  const focused = useIsFocused();
  const isCompact = useIsCompactFormFactor();
  const navigation = useNavigation<NativeStackNavigationProp<ParamListBase>>();

  useLayoutEffect(() => {
    if (isWeb) return;
    const onPresent = ({ data }: { data: { closing: boolean } }) => {
      if (!data.closing) presentSettingsContent();
    };
    const unsubscribeStart = navigation.addListener("transitionStart", onPresent);
    const unsubscribeEnd = navigation.addListener("transitionEnd", onPresent);
    return () => {
      unsubscribeStart();
      unsubscribeEnd();
    };
  }, [navigation]);

  useEffect(() => {
    if (isWeb || !isRoot || !isCompact) return;
    return navigation.addListener("beforeRemove", (event) => {
      if (event.data.action.type !== "GO_BACK" && event.data.action.type !== "POP") {
        return;
      }
      const close = requestSettingsSidebarClose();
      if (close.kind === "none") return;
      event.preventDefault();
      if (close.kind === "complete") {
        navigateToWorkspace({
          serverId: close.destination.serverId,
          workspaceId: close.destination.workspaceId,
          surface: "sidebar",
        });
      }
    });
  }, [isCompact, isRoot, navigation]);

  return useCallback(() => {
    if (isWeb && focused) presentSettingsContent();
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
