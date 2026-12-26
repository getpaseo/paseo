import { memo, type ReactNode, useCallback } from "react";
import { View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { useOpenFileExplorerGesture } from "@/mobile-panels/gestures";
import {
  useGetCurrentRouteLocation,
  useRouteLocationSelector,
  type RouteLocation,
} from "@/navigation/route-location";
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

function selectNullWorkspaceRef(): null {
  return null;
}

function selectActiveWorkspaceRef(location: RouteLocation) {
  return location.activeWorkspaceRef;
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
 *   never hijack horizontal swipes.
 */
export function useWorkspaceExplorerGestureEnabled(enabled: boolean): boolean {
  const activeWorkspace = useRouteLocationSelector(
    enabled ? selectActiveWorkspaceRef : selectNullWorkspaceRef,
  );
  const selectExists = useCallback(
    (state: Parameters<typeof selectWorkspaceExists>[0]) =>
      activeWorkspace
        ? selectWorkspaceExists(state, activeWorkspace.serverId, activeWorkspace.workspaceId)
        : false,
    [activeWorkspace],
  );
  return useSessionStore(enabled && activeWorkspace ? selectExists : selectAlwaysFalse);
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
