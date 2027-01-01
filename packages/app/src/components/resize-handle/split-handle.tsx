import { useCallback, useMemo, useRef, useState } from "react";
import { View, type PointerEvent as RNPointerEvent } from "react-native";
import { Gesture } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { RESIZE_ACTIVATION_OFFSET, RESIZE_FAIL_OFFSET } from "./geometry";
import { ResizeHandle } from "./handle";
import {
  resolveResizeHandleInteraction,
  startResizeHandleDrag,
  type ResizeHandleDrag,
} from "./split-drag";
import { computeEvenPairSizes } from "./split-sizes";

export interface SplitResizeHandleProps {
  testID?: string;
  direction: "horizontal" | "vertical";
  groupId: string;
  index: number;
  sizes: number[];
  /** Read when a drag starts, so a container that resizes continuously needs no React state. */
  readContainerSize: () => number;
  onPreviewResizeSplit: (groupId: string, sizes: number[]) => void;
  onResizeSplit: (groupId: string, sizes: number[]) => void;
  /** Double-clicking or double-tapping the line gives both panes half of their combined size. */
  evenOnDoublePress?: boolean;
}

interface PointerState {
  containerSize: number;
  pointerStart: number;
  drag: ResizeHandleDrag;
}

function resetWindowHorizontalScroll() {
  // Clamp any browser scroll introduced while dragging past the viewport edge.
  if (window.scrollX === 0) {
    return;
  }
  window.scrollTo(0, window.scrollY);
}

