import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { View, type PointerEvent as RNPointerEvent, type ViewStyle } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { StyleSheet, useUnistyles } from "react-native-unistyles";
import {
  resolveResizeHandleCursor,
  resolveResizeHandleInteraction,
  startResizeHandleDrag,
  type ResizeHandleDrag,
} from "@/components/resize-handle-drag";
import { isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import {
  SIDEBAR_RESIZE_ACTIVATION_OFFSET,
  SIDEBAR_RESIZE_FAIL_OFFSET,
} from "@/components/sidebar-resize-handle-layout";
import { getOverlayRoot } from "@/lib/overlay-root";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";

export interface ResizeHandleProps {
  testID?: string;
  direction: "horizontal" | "vertical";
  hitAreaAlignment?: "center" | "end";
  groupId: string;
  index: number;
  sizes: number[];
  /** Read when a drag starts, so a container that resizes continuously needs no React state. */
  readContainerSize: () => number;
  onPreviewResizeSplit: (groupId: string, sizes: number[]) => void;
  onResizeSplit: (groupId: string, sizes: number[]) => void;
}

interface PointerState {
  containerSize: number;
  pointerStart: number;
  drag: ResizeHandleDrag;
}

// A browser page paints above the app root and takes the presses over it, so the wider hit area
// moves to the overlay plane: above browser surfaces, below menus.
function overlayHitAreaStyle(
  bounds: DOMRect,
  direction: ResizeHandleProps["direction"],
  hitAreaAlignment: NonNullable<ResizeHandleProps["hitAreaAlignment"]>,
) {
  const vertical = direction === "horizontal";
  // Keep the same side as the in-row hit area: centred on the line, or flush to its trailing edge.
  const leading = hitAreaAlignment === "end" ? 0 : -5;
  // Measured on every bounds change: keep it in the inline lane so a moving divider restyles
  // only this element instead of churning rules in the shared stylesheet.
  return inlineUnistylesStyle({
    position: "absolute",
    left: vertical ? bounds.left + leading : bounds.left,
    top: vertical ? bounds.top : bounds.top + leading,
    width: vertical ? 10 : bounds.width,
    height: vertical ? bounds.height : 10,
    zIndex: 0,
    touchAction: "none",
    pointerEvents: "auto",
    cursor: resolveResizeHandleCursor(direction),
  }) as unknown as ViewStyle;
}

function resetWindowHorizontalScroll() {
  // Clamp any browser scroll introduced while dragging past the viewport edge.
  if (window.scrollX === 0) {
    return;
  }
  window.scrollTo(0, window.scrollY);
}

export function ResizeHandle({
  testID,
  direction,
  hitAreaAlignment = "center",
  groupId,
  index,
  sizes,
  readContainerSize,
  onPreviewResizeSplit,
  onResizeSplit,
}: ResizeHandleProps) {
  const { theme } = useUnistyles();
  const { finePointer } = usePointerCapabilities();
  const interaction = resolveResizeHandleInteraction({ finePointer, isWeb });
  const trackOverlayHitArea = isWeb && interaction === "web-pointer";
  const [handleAnchor, setHandleAnchor] = useState<HTMLElement | null>(null);
  const [handleBounds, setHandleBounds] = useState<DOMRect | null>(null);
  // Panes resize without resizing their divider: the flex lives in an animated style, so follow
  // every sibling box instead of only this one-pixel element.
  const handleAnchorRef = useRef<HTMLElement | null>(null);
  const setHandleAnchorRef = useCallback((node: HTMLElement | null) => {
    handleAnchorRef.current = node;
    setHandleAnchor(node);
  }, []);
  const dragActiveRef = useRef(false);
  const measureHandleBounds = useCallback((force = false) => {
    // Mid-drag the pointer is captured, so the hit area may lag the divider until release:
    // remeasuring on every preview move would restyle it per frame for no benefit.
    if (!force && dragActiveRef.current) return;
    const anchor = handleAnchorRef.current;
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();
    setHandleBounds((previous) =>
      previous &&
      previous.left === rect.left &&
      previous.top === rect.top &&
      previous.width === rect.width &&
      previous.height === rect.height
        ? previous
        : rect,
    );
  }, []);
  useLayoutEffect(() => {
    if (!trackOverlayHitArea || !handleAnchor) return;
    const observer = new ResizeObserver(() => measureHandleBounds());
    observer.observe(document.documentElement);
    for (const node of handleAnchor.parentElement?.children ?? []) observer.observe(node);
    measureHandleBounds();
    return () => observer.disconnect();
  }, [trackOverlayHitArea, handleAnchor, measureHandleBounds]);
  // Some callers move the divider by resizing an ancestor through React (a dock width change)
  // while this element, its siblings, the window and the container all stay put, so the sibling
  // observer never fires. Remeasure after such a render commits — but not mid-drag, where the
  // pointer is already captured and remeasuring on every preview move only churns styles.
  const overlayHitArea =
    trackOverlayHitArea && handleBounds
      ? overlayHitAreaStyle(handleBounds, direction, hitAreaAlignment)
      : null;
  const pointerStatesRef = useRef(new Map<number, PointerState>());
  const touchStateRef = useRef<PointerState | null>(null);
  const cursorBeforeDragRef = useRef<string | null>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [active, setActive] = useState(false);
  const [dragging, setDragging] = useState(false);
  const highlighted = active || dragging;
  useLayoutEffect(() => {
    if (trackOverlayHitArea && !dragging) measureHandleBounds();
  });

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
      dragActiveRef.current = true;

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

      if (pointerStatesRef.current.size === 1) {
        cursorBeforeDragRef.current = document.body.style.cursor;
      }
      document.body.style.cursor = resolveResizeHandleCursor(direction);
      event.preventDefault();
      event.stopPropagation();
      const pointerCaptureElement = hitAreaElement;
      pointerCaptureElement.setPointerCapture?.(pointerId);
      resetWindowHorizontalScroll();

      function cleanup() {
        pointerStatesRef.current.delete(pointerId);
        if (pointerStatesRef.current.size === 0) {
          dragActiveRef.current = false;
          measureHandleBounds(true);
        }
        setDragging(pointerStatesRef.current.size > 0);
        if (pointerStatesRef.current.size === 0) {
          document.body.style.cursor = cursorBeforeDragRef.current ?? "";
          cursorBeforeDragRef.current = null;
        }
        if (pointerCaptureElement.hasPointerCapture?.(pointerId)) {
          pointerCaptureElement.releasePointerCapture(pointerId);
        }
        resetWindowHorizontalScroll();
        window.removeEventListener("pointermove", handlePointerMove);
        window.removeEventListener("pointerup", handlePointerUp);
        window.removeEventListener("pointercancel", handlePointerUp);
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
        resetWindowHorizontalScroll();
        const pointerCurrent = direction === "horizontal" ? moveEvent.clientX : moveEvent.clientY;
        const deltaRatio =
          (pointerCurrent - pointerState.pointerStart) / pointerState.containerSize;

        pointerState.drag.move(deltaRatio);
      }

      function handlePointerUp(upEvent: PointerEvent) {
        if (upEvent.pointerId !== pointerId) {
          return;
        }

        pointerStatesRef.current.get(pointerId)?.drag.finish();
        cleanup();
      }

      window.addEventListener("pointermove", handlePointerMove);
      window.addEventListener("pointerup", handlePointerUp);
      window.addEventListener("pointercancel", handlePointerUp);
    },
    [
      direction,
      groupId,
      index,
      measureHandleBounds,
      onPreviewResizeSplit,
      onResizeSplit,
      readContainerSize,
      sizes,
    ],
  );

  const touchGesture = useMemo(() => {
    const gesture = Gesture.Pan()
      .runOnJS(true)
      .onBegin((event) => {
        setDragging(true);
        dragActiveRef.current = true;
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
        dragActiveRef.current = false;
        measureHandleBounds(true);
        setDragging(false);
      });

    return direction === "horizontal"
      ? gesture
          .activeOffsetX([-SIDEBAR_RESIZE_ACTIVATION_OFFSET, SIDEBAR_RESIZE_ACTIVATION_OFFSET])
          .failOffsetY([-SIDEBAR_RESIZE_FAIL_OFFSET, SIDEBAR_RESIZE_FAIL_OFFSET])
      : gesture
          .activeOffsetY([-SIDEBAR_RESIZE_ACTIVATION_OFFSET, SIDEBAR_RESIZE_ACTIVATION_OFFSET])
          .failOffsetX([-SIDEBAR_RESIZE_FAIL_OFFSET, SIDEBAR_RESIZE_FAIL_OFFSET]);
  }, [
    direction,
    groupId,
    index,
    measureHandleBounds,
    onPreviewResizeSplit,
    onResizeSplit,
    readContainerSize,
    sizes,
  ]);

  const handlePointerEnter = useCallback(() => {
    hoverTimerRef.current = setTimeout(() => {
      setActive(true);
    }, 150);
  }, []);

  const handlePointerLeave = useCallback(() => {
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setActive(false);
  }, []);

  const handleStyle = useMemo(
    () => [
      styles.handle,
      direction === "horizontal" ? styles.handleHorizontal : styles.handleVertical,
      { backgroundColor: theme.colors.border },
    ],
    [direction, theme.colors.border],
  );
  const highlightStyle = useMemo(
    () => [
      styles.highlight,
      direction === "horizontal" ? styles.highlightHorizontal : styles.highlightVertical,
      { backgroundColor: theme.colors.accent },
    ],
    [direction, theme.colors.accent],
  );
  const hitAreaStyle = useMemo(
    () => [
      styles.hitArea,
      direction === "horizontal" ? styles.hitAreaHorizontal : styles.hitAreaVertical,
      {
        ...(direction === "horizontal"
          ? { left: hitAreaAlignment === "end" ? 0 : -5 }
          : { top: hitAreaAlignment === "end" ? 0 : -5 }),
        cursor: resolveResizeHandleCursor(direction),
        ...(isWeb ? { touchAction: "none" } : {}),
      } as object,
    ],
    [direction, hitAreaAlignment],
  );
  const touchHitAreaStyle = useMemo(
    () => [
      styles.touchHitArea,
      direction === "horizontal" ? styles.touchHitAreaHorizontal : styles.touchHitAreaVertical,
      {
        ...(direction === "horizontal"
          ? { left: hitAreaAlignment === "end" ? 0 : -12 }
          : { top: hitAreaAlignment === "end" ? 0 : -12 }),
        touchAction: "none",
      } as object,
    ],
    [direction, hitAreaAlignment],
  );
  const touchGripStyle = useMemo(
    () => [
      styles.touchGrip,
      direction === "horizontal" ? styles.touchGripHorizontal : styles.touchGripVertical,
      highlighted ? styles.touchGripVisible : styles.touchGripHidden,
      { backgroundColor: theme.colors.foreground },
    ],
    [direction, highlighted, theme.colors.foreground],
  );

  const ariaOrientation = direction === "horizontal" ? "vertical" : "horizontal";
  const separatorTestID = testID ? `${testID}-separator` : undefined;
  const separatorHitArea =
    interaction === "web-pointer" ? (
      <View
        role="separator"
        testID={separatorTestID}
        aria-orientation={ariaOrientation}
        style={overlayHitArea ?? hitAreaStyle}
        onPointerDown={handlePointerDown}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
      />
    ) : (
      <GestureDetector gesture={touchGesture}>
        <View
          role="separator"
          testID={separatorTestID}
          aria-orientation={ariaOrientation}
          collapsable={false}
          style={interaction === "native-pointer" ? hitAreaStyle : touchHitAreaStyle}
          onPointerEnter={interaction === "native-pointer" ? handlePointerEnter : undefined}
          onPointerLeave={interaction === "native-pointer" ? handlePointerLeave : undefined}
        >
          {interaction === "touch" ? <View pointerEvents="none" style={touchGripStyle} /> : null}
        </View>
      </GestureDetector>
    );

  return (
    <View ref={setHandleAnchorRef as never} style={handleStyle} testID={testID}>
      {highlighted && (
        <View
          pointerEvents="none"
          style={highlightStyle}
          testID={testID ? `${testID}-highlight` : undefined}
        />
      )}
      {overlayHitArea ? createPortal(separatorHitArea, getOverlayRoot()) : separatorHitArea}
    </View>
  );
}

