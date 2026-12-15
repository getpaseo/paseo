import { shouldMountExplorerContent } from "@/mobile-panels/model";
import { isNative } from "@/constants/platform";
import { usePanelStore } from "@/stores/panel-store";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import {
  FileExplorerCloseGestureContext,
  useCloseFileExplorerGesture,
} from "@/mobile-panels/gestures";
import { useIsMobilePanelActive } from "@/mobile-panels/provider";
import { MobilePanelOverlay } from "@/mobile-panels/presentation";
import { RetainedPanelActivity } from "@/components/retained-panel";
import { useTrailingRegionLayout } from "@/shell-layout/provider";
import { ResizableDockFrame } from "@/shell-layout/resizable-dock-frame";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { useExplorerGeometry } from "./geometry";
import type { ExplorerFrameProps } from "./frame-props";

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
  const requested = usePanelStore((state) => state.mobilePanel.target === "file-explorer");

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
  const geometry = useExplorerGeometry({
    width: resolvedWidth,
    minWidth: trailing.minWidth,
    containerWidth,
    insets: trailing.insets,
    overlay,
    resizeEnabled,
    onResize,
  });
  return (
    <RetainedPanelActivity active={active}>
      <FileExplorerCloseGestureContext value={gestureRef}>
        <MobilePanelOverlay
          panel="file-explorer"
          closeGesture={gesture}
          presentation={overlay ? "overlay" : "dock"}
          dockVisible={dockOpen}
          panelStyle={[{ backgroundColor: surfaceColor }, geometry.panelStyle]}
        >
          <ResizableDockFrame
            width={geometry.dockWidth}
            docked={!overlay}
            dragging={geometry.dragging}
            dragWidth={geometry.dragWidth}
          >
            <View style={styles.content}>
              {resizeEnabled ? geometry.resizeHandle : null}
              <ExplorerContent
                persistenceKey={persistenceKey}
                defer={isNative && overlay}
                requested={requested}
              >
                {children}
              </ExplorerContent>
            </View>
          </ResizableDockFrame>
        </MobilePanelOverlay>
      </FileExplorerCloseGestureContext>
    </RetainedPanelActivity>
  );
}
interface ExplorerContentProps {
  defer: boolean;
  requested: boolean;
  children: ReactNode;
}

// Keep Fabric's gesture and resize roots stationary. Only the tree and its
// permission to mount in the background belong to the previous workspace.
export function ExplorerContent({
  persistenceKey,
  ...props
}: ExplorerContentProps & { persistenceKey: string }) {
  return <ExplorerPreview key={persistenceKey} {...props} />;
}
function ExplorerPreview({ defer, requested, children }: ExplorerContentProps) {
  const [previewReady, setPreviewReady] = useState(false);
  useEffect(() => {
    if (!defer || previewReady) return;
    const task = requestIdleCallback(() => setPreviewReady(true));
    return () => cancelIdleCallback(task);
  }, [defer, previewReady]);
  return shouldMountExplorerContent({ defer, requested, previewReady }) ? children : null;
}

export const ExplorerFrame = withUnistyles(ExplorerFrameBase, (theme) => ({
  surfaceColor: theme.colors.surfaceSidebar,
}));
const styles = StyleSheet.create({
  content: { flex: 1, minHeight: 0 },
});
