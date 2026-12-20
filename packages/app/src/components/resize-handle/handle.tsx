import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { View, type PointerEvent as RNPointerEvent, type ViewStyle } from "react-native";
import { GestureDetector, type GestureType } from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { getOverlayRoot } from "@/lib/overlay-root";
import type { ElementBounds } from "@/lib/use-element-bounds";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import {
  resolvePointerHandleGeometry,
  resolveTouchHandleGeometry,
  type ResizeHandleGeometry,
  type ResizeHandlePlacement,
} from "./geometry";
import { resolveResizeHandleCursor } from "./split-drag";

/** How a handle is dragged: a Gesture Handler pan, or a raw DOM pointer press. */
export type ResizeDrag =
  | { gesture: GestureType; onPointerDown?: never }
  | { onPointerDown: (event: RNPointerEvent) => void; gesture?: never };

export interface ResizeHandleProps {
  placement: ResizeHandlePlacement;
  /** A drag is in progress. */
  pressed: boolean;
  /** A scrollbar runs along the edge the handle sits on, so a pointer's strip must leave it room. */
  scrollbarOnEdge?: boolean;
  testID?: string;
  /** Defaults to `${testID}-highlight`. */
  highlightTestID?: string;
  drag: ResizeDrag;
}

const HIGHLIGHT_DELAY_MS = 100;

/**
 * The grab strip of every resizable boundary. Its highlight is always in the tree and only
 * changes opacity, so hovering never creates or removes a view.
 */
export function ResizeHandle(props: ResizeHandleProps) {
  const { finePointer } = usePointerCapabilities();
  return finePointer ? <PointerHandle {...props} /> : <TouchHandle {...props} />;
}

/** True once the pointer has rested on the handle, so crossing it does not flash the line. */
function useDelayedHover() {
  const [hovered, setHovered] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = useCallback(() => {
    if (timerRef.current === null) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
  }, []);
  const onPointerEnter = useCallback(() => {
    cancel();
    timerRef.current = setTimeout(() => setHovered(true), HIGHLIGHT_DELAY_MS);
  }, [cancel]);
  const onPointerLeave = useCallback(() => {
    cancel();
    setHovered(false);
  }, [cancel]);
  useEffect(() => cancel, [cancel]);

  return { hovered, onPointerEnter, onPointerLeave };
}

/** The page keeps the resize cursor for the whole drag, however far the pointer outruns the handle. */
function useDragCursor(dragging: boolean, cursor: string) {
  useEffect(() => {
    if (!isWeb || !dragging) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = cursor;
    return () => {
      document.body.style.cursor = previous;
    };
  }, [cursor, dragging]);
}

/**
 * A browser page paints above the app root and takes the presses over it, so on web the hit
 * area moves to the overlay plane: above browser surfaces, below menus. It keeps the size it
 * has in its row and takes the place of the divider it belongs to.
 */
function overlayHitAreaBounds(
  anchor: ElementBounds,
  placement: ResizeHandlePlacement,
  { offset, thickness }: ResizeHandleGeometry,
): ElementBounds {
  const vertical = placement !== "row-divider";
  return {
    left:
      placement === "right-edge"
        ? anchor.left + anchor.width - offset - thickness
        : anchor.left + offset,
    top: placement === "row-divider" ? anchor.top + offset : anchor.top,
    width: vertical ? thickness : anchor.width,
    height: vertical ? anchor.height : thickness,
  };
}

function overlayHitAreaStyle(
  bounds: ElementBounds,
  placement: ResizeHandlePlacement,
  geometry: ResizeHandleGeometry,
  cursor: string,
) {
  // Measured on every bounds change: keep it in the inline lane so a moving divider restyles
  // only this element instead of churning rules in the shared stylesheet.
  return inlineUnistylesStyle({
    position: "absolute",
    ...overlayHitAreaBounds(bounds, placement, geometry),
    zIndex: 0,
    touchAction: "none",
    pointerEvents: "auto",
    cursor,
  }) as unknown as ViewStyle;
}

