import { memo, type ReactNode, useCallback, useSyncExternalStore } from "react";
import { View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { useOpenFileExplorerGesture } from "@/mobile-panels/gestures";
import { useGetCurrentRouteLocation, useRouteLocationStore } from "@/navigation/route-location";
import { useSessionStore } from "@/stores/session-store";
import { selectWorkspaceExists } from "@/stores/session-store-hooks/selectors";
import { showExplorerSidebar } from "@/workspace-tabs/explorer-sidebar";
import { isWeb } from "@/constants/platform";

interface CompactExplorerOpenGestureSurfaceProps {
  children: ReactNode;
  enabled: boolean;
  onOpenExplorer: () => void;
}

const COMPACT_WEB_GESTURE_TOUCH_ACTION = isWeb ? "auto" : "pan-y";

const CompactExplorerOpenGestureSurface = memo(function CompactExplorerOpenGestureSurface({
  children,
  enabled,
  onOpenExplorer,
}: CompactExplorerOpenGestureSurfaceProps) {
  const explorerOpenGesture = useOpenFileExplorerGesture({
    enabled,
    onOpen: onOpenExplorer,
  });

  return (
    <GestureDetector gesture={explorerOpenGesture} touchAction={COMPACT_WEB_GESTURE_TOUCH_ACTION}>
      <View style={styles.fill}>{children}</View>
    </GestureDetector>
  );
});

function noopUnsubscribe(): void {}

function noopSubscribe(): () => void {
  return noopUnsubscribe;
}

function selectAlwaysFalse(): boolean {
  return false;
}

/**
 * Narrow boolean gate for the compact left-swipe explorer open gesture.
 *
 * - On wide/desktop (`enabled === false`), returns `false` with 0 re-renders on route or session
 *   changes.
 * - On compact (`enabled === true`), enables the pan gesture only when the active workspace route
 *   resolves to a live workspace descriptor, so archived, missing, unreachable, or loading routes
 *   never hijack horizontal swipes. Combining both stores into one boolean snapshot avoids
 *   re-rendering on every live-to-live workspace switch when the gate stays `true`.
 */
export function useWorkspaceExplorerGestureEnabled(enabled: boolean): boolean {
  const routeStore = useRouteLocationStore();
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const unsubscribeRoute = routeStore.subscribe(onStoreChange);
      const unsubscribeSession = useSessionStore.subscribe(onStoreChange);
      return () => {
        unsubscribeRoute();
        unsubscribeSession();
      };
    },
    [routeStore],
  );
  const getSnapshot = useCallback(() => {
    const activeWorkspace = routeStore.getSnapshot().activeWorkspaceRef;
    if (!activeWorkspace) return false;
    return selectWorkspaceExists(
      useSessionStore.getState(),
      activeWorkspace.serverId,
      activeWorkspace.workspaceId,
    );
  }, [routeStore]);

  return useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? getSnapshot : selectAlwaysFalse,
    selectAlwaysFalse,
  );
}

export function WorkspaceExplorerOpenGesture({
  children,
  enabled,
}: {
  children: ReactNode;
  enabled: boolean;
}) {
  const gestureEnabled = useWorkspaceExplorerGestureEnabled(enabled);
  const getRouteLocation = useGetCurrentRouteLocation();
  const handleOpen = useCallback(() => {
    const selection = getRouteLocation().activeWorkspaceRef;
    if (!selection) return;
    if (
      !selectWorkspaceExists(useSessionStore.getState(), selection.serverId, selection.workspaceId)
    ) {
      return;
    }
    showExplorerSidebar({
      isCompact: true,
      workspaceKey: selection.key,
    });
  }, [getRouteLocation]);
  return (
    <CompactExplorerOpenGestureSurface enabled={gestureEnabled} onOpenExplorer={handleOpen}>
      {children}
    </CompactExplorerOpenGestureSurface>
  );
}
const styles = { fill: { flex: 1 } };
