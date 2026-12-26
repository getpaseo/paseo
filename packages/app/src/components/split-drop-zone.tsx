import { useCallback, useId, useState } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { DropZone, type DragPayload, type DropContext } from "@/dnd";
import { useRetainedPanelActive } from "./retained-panel";
import {
  resolveSplitDropPosition,
  type SplitDropZoneHover,
  type SplitDropZonePosition,
} from "./split-drop-position";
import { SplitDropPreview } from "./split-drop-preview";
import { useWorkspaceTabDrag, type WorkspaceTabPayload } from "./workspace-tab-drag-context";

export type { SplitDropZoneHover };

export interface SplitDropZoneProps {
  paneId: string;
}

export function SplitDropZone({ paneId }: SplitDropZoneProps) {
  const instanceId = useId();
  const panelActive = useRetainedPanelActive();
  const tabDrag = useWorkspaceTabDrag();
  const [hoverPosition, setHoverPosition] = useState<SplitDropZonePosition | null>(null);
  const [anchor, setAnchor] = useState<View | null>(null);

  const accepts = useCallback(
    (payload: DragPayload): payload is WorkspaceTabPayload =>
      payload.kind === "workspace-tab" &&
      Boolean(tabDrag?.canDropTabInPane(payload, paneId, "split-pane")),
    [paneId, tabDrag],
  );

  const updateHover = useCallback((ctx: DropContext<WorkspaceTabPayload>) => {
    const { targetRect, localPoint } = ctx;
    if (targetRect.width <= 0 || targetRect.height <= 0) {
      setHoverPosition(null);
      return;
    }
    setHoverPosition(
      resolveSplitDropPosition({
        width: targetRect.width,
        height: targetRect.height,
        x: localPoint.x,
        y: localPoint.y,
      }),
    );
  }, []);

  const handleLeave = useCallback(() => {
    setHoverPosition(null);
  }, []);

  const handleDrop = useCallback(
    (ctx: DropContext<WorkspaceTabPayload>) => {
      setHoverPosition(null);
      const { targetRect, localPoint, payload } = ctx;
      if (!tabDrag || targetRect.width <= 0 || targetRect.height <= 0) {
        return;
      }
      const position = resolveSplitDropPosition({
        width: targetRect.width,
        height: targetRect.height,
        x: localPoint.x,
        y: localPoint.y,
      });
      tabDrag.dropTabOnSplitPane(payload, paneId, position);
    },
    [paneId, tabDrag],
  );

  return (
    <DropZone
      id={`split-pane-drop:${paneId}:${instanceId}`}
      accepts={accepts}
      disabled={!tabDrag || !tabDrag.allowCrossPane || !panelActive}
      onEnter={updateHover}
      onMove={updateHover}
      onLeave={handleLeave}
      onDrop={handleDrop}
      style={styles.overlay}
      testID={`split-drop-zone-${paneId}`}
    >
      <View ref={setAnchor} style={styles.anchor}>
        {hoverPosition ? <SplitDropPreview anchor={anchor} position={hoverPosition} /> : null}
      </View>
    </DropZone>
  );
}

const styles = StyleSheet.create(() => ({
  overlay: {
    ...StyleSheet.absoluteFill,
    zIndex: 40,
    pointerEvents: "none",
  },
  anchor: {
    ...StyleSheet.absoluteFill,
    pointerEvents: "none",
  },
}));