/** The 1px line between two panes, dragged to trade size between them. */
export function SplitResizeHandle({
  testID,
  direction,
  groupId,
  index,
  sizes,
  readContainerSize,
  onPreviewResizeSplit,
  onResizeSplit,
  evenOnDoublePress = false,
}: SplitResizeHandleProps) {
  const { finePointer } = usePointerCapabilities();
  const interaction = resolveResizeHandleInteraction({ finePointer, isWeb });
  const pointerStatesRef = useRef(new Map<number, PointerState>());
  const touchStateRef = useRef<PointerState | null>(null);
  /** How far the pointer has moved during the last mouse press, in pixels. */
  const pressTravelRef = useRef(0);
  const [dragging, setDragging] = useState(false);

  const handlePointerDown = useCallback(
    (event: RNPointerEvent) => {
      const hitAreaElement = event.currentTarget as unknown as HTMLElement | null;
      if (!hitAreaElement) {
        return;
      }

      const containerSize = readContainerSize();
      if (containerSize <= 0) {
        return;
      }

      const pointerId = event.nativeEvent.pointerId;
      if (pointerStatesRef.current.has(pointerId)) {
        return;
      }

      setDragging(true);
      pressTravelRef.current = 0;

      pointerStatesRef.current.set(pointerId, {
        containerSize,
        pointerStart:
          direction === "horizontal" ? event.nativeEvent.clientX : event.nativeEvent.clientY,
        drag: startResizeHandleDrag({
          sizes,
          index,
          preview: (nextSizes) => onPreviewResizeSplit(groupId, nextSizes),
          commit: (nextSizes) => onResizeSplit(groupId, nextSizes),
        }),
      });

      event.preventDefault();
      event.stopPropagation();
      const pointerCaptureElement = hitAreaElement;
      pointerCaptureElement.setPointerCapture?.(pointerId);
      resetWindowHorizontalScroll();

      function cleanup() {
        pointerStatesRef.current.delete(pointerId);
        setDragging(pointerStatesRef.current.size > 0);
        if (pointerCaptureElement.hasPointerCapture?.(pointerId)) {
          pointerCaptureElement.releasePointerCapture(pointerId);
        }
        resetWindowHorizontalScroll();
        window.removeEventListener("scroll", handleWindowScroll);
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerUp);
      }

      function handleWindowScroll() {
        resetWindowHorizontalScroll();
      }

      function handlePointerMove(moveEvent: PointerEvent) {
        if (moveEvent.pointerId !== pointerId) {
          return;
        }

        const pointerState = pointerStatesRef.current.get(pointerId);
        if (!pointerState) {
          return;
        }

        moveEvent.preventDefault();
        const pointerCurrent = direction === "horizontal" ? moveEvent.clientX : moveEvent.clientY;
        const travel = pointerCurrent - pointerState.pointerStart;
        pressTravelRef.current = Math.max(pressTravelRef.current, Math.abs(travel));

        pointerState.drag.move(travel / pointerState.containerSize);
      }

      function handlePointerUp(upEvent: PointerEvent) {
        if (upEvent.pointerId !== pointerId) {
          return;
        }

        pointerStatesRef.current.get(pointerId)?.drag.finish();
        cleanup();
      }

      window.addEventListener("scroll", handleWindowScroll, { passive: true });
      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerUp);
    },
    [direction, groupId, index, onPreviewResizeSplit, onResizeSplit, readContainerSize, sizes],
  );

  const evenPair = useCallback(() => {
    onResizeSplit(groupId, computeEvenPairSizes(sizes, index));
  }, [groupId, index, onResizeSplit, sizes]);

  const handleClick = useCallback(
    (event: { detail: number }) => {
      // A drag that starts right after a click counts as its second click. It keeps its size.
      if (event.detail === 2 && pressTravelRef.current < RESIZE_ACTIVATION_OFFSET) evenPair();
    },
    [evenPair],
  );

  const touchGesture = useMemo(() => {
    const pan = Gesture.Pan()
      .runOnJS(true)
      .onBegin((event) => {
        setDragging(true);
        touchStateRef.current = {
          containerSize: readContainerSize(),
          pointerStart: direction === "horizontal" ? event.absoluteX : event.absoluteY,
          drag: startResizeHandleDrag({
            sizes,
            index,
            preview: (nextSizes) => onPreviewResizeSplit(groupId, nextSizes),
            commit: (nextSizes) => onResizeSplit(groupId, nextSizes),
          }),
        };
      })
      .onUpdate((event) => {
        const state = touchStateRef.current;
        if (!state || state.containerSize <= 0) return;
        // Gesture Handler resets web translation when the pan activates. Measure from
        // the initial press so the activation distance is included on every platform.
        const pointerCurrent = direction === "horizontal" ? event.absoluteX : event.absoluteY;
        state.drag.move((pointerCurrent - state.pointerStart) / state.containerSize);
      })
      .onEnd(() => touchStateRef.current?.drag.finish())
      .onFinalize(() => {
        touchStateRef.current = null;
        setDragging(false);
      });

    if (direction === "horizontal") {
      pan
        .activeOffsetX([-RESIZE_ACTIVATION_OFFSET, RESIZE_ACTIVATION_OFFSET])
        .failOffsetY([-RESIZE_FAIL_OFFSET, RESIZE_FAIL_OFFSET]);
    } else {
      pan
        .activeOffsetY([-RESIZE_ACTIVATION_OFFSET, RESIZE_ACTIVATION_OFFSET])
        .failOffsetX([-RESIZE_FAIL_OFFSET, RESIZE_FAIL_OFFSET]);
    }
    // GPUI's Gesture Handler ignores `numberOfTaps`: a tap there would fire on the first click.
    if (!evenOnDoublePress || interaction !== "touch") return pan;

    const doubleTap = Gesture.Tap()
      .runOnJS(true)
      .numberOfTaps(2)
      // Without a limit, two short swipes along the line would count as a double tap.
      .maxDistance(RESIZE_FAIL_OFFSET)
      .onEnd((_event, success) => {
        if (success) evenPair();
      });
    return Gesture.Race(pan, doubleTap);
  }, [
    direction,
    evenOnDoublePress,
    evenPair,
    groupId,
    index,
    interaction,
    onPreviewResizeSplit,
    onResizeSplit,
    readContainerSize,
    sizes,
  ]);

  const drag = useMemo(
    () =>
      interaction === "web-pointer"
        ? {
            onPointerDown: handlePointerDown,
            onClick: evenOnDoublePress ? handleClick : undefined,
          }
        : { gesture: touchGesture },
    [evenOnDoublePress, handleClick, handlePointerDown, interaction, touchGesture],
  );

  return (
    <View
      style={direction === "horizontal" ? styles.columnDivider : styles.rowDivider}
      testID={testID}
    >
      <ResizeHandle
        placement={direction === "horizontal" ? "column-divider" : "row-divider"}
        pressed={dragging}
        highlightTestID={testID && `${testID}-highlight`}
        drag={drag}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const divider = {
    position: "relative",
    flexShrink: 0,
    zIndex: 10,
    backgroundColor: theme.colors.border,
  } as const;
  return {
    columnDivider: { ...divider, width: 1, alignSelf: "stretch" },
    rowDivider: { ...divider, height: 1, width: "100%" },
  };
});
