import { useCallback, useState } from "react";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { useStableEvent } from "@/hooks/use-stable-event";
import type { ResizeEdge } from "./geometry";
import type { ResizeDrag } from "./handle";
import { useAxisResizeDrag } from "./use-axis-resize-drag";

export interface EdgeResizeInput {
  /** The side of the panel that moves. */
  edge: ResizeEdge;
  /** The panel's settled width. */
  width: number;
  enabled: boolean;
  /** The width a requested width turns into under the current limits. Must be a worklet. */
  clampWidth: (requestedWidth: number) => number;
  /** Called once, when a drag ends on a width that differs. */
  onResize: (width: number) => void;
}

export interface EdgeResize {
  edge: ResizeEdge;
  /** The settled width, which the panel draws while no drag owns it. */
  width: number;
  enabled: boolean;
  drag: ResizeDrag;
  /** The handle is held, whether or not the pointer has moved far enough to resize. */
  pressed: boolean;
  /** A drag owns the width: draw `dragWidth` instead of the settled width. */
  dragging: boolean;
  dragWidth: SharedValue<number>;
}

interface SettledEdgeDrag {
  draggedWidth: number;
  startWidth: number;
}

/**
 * Dragging one edge of a panel. React stays idle while the pointer moves: the live width is a
 * shared value, and the settled width is reported when the drag ends.
 *
 * A drag owns the panel until the settled width changes under it or resizing is disabled; after
 * that it shows nothing and writes nothing. Disabling also lets go of a held handle. Limits are
 * applied on every move and again at release, so one that changes mid-drag binds the written width.
 */
export function useEdgeResize({
  edge,
  width,
  enabled,
  clampWidth,
  onResize,
}: EdgeResizeInput): EdgeResize {
  const dragWidth = useSharedValue(width);
  /** The settled width the current drag started from. */
  const baseWidth = useSharedValue(width);
  const [draggedFrom, setDraggedFrom] = useState<number | null>(null);
  // Disabling removes the handle, and with it the gesture that would have reported the release.
  if (!enabled && draggedFrom !== null) {
    setDraggedFrom(null);
  }
  const dragging = draggedFrom === width;

  // Dragging right widens a panel by its right edge and narrows one by its left edge.
  const growth = edge === "right" ? 1 : -1;

  const onDragStart = useCallback(() => {
    "worklet";
    baseWidth.value = width;
    dragWidth.value = width;
    return true;
  }, [baseWidth, dragWidth, width]);

  const onDragMove = useCallback(
    (deltaPx: number) => {
      "worklet";
      dragWidth.value = clampWidth(baseWidth.value + growth * deltaPx);
    },
    [baseWidth, clampWidth, dragWidth, growth],
  );

  const onDragEnd = useCallback((): SettledEdgeDrag => {
    "worklet";
    return { draggedWidth: dragWidth.value, startWidth: baseWidth.value };
  }, [baseWidth, dragWidth]);

  // Stable, so a release reads the latest limits and settled width even when the gesture's
  // callbacks were built by an earlier render.
  const commit = useStableEvent(
    ({ draggedWidth, startWidth }: SettledEdgeDrag, success: boolean) => {
      const nextWidth = clampWidth(draggedWidth);
      if (success && startWidth === width && nextWidth !== width) onResize(nextWidth);
      setDraggedFrom(null);
    },
  );

  const handleActiveChange = useCallback(
    (active: boolean) => {
      setDraggedFrom(active ? width : null);
    },
    [width],
  );

  const axisDrag = useAxisResizeDrag({
    axis: "horizontal",
    enabled,
    onDragStart,
    onDragMove,
    onDragEnd,
    onCommit: commit,
    onActiveChange: handleActiveChange,
  });

  return {
    edge,
    width,
    enabled,
    drag: axisDrag.drag,
    pressed: axisDrag.pressed,
    dragging,
    dragWidth,
  };
}
