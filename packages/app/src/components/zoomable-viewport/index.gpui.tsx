import { useCallback, useMemo, useRef, useState } from "react";
import {
  View,
  type LayoutChangeEvent,
  type NativeSyntheticEvent,
  type PointerEvent,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { isPointInsideTransformedContent, panContent, type ViewportTransform } from "./geometry";
import { ViewportToolbar } from "./toolbar";
import type { ZoomableViewportProps } from "./types";
import {
  DEFAULT_MAX_SCALE,
  DEFAULT_MIN_SCALE,
  useDesktopViewport,
  wheelZoomFactor,
} from "./use-desktop-viewport";

const DRAG_THRESHOLD_PX = 3;
const DOUBLE_CLICK_MS = 300;
const DOUBLE_CLICK_DISTANCE_PX = 6;
const LINE_WHEEL_PX = 16;

// Matches `DesktopWheelEventData` published by `@react-native-gpui/core/types.d.ts`.
interface GpuiWheelEventData {
  readonly deltaY: number;
  readonly deltaMode: 0 | 1;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly isPinch: boolean;
  readonly offsetX: number;
  readonly offsetY: number;
}

type GpuiWheelHandler = (event: NativeSyntheticEvent<GpuiWheelEventData>) => void;

interface ActiveDrag {
  startPageX: number;
  startPageY: number;
  startTransform: ViewportTransform;
  moved: boolean;
}

interface LastClick {
  time: number;
  x: number;
  y: number;
}

export function ZoomableViewport({
  contentSize,
  children,
  actions = [],
  accessibilityLabel,
  fit,
  maxScale = DEFAULT_MAX_SCALE,
  minScale = DEFAULT_MIN_SCALE,
  onPressOutsideContent,
  style,
  testID,
  wheelActivation = "modifier",
}: ZoomableViewportProps) {
  const {
    viewport,
    setViewport,
    fittedContent,
    limits,
    transform,
    transformRef,
    commitTransform,
    reset,
    zoomAt,
    zoomIn,
    zoomOut,
    canPan,
    canPanAtCurrentTransform,
  } = useDesktopViewport({ contentSize, fit, maxScale, minScale });

  const [isDragging, setIsDragging] = useState(false);
  const dragRef = useRef<ActiveDrag | null>(null);
  const lastClickRef = useRef<LastClick | null>(null);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { width, height } = event.nativeEvent.layout;
      if (width > 0 && height > 0) setViewport({ width, height });
    },
    [setViewport],
  );

  const handleWheel = useCallback<GpuiWheelHandler>(
    (event) => {
      const native = event.nativeEvent;
      const hasModifier = native.ctrlKey || native.metaKey || native.isPinch;
      if (wheelActivation === "modifier" && !hasModifier) return;
      event.preventDefault();
      const pixelDeltaY = native.deltaMode === 1 ? native.deltaY * LINE_WHEEL_PX : native.deltaY;
      zoomAt(transformRef.current.scale * wheelZoomFactor(pixelDeltaY), {
        x: native.offsetX,
        y: native.offsetY,
      });
    },
    [transformRef, wheelActivation, zoomAt],
  );

  const handlePointerDown = useCallback(
    (event: PointerEvent) => {
      const native = event.nativeEvent;
      if (native.button !== 0) return;
      dragRef.current = {
        startPageX: native.pageX,
        startPageY: native.pageY,
        startTransform: transformRef.current,
        moved: false,
      };
      if (canPanAtCurrentTransform()) {
        setIsDragging(true);
      }
    },
    [canPanAtCurrentTransform, transformRef],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag || !fittedContent || !viewport) return;
      const native = event.nativeEvent;
      const dx = native.pageX - drag.startPageX;
      const dy = native.pageY - drag.startPageY;
      if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        drag.moved = true;
      }
      if (!drag.moved) return;
      commitTransform(
        panContent({
          transform: drag.startTransform,
          delta: { x: dx, y: dy },
          fittedContent,
          viewport,
          limits,
        }),
      );
    },
    [commitTransform, fittedContent, limits, viewport],
  );

  const handlePointerUp = useCallback(
    (event: PointerEvent) => {
      const drag = dragRef.current;
      dragRef.current = null;
      setIsDragging(false);
      if (!drag || drag.moved || !fittedContent || !viewport) return;

      const native = event.nativeEvent;
      const point = { x: native.offsetX, y: native.offsetY };
      const isInside = isPointInsideTransformedContent({
        point,
        transform: transformRef.current,
        fittedContent,
        viewport,
      });
      if (!isInside) {
        lastClickRef.current = null;
        onPressOutsideContent?.();
        return;
      }

      const now = Date.now();
      const previous = lastClickRef.current;
      if (
        previous &&
        now - previous.time <= DOUBLE_CLICK_MS &&
        Math.hypot(point.x - previous.x, point.y - previous.y) <= DOUBLE_CLICK_DISTANCE_PX
      ) {
        lastClickRef.current = null;
        reset();
      } else {
        lastClickRef.current = { time: now, x: point.x, y: point.y };
      }
    },
    [fittedContent, onPressOutsideContent, reset, transformRef, viewport],
  );

  const handlePointerCancel = useCallback(() => {
    dragRef.current = null;
    setIsDragging(false);
  }, []);

  const canvasStyle = useMemo(() => {
    let cursor = "default";
    if (canPan) {
      cursor = isDragging ? "grabbing" : "grab";
    }
    return [styles.canvas, { cursor: cursor as ViewStyle["cursor"] }];
  }, [canPan, isDragging]);

  const frameStyle = useMemo(
    () => [
      styles.contentFrame,
      {
        width: fittedContent?.width ?? 0,
        height: fittedContent?.height ?? 0,
        transform: [{ translateX: transform.x }, { translateY: transform.y }],
      },
    ],
    [fittedContent, transform.x, transform.y],
  );

  const contentStyle = useMemo(
    () => [styles.content, { transform: [{ scale: transform.scale }] }],
    [transform.scale],
  );

  // GPUI's desktop View delivers `onWheel`, which core React Native ViewProps do not list.
  const wheelProps = useMemo(
    () => ({ onWheel: handleWheel }) satisfies Record<"onWheel", GpuiWheelHandler> as ViewProps,
    [handleWheel],
  );

  return (
    <View onLayout={handleLayout} style={[styles.root, style]} testID={testID}>
      <View
        accessibilityLabel={accessibilityLabel}
        accessibilityRole={accessibilityLabel ? "image" : undefined}
        onPointerCancel={handlePointerCancel}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        pointerEvents="box-only"
        style={canvasStyle}
        testID={testID ? `${testID}-canvas` : undefined}
        {...wheelProps}
      >
        {fittedContent ? (
          <View style={frameStyle} testID={testID ? `${testID}-frame` : undefined}>
            <View style={contentStyle} testID={testID ? `${testID}-content` : undefined}>
              {children}
            </View>
          </View>
        ) : null}
      </View>
      <ViewportToolbar
        actions={actions}
        maxScale={maxScale}
        minScale={minScale}
        onReset={reset}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        scale={transform.scale}
        visible
      />
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  root: { flex: 1, minHeight: 0, overflow: "hidden", position: "relative" },
  canvas: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
  },
  contentFrame: { flexShrink: 0 },
  content: { width: "100%", height: "100%" },
}));
