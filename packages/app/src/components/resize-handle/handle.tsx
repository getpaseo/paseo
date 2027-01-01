import { useCallback, useEffect, useRef, useState } from "react";
import { View, type PointerEvent as RNPointerEvent } from "react-native";
import {
  GestureDetector,
  type ComposedGesture,
  type GestureType,
} from "react-native-gesture-handler";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { usePointerCapabilities } from "@/hooks/pointer-capabilities";
import { DragCursor } from "./drag-cursor";
import {
  resolvePointerHandleGeometry,
  resolveTouchHandleGeometry,
  type ResizeHandlePlacement,
} from "./geometry";
import { resolveResizeHandleCursor } from "./split-drag";

/** How a handle is dragged: a Gesture Handler gesture, or a raw DOM pointer press. */
export type ResizeDrag =
  | { gesture: GestureType | ComposedGesture; onPointerDown?: never; onClick?: never }
  | {
      onPointerDown: (event: RNPointerEvent) => void;
      /** `detail` is the browser's click count. */
      onClick?: (event: { detail: number }) => void;
      gesture?: never;
    };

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

function PointerHandle({
  placement,
  pressed,
  scrollbarOnEdge,
  testID,
  highlightTestID = testID && `${testID}-highlight`,
  drag,
}: ResizeHandleProps) {
  const { hovered, onPointerEnter, onPointerLeave } = useDelayedHover();
  const { offset, thickness } = resolvePointerHandleGeometry(placement, { scrollbarOnEdge });
  const axis = placement === "row-divider" ? "vertical" : "horizontal";
  const cursor = resolveResizeHandleCursor(axis);
  const hitAreaStyle = [
    styles.hitArea,
    hitAreaPosition(placement, offset, thickness),
    {
      cursor,
      ...(isWeb ? { touchAction: "none" } : null),
    } as object,
  ];

  // React Native's types have no `onClick` for a view, though react-native-web forwards it.
  const clickProps = { onClick: drag.onClick };

  const strip = (
    <View
      {...clickProps}
      testID={testID}
      role="separator"
      aria-orientation={axis === "horizontal" ? "vertical" : "horizontal"}
      collapsable={false}
      style={hitAreaStyle}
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

  return (
    <>
      {drag.gesture ? <GestureDetector gesture={drag.gesture}>{strip}</GestureDetector> : strip}
      <DragCursor dragging={pressed} cursor={cursor} />
    </>
  );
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