function PointerHandle({
  placement,
  pressed,
  scrollbarOnEdge,
  testID,
  highlightTestID = testID && `${testID}-highlight`,
  drag,
}: ResizeHandleProps) {
  const { hovered, onPointerEnter, onPointerLeave } = useDelayedHover();
  const geometry = resolvePointerHandleGeometry(placement, { scrollbarOnEdge });
  const { offset, thickness } = geometry;
  const axis = placement === "row-divider" ? "vertical" : "horizontal";
  const cursor = resolveResizeHandleCursor(axis);
  useDragCursor(pressed, cursor);
  // A browser page paints above the app root and takes the presses over it, so on web the hit
  // area moves to the overlay plane: above browser surfaces, below menus.
  const trackOverlayHitArea = isWeb;
  const stripRef = useRef<View>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const [anchorBounds, setAnchorBounds] = useState<ElementBounds | null>(null);
  const pressedRef = useRef(pressed);
  const placeStrip = useCallback(
    (bounds: ElementBounds) => {
      const strip = stripRef.current;
      if (!(strip instanceof HTMLElement)) return;
      const next = overlayHitAreaBounds(
        bounds,
        placement,
        resolvePointerHandleGeometry(placement, { scrollbarOnEdge }),
      );
      strip.style.left = `${next.left}px`;
      strip.style.top = `${next.top}px`;
      strip.style.width = `${next.width}px`;
      strip.style.height = `${next.height}px`;
    },
    [placement, scrollbarOnEdge],
  );
  const measureAnchorBounds = useCallback(
    (force = false) => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const next = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
      // Mid-drag the pointer is captured, so the hit area follows the divider without a React
      // commit: a drag re-renders neither the split nor the dock as it moves their sizes.
      if (pressedRef.current && !force) {
        placeStrip(next);
        return;
      }
      setAnchorBounds((previous) =>
        previous &&
        previous.left === rect.left &&
        previous.top === rect.top &&
        previous.width === rect.width &&
        previous.height === rect.height
          ? previous
          : next,
      );
    },
    [placeStrip],
  );
  useLayoutEffect(() => {
    if (!trackOverlayHitArea) return;
    const strip = stripRef.current;
    // A gesture detector wraps its child in a `display: contents` box, so the strip's offset parent is
    // the element its absolute placement resolved against, not its DOM parent.
    const anchor =
      anchorRef.current ??
      (strip instanceof HTMLElement ? (strip.offsetParent as HTMLElement | null) : null);
    if (!anchor) return;
    anchorRef.current = anchor;
    // Panes resize without resizing their divider: the flex lives in an animated style, so follow
    // every box around the divider instead of only this pointer strip.
    const observer = new ResizeObserver(() => measureAnchorBounds());
    observer.observe(document.documentElement);
    for (const node of (anchor.parentElement ?? anchor).children) observer.observe(node);
    measureAnchorBounds();
    return () => observer.disconnect();
  }, [trackOverlayHitArea, measureAnchorBounds]);
  // Some callers move the divider by resizing an ancestor through React (a dock width change)
  // while this element, its siblings, the window and the container all stay put, so the observer
  // never fires. Remeasure after such a render commits — but not mid-drag, where the pointer is
  // already captured and remeasuring into a render would commit React on every move.
  useLayoutEffect(() => {
    pressedRef.current = pressed;
    if (!trackOverlayHitArea) return;
    measureAnchorBounds(!pressed);
  });
  const overlayStyle =
    trackOverlayHitArea && anchorBounds
      ? overlayHitAreaStyle(anchorBounds, placement, geometry, cursor)
      : null;
  const hitAreaStyle = [
    styles.hitArea,
    hitAreaPosition(placement, offset, thickness),
    {
      cursor,
      ...(isWeb ? { touchAction: "none" } : null),
    } as object,
  ];

  const strip = (
    <View
      ref={stripRef}
      testID={testID}
      role="separator"
      aria-orientation={axis === "horizontal" ? "vertical" : "horizontal"}
      collapsable={false}
      style={overlayStyle ?? hitAreaStyle}
      onPointerDown={drag.onPointerDown}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
    >
      <View
        pointerEvents="none"
        testID={highlightTestID}
        style={[
          styles.line,
          linePosition(placement, offset),
          hovered || pressed ? styles.visibleLine : styles.hiddenLine,
        ]}
      />
    </View>
  );

  const handle = drag.gesture ? (
    <GestureDetector gesture={drag.gesture}>{strip}</GestureDetector>
  ) : (
    strip
  );

  return overlayStyle ? createPortal(handle, getOverlayRoot()) : handle;
}

