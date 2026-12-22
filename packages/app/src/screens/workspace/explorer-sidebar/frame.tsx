import { shouldMountExplorerContent } from "@/mobile-panels/model";
import { isNative } from "@/constants/platform";
import { usePanelStore } from "@/stores/panel-store";
import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  FileExplorerCloseGestureContext,
  useCloseFileExplorerGesture,
} from "@/mobile-panels/gestures";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import {
  useGetIsWorkspaceSwitchActive,
  useSubscribeToWorkspaceSwitchActivity,
} from "@/mobile-panels/switch-cover";
import { MobilePanelOverlay } from "@/mobile-panels/presentation";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { resolveExplorerSidebarWidth } from "@/components/explorer-sidebar-layout";
import { useEdgeResize } from "@/components/resize-handle";
import { HEADER_TOP_PADDING_MOBILE } from "@/constants/layout";
import { useTrailingRegionLayout } from "@/shell-layout/provider";
import { ResizableDockFrame } from "@/shell-layout/resizable-dock-frame";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import type { ExplorerFrameProps } from "./frame-props";
import { scheduleExplorerIdleMount } from "./idle-mount";

function ExplorerFrameBase({
  children,
  surfaceColor,
  isWorkspaceActive,
  persistenceKey,
}: ExplorerFrameProps) {
  const trailing = useTrailingRegionLayout();
  const containerWidth = trailing.containerWidth;
  const overlay = trailing.placement === "overlay";
  const dockOpen = trailing.placement === "dock";
  const settledOpen = useIsMobilePanelActive("file-explorer");
  const getIsSwitchActive = useGetIsWorkspaceSwitchActive();
  const subscribeSwitchActivity = useSubscribeToWorkspaceSwitchActivity();
  const requested = usePanelStore((state) => state.mobilePanel.target === "file-explorer");
  // Each workspace's content gets its own idle mount, also in a frame rebound to the next one.
  // Never subscribe ExplorerFrameBase to switch state; defer imperatively so hidden Explorer
  // work does not compete with cold chat mount during a switch.
  const [previewReadyFor, setPreviewReadyFor] = useState<string | null>(null);
  const previewReady = previewReadyFor === persistenceKey;
  useEffect(() => {
    if (!isNative || !overlay || previewReady) return;
    return scheduleExplorerIdleMount({
      isSwitchActive: getIsSwitchActive,
      subscribeSwitch: subscribeSwitchActivity,
      requestIdle: (callback) => requestIdleCallback(callback),
      cancelIdle: (handle) => cancelIdleCallback(handle),
      onReady: () => setPreviewReadyFor(persistenceKey),
    });
  }, [overlay, previewReady, persistenceKey, getIsSwitchActive, subscribeSwitchActivity]);
  const active = isWorkspaceActive && (overlay ? settledOpen : dockOpen);
  const resizeEnabled = isWorkspaceActive && dockOpen;
  const { gesture, gestureRef } = useCloseFileExplorerGesture(isWorkspaceActive && overlay);
  const resize = useWorkspaceLayoutStore((state) => state.resizeExplorerSidebar);
  const resolvedWidth = trailing.width;
  const onResize = useCallback(
    (width: number) => {
      if (width === resolvedWidth) return;
      resize(persistenceKey, width);
    },
    [persistenceKey, resize, resolvedWidth],
  );
  const minWidth = trailing.minWidth;
  const clampExplorerWidth = useCallback(
    (requestedWidth: number) => {
      "worklet";
      return resolveExplorerSidebarWidth({ requestedWidth, containerWidth, minWidth });
    },
    [containerWidth, minWidth],
  );
  const explorerResize = useEdgeResize({
    edge: "left",
    width: resolvedWidth,
    enabled: resizeEnabled,
    clampWidth: clampExplorerWidth,
    onResize,
  });
  // Native draws under the system bars. An overlay covers the screen, so the whole panel clears
  // the insets; docked, only the content clears the top one and the divider runs the full height.
  const { insets } = trailing;
  const overlayPadding = useMemo(
    () =>
      isNative && overlay
        ? {
            paddingTop: insets.top + HEADER_TOP_PADDING_MOBILE,
            paddingLeft: insets.left,
            paddingRight: insets.right,
          }
        : null,
    [insets.left, insets.right, insets.top, overlay],
  );
  const contentStyle = useMemo(
    () => [styles.content, isNative && !overlay ? { paddingTop: insets.top } : null],
    [insets.top, overlay],
  );
  return (
    <RetainedPanelActivity active={active}>
      <FileExplorerCloseGestureContext value={gestureRef}>
        <MobilePanelOverlay
          panel="file-explorer"
          closeGesture={gesture}
          presentation={overlay ? "overlay" : "dock"}
          dockVisible={dockOpen}
          panelStyle={[{ backgroundColor: surfaceColor }, overlayPadding]}
        >
          <ResizableDockFrame
            docked={!overlay}
            resize={explorerResize}
            resizeHandleTestID="workspace-explorer-sidebar-resize-handle"
            divider={dockOpen}
          >
            <View style={contentStyle}>
              {shouldMountExplorerContent({
                defer: isNative && overlay,
                requested,
                previewReady,
              }) && children}
            </View>
          </ResizableDockFrame>
        </MobilePanelOverlay>
      </FileExplorerCloseGestureContext>
    </RetainedPanelActivity>
  );
}
export const ExplorerFrame = withUnistyles(ExplorerFrameBase, (theme) => ({
  surfaceColor: theme.colors.surfaceSidebar,
}));
const styles = StyleSheet.create({
  content: { flex: 1, minHeight: 0 },
});
