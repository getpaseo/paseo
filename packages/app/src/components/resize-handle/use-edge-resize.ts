import { useCallback, useMemo, useState } from "react";
import { Gesture } from "react-native-gesture-handler";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { useStableEvent } from "@/hooks/use-stable-event";
import type { ResizeDrag } from "./handle";
import { RESIZE_ACTIVATION_OFFSET, RESIZE_FAIL_OFFSET, type ResizeEdge } from "./geometry";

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

/**
 * Dragging one edge of a panel. React stays idle while the pointer moves: the live width is a
 * shared value, and the settled width is reported when the drag ends.
 *
 * A drag owns the panel until the settled width changes under it or resizing is disabled; after
 * that it shows nothing and writes nothing. Disabling also lets go of a held handle. Limits are applied on every move and again at release,
 * so one that changes mid-drag binds the written width.
 */
export function useEdgeResize({
  edge,
  width,
  enabled,
  clampWidth,
  onResize,
}: EdgeResizeInput): EdgeResize {
  const dragWidth = useSharedValue(width);
  const pressX = useSharedValue(0);
  /** The settled width the current drag started from. */
  const baseWidth = useSharedValue(width);
  const [pressed, setPressed] = useState(false);
  const [draggedFrom, setDraggedFrom] = useState<number | null>(null);
  // Disabling removes the handle, and with it the gesture that would have reported the release.
  if (!enabled && (pressed || draggedFrom !== null)) {
    setPressed(false);
    setDraggedFrom(null);
  }
  const dragging = draggedFrom === width;

  const press = useCallback(() => setPressed(true), []);
  // Stable, so a release reads the latest limits and settled width even when the gesture's
  // callbacks were built by an earlier render.
  const commit = useStableEvent((draggedWidth: number, startWidth: number, success: boolean) => {
    const nextWidth = clampWidth(draggedWidth);
    if (success && startWidth === width && nextWidth !== width) onResize(nextWidth);
    setDraggedFrom(null);
  });
  const release = useCallback(() => {
    setPressed(false);
    setDraggedFrom(null);
  }, []);

  const gesture = useMemo(() => {
    // Dragging right widens a panel by its right edge and narrows one by its left edge.
    const growth = edge === "right" ? 1 : -1;
    // Measured from the press, so the edge stays under the pointer: Gesture Handler resets web
    // translation when the pan activates.
    const follow = (event: { absoluteX: number }) => {
      "worklet";
      dragWidth.value = clampWidth(baseWidth.value + growth * (event.absoluteX - pressX.value));
    };
    return (
      Gesture.Pan()
        .enabled(enabled)
        .hitSlop({ left: 8, right: 8, top: 0, bottom: 0 })
        .onBegin((event) => {
          pressX.value = event.absoluteX;
          scheduleOnRN(press);
        })
        // Movement across the handle only, so a finger dragging down the touch grip scrolls the
        // panel instead of resizing.
        .activeOffsetX([-RESIZE_ACTIVATION_OFFSET, RESIZE_ACTIVATION_OFFSET])
        .failOffsetY([-RESIZE_FAIL_OFFSET, RESIZE_FAIL_OFFSET])
        .onStart((event) => {
          baseWidth.value = width;
          follow(event);
          scheduleOnRN(setDraggedFrom, width);
        })
        .onUpdate(follow)
        .onEnd((_event, success) => {
          scheduleOnRN(commit, dragWidth.value, baseWidth.value, success);
        })
        .onFinalize(() => {
          scheduleOnRN(release);
        })
    );
  }, [baseWidth, clampWidth, commit, dragWidth, edge, enabled, press, pressX, release, width]);
  const drag = useMemo(() => ({ gesture }), [gesture]);

  return { edge, width, enabled, drag, pressed, dragging, dragWidth };
}
