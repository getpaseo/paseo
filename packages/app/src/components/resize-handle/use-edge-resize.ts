import { useCallback, useMemo, useState } from "react";
import { Gesture, type GestureType } from "react-native-gesture-handler";
import { useSharedValue, type SharedValue } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { RESIZE_ACTIVATION_OFFSET, RESIZE_FAIL_OFFSET, type ResizeEdge } from "./geometry";

export interface EdgeResizeInput {
  /** The side of the panel that moves. */
  edge: ResizeEdge;
  /** The panel's settled width. */
  width: number;
  enabled: boolean;
  /** The width a requested width turns into. Must be a worklet, and stable while its limits are. */
  clampWidth: (requestedWidth: number) => number;
  /** Called once, when a drag ends on a width that differs. */
  onResize: (width: number) => void;
}

export interface EdgeResize {
  edge: ResizeEdge;
  enabled: boolean;
  gesture: GestureType;
  /** The handle is held, whether or not the pointer has moved far enough to resize. */
  pressed: boolean;
  /** A drag owns the width: draw `dragWidth` instead of the settled width. */
  dragging: boolean;
  dragWidth: SharedValue<number>;
}

/**
 * Dragging one edge of a panel. React stays idle while the pointer moves: the live width is a
 * shared value, and the settled width is reported when the drag ends.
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
  const [pressed, setPressed] = useState(false);
  // The limits the drag started under. A width or limit that changes mid-drag ends its ownership.
  const [session, setSession] = useState<Pick<EdgeResizeInput, "width" | "clampWidth"> | null>(
    null,
  );
  const dragging = enabled && session?.width === width && session.clampWidth === clampWidth;

  const press = useCallback(() => setPressed(true), []);
  const start = useCallback(() => setSession({ width, clampWidth }), [clampWidth, width]);
  const commit = useCallback(
    (nextWidth: number, success: boolean) => {
      if (success && nextWidth !== width) onResize(nextWidth);
      setSession(null);
    },
    [onResize, width],
  );
  const release = useCallback(() => {
    setPressed(false);
    setSession(null);
  }, []);

  const gesture = useMemo(() => {
    // Dragging right widens a panel by its right edge and narrows one by its left edge.
    const growth = edge === "right" ? 1 : -1;
    // Measured from the press, so the edge stays under the pointer: Gesture Handler resets web
    // translation when the pan activates.
    const follow = (event: { absoluteX: number }) => {
      "worklet";
      dragWidth.value = clampWidth(width + growth * (event.absoluteX - pressX.value));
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
          follow(event);
          scheduleOnRN(start);
        })
        .onUpdate(follow)
        .onEnd((_event, success) => {
          scheduleOnRN(commit, dragWidth.value, success);
        })
        .onFinalize(() => {
          scheduleOnRN(release);
        })
    );
  }, [clampWidth, commit, dragWidth, edge, enabled, press, pressX, release, start, width]);

  return { edge, enabled, gesture, pressed, dragging, dragWidth };
}
