import { type ReactNode, useCallback } from "react";
import { View } from "react-native";
import { GestureDetector } from "react-native-gesture-handler";
import { useOpenFileExplorerGesture } from "@/mobile-panels/gestures";
import { useGetCurrentRouteLocation, useIsWorkspaceRoute } from "@/navigation/route-location";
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

function CompactExplorerOpenGestureSurface({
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
}

export function WorkspaceExplorerOpenGesture({
  children,
  enabled,
}: {
  children: ReactNode;
  enabled: boolean;
}) {
  const hasActiveWorkspace = useIsWorkspaceRoute();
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
    <CompactExplorerOpenGestureSurface
      enabled={enabled && hasActiveWorkspace}
      onOpenExplorer={handleOpen}
    >
      {children}
    </CompactExplorerOpenGestureSurface>
  );
}
const styles = { fill: { flex: 1 } };