function TouchHandle({ placement, pressed, testID, drag }: ResizeHandleProps) {
  const { offset, thickness, length } = resolveTouchHandleGeometry(placement);
  const isRow = placement === "row-divider";
  // `box-none` keeps the full-length layer out of hit-testing so only the grab target steals taps
  // from the content behind it.
  const layerStyle = [styles.touchLayer, hitAreaPosition(placement, offset, thickness)];
  const targetStyle = [
    styles.touchTarget,
    isRow ? { width: length, height: thickness } : { width: thickness, height: length },
    (isWeb ? { touchAction: "none" } : null) as object | null,
  ];
  const gripStyle = [
    styles.grip,
    isRow ? styles.rowGrip : styles.columnGrip,
    ...gripAppearance(placement, pressed),
  ];

  const target = (
    <View
      testID={testID}
      role="separator"
      aria-orientation={isRow ? "horizontal" : "vertical"}
      collapsable={false}
      style={targetStyle}
      onPointerDown={drag.onPointerDown}
    >
      <View pointerEvents="none" testID={testID && `${testID}-grip`} style={gripStyle} />
    </View>
  );

  return (
    <View pointerEvents="box-none" style={layerStyle}>
      {drag.gesture ? <GestureDetector gesture={drag.gesture}>{target}</GestureDetector> : target}
    </View>
  );
}

function hitAreaPosition(placement: ResizeHandlePlacement, offset: number, thickness: number) {
  switch (placement) {
    case "left-edge":
      return { top: 0, bottom: 0, left: offset, width: thickness };
    case "right-edge":
      return { top: 0, bottom: 0, right: offset, width: thickness };
    case "column-divider":
      return { top: 0, bottom: 0, left: offset, width: thickness };
    case "row-divider":
      return { left: 0, right: 0, top: offset, height: thickness };
  }
}

/**
 * The 1px highlight. On a panel's edge it runs beside the panel's own divider, which holds the
 * edge pixel. Between two panes it lies on the divider.
 */
function linePosition(placement: ResizeHandlePlacement, offset: number) {
  switch (placement) {
    case "left-edge":
      return { top: 0, bottom: 0, left: 1, width: 1 };
    case "right-edge":
      return { top: 0, bottom: 0, right: 1, width: 1 };
    case "column-divider":
      return { top: 0, bottom: 0, left: -offset, width: 1 };
    case "row-divider":
      return { left: 0, right: 0, top: -offset, height: 1 };
  }
}

/**
 * A divider's grip is faintly there at rest, since nothing else says two panes can be resized.
 * A panel's grip only shows while dragged, and hugs the edge it moves.
 */
function gripAppearance(placement: ResizeHandlePlacement, pressed: boolean) {
  switch (placement) {
    case "left-edge":
      return [styles.leftEdgeGrip, pressed ? styles.pressedGrip : styles.hiddenGrip];
    case "right-edge":
      return [styles.rightEdgeGrip, pressed ? styles.pressedGrip : styles.hiddenGrip];
    case "column-divider":
    case "row-divider":
      return [pressed ? styles.pressedGrip : styles.faintGrip];
  }
}

const styles = StyleSheet.create((theme) => ({
  hitArea: {
    position: "absolute",
    zIndex: 10,
  },
  line: {
    position: "absolute",
    backgroundColor: theme.colors.foreground,
  },
  hiddenLine: {
    opacity: 0,
  },
  visibleLine: {
    opacity: 0.25,
  },
  touchLayer: {
    position: "absolute",
    zIndex: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  touchTarget: {
    alignItems: "center",
    justifyContent: "center",
  },
  grip: {
    borderRadius: 2,
    backgroundColor: theme.colors.foreground,
  },
  columnGrip: {
    width: 4,
    height: 36,
  },
  rowGrip: {
    width: 36,
    height: 4,
  },
  hiddenGrip: {
    opacity: 0,
  },
  faintGrip: {
    opacity: 0.12,
  },
  pressedGrip: {
    opacity: 0.3,
  },
  leftEdgeGrip: {
    alignSelf: "flex-start",
    marginLeft: theme.spacing[0.5],
  },
  rightEdgeGrip: {
    alignSelf: "flex-end",
    marginRight: theme.spacing[0.5],
  },
}));