const styles = StyleSheet.create((_theme) => ({
  handle: {
    position: "relative",
    flexShrink: 0,
    zIndex: 10,
  },
  handleHorizontal: {
    width: 1,
    alignSelf: "stretch",
  },
  handleVertical: {
    height: 1,
    width: "100%",
  },
  highlight: {
    position: "absolute",
    zIndex: 5,
  },
  highlightHorizontal: {
    top: 0,
    bottom: 0,
    width: 3,
    left: -1,
  },
  highlightVertical: {
    left: 0,
    right: 0,
    height: 3,
    top: -1,
  },
  hitArea: {
    position: "absolute",
    zIndex: 10,
  },
  hitAreaHorizontal: {
    top: 0,
    bottom: 0,
    width: 10,
  },
  hitAreaVertical: {
    left: 0,
    right: 0,
    height: 10,
  },
  touchHitArea: {
    position: "absolute",
    zIndex: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  touchHitAreaHorizontal: {
    top: "50%",
    width: 24,
    height: 88,
    transform: [{ translateY: -44 }],
  },
  touchHitAreaVertical: {
    left: "50%",
    width: 88,
    height: 24,
    transform: [{ translateX: -44 }],
  },
  touchGrip: {
    borderRadius: 2,
  },
  touchGripHorizontal: {
    width: 4,
    height: 36,
  },
  touchGripVertical: {
    width: 36,
    height: 4,
  },
  touchGripHidden: {
    opacity: 0.12,
  },
  touchGripVisible: {
    opacity: 0.3,
  },
}));
