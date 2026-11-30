import { useCallback, useRef, useState } from "react";
import { View, type PointerEvent as RNPointerEvent } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { MAX_AGENT_RAIL_WIDTH, MIN_AGENT_RAIL_WIDTH } from "@/hooks/use-settings";

export interface WorkspaceAgentRailResizeHandleProps {
  width: number;
  onPreviewWidth: (width: number) => void;
  onCommitWidth: (width: number) => void;
  testID?: string;
}

export function clampAgentRailWidth(value: number): number {
  return Math.min(MAX_AGENT_RAIL_WIDTH, Math.max(MIN_AGENT_RAIL_WIDTH, Math.round(value)));
}

interface DragState {
  startX: number;
  startWidth: number;
  currentWidth: number;
}

/** Drags the divider between the agent rail and the pane content to change the rail's width. */
export function WorkspaceAgentRailResizeHandle({
  width,
  onPreviewWidth,
  onCommitWidth,
  testID = "workspace-agent-rail-resize-handle",
}: WorkspaceAgentRailResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<DragState | null>(null);
  const previousCursorRef = useRef<string>("");

  const handlePointerDown = useCallback(
    (event: RNPointerEvent) => {
      const element = event.currentTarget as unknown as HTMLElement | null;
      if (!element) {
        return;
      }
      const captureElement = element;
      const pointerId = event.nativeEvent.pointerId;
      dragRef.current = {
        startX: event.nativeEvent.clientX,
        startWidth: width,
        currentWidth: width,
      };
      setDragging(true);
      previousCursorRef.current = document.body.style.cursor;
      document.body.style.cursor = "col-resize";
      captureElement.setPointerCapture?.(pointerId);
      event.preventDefault();
      event.stopPropagation();

      function cleanup() {
        dragRef.current = null;
        setDragging(false);
        document.body.style.cursor = previousCursorRef.current;
        if (captureElement.hasPointerCapture?.(pointerId)) {
          captureElement.releasePointerCapture(pointerId);
        }
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerUp);
      }

      function handlePointerMove(moveEvent: PointerEvent) {
        if (moveEvent.pointerId !== pointerId) {
          return;
        }
        const state = dragRef.current;
        if (!state) {
          return;
        }
        moveEvent.preventDefault();
        const next = clampAgentRailWidth(state.startWidth + (moveEvent.clientX - state.startX));
        state.currentWidth = next;
        onPreviewWidth(next);
      }

      function handlePointerUp(upEvent: PointerEvent) {
        if (upEvent.pointerId !== pointerId) {
          return;
        }
        const state = dragRef.current;
        if (state) {
          onCommitWidth(state.currentWidth);
        }
        cleanup();
      }

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerUp);
    },
    [onCommitWidth, onPreviewWidth, width],
  );

  return (
    <View
      role="separator"
      aria-orientation="vertical"
      testID={testID}
      onPointerDown={handlePointerDown}
      style={styles.handle}
    >
      <View pointerEvents="none" style={[styles.line, dragging && styles.lineActive]} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  handle: {
    flexShrink: 0,
    width: 7,
    alignSelf: "stretch",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 10,
    ...({ cursor: "col-resize", touchAction: "none" } as object),
  },
  line: {
    width: 1,
    alignSelf: "stretch",
    backgroundColor: theme.colors.border,
  },
  lineActive: {
    backgroundColor: theme.colors.accent,
  },
}));
