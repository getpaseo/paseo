import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View, type LayoutChangeEvent, type ViewProps, type ViewStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  FIT_TRANSFORM,
  canPanContent,
  fitContentSize,
  isPointInsideTransformedContent,
  panContent,
  zoomContentAtPoint,
  type ViewportPoint,
  type ViewportSize,
  type ViewportTransform,
} from "./geometry";
import { ViewportToolbar } from "./toolbar";
import type { ZoomableViewportProps } from "./types";

const DEFAULT_MAX_SCALE = 8;
const DEFAULT_MIN_SCALE = 0.25;
const DRAG_THRESHOLD_PX = 3;
const DOUBLE_CLICK_MS = 300;
const DOUBLE_CLICK_DISTANCE_PX = 6;
const LINE_WHEEL_PX = 16;

interface GpuiWheelNativeEvent {
  deltaY: number;
  deltaMode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isPinch?: boolean;
  offsetX: number;
  offsetY: number;
}

interface GpuiWheelEvent {
  nativeEvent: GpuiWheelNativeEvent;
  preventDefault?: () => void;
}

interface GpuiPointerNativeEvent {
  button?: number;
  pageX: number;
  pageY: number;
  offsetX: number;
  offsetY: number;
}

interface GpuiPointerEvent {
  nativeEvent: GpuiPointerNativeEvent;
}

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
  const [viewport, setViewport] = useState<ViewportSize | null>(null);
  const [transform, setTransform] = useState<ViewportTransform>(FIT_TRANSFORM);
  const [isDragging, setIsDragging] = useState(false);
  const transformRef = useRef<ViewportTransform>(FIT_TRANSFORM);
  const dragRef = useRef<ActiveDrag | null>(null);
  const lastClickRef = useRef<LastClick | null>(null);

  const fittedContent = useMemo(
    () => (viewport ? fitContentSize(contentSize, viewport, fit) : null),
    [contentSize, fit, viewport],
  );
  const limits = useMemo(() => ({ minScale, maxScale }), [maxScale, minScale]);

  const commitTransform = useCallback((next: ViewportTransform) => {
    transformRef.current = next;
    setTransform(next);
  }, []);

  const reset = useCallback(() => {
    commitTransform(FIT_TRANSFORM);
  }, [commitTransform]);

  useEffect(() => reset(), [contentSize.height, contentSize.width, reset, viewport]);

  const zoomAt = useCallback(
    (scale: number, focalPoint: ViewportPoint) => {
      if (!fittedContent || !viewport) return;
      commitTransform(
        zoomContentAtPoint({
          transform: transformRef.current,
          scale,
          focalPoint,
          fittedContent,
          viewport,
          limits,
        }),
      );
    },
    [commitTransform, fittedContent, limits, viewport],
  );

  const zoomFromCenter = useCallback(
    (factor: number) => {
      if (!viewport) return;
      zoomAt(transformRef.current.scale * factor, {
        x: viewport.width / 2,
        y: viewport.height / 2,
      });
    },
    [viewport, zoomAt],
  );

  const zoomIn = useCallback(() => zoomFromCenter(1.25), [zoomFromCenter]);
  const zoomOut = useCallback(() => zoomFromCenter(0.8), [zoomFromCenter]);

  const handleLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    if (width > 0 && height > 0) setViewport({ width, height });
  }, []);

  const handleWheel = useCallback(
    (event: GpuiWheelEvent) => {
      const native = event.nativeEvent;
      const hasModifier = Boolean(native.ctrlKey || native.metaKey || native.isPinch);
      if (wheelActivation === "modifier" && !hasModifier) return;
      event.preventDefault?.();
      const pixelDeltaY = native.deltaMode === 1 ? native.deltaY * LINE_WHEEL_PX : native.deltaY;
      const factor = Math.min(1.25, Math.max(0.8, Math.exp(-pixelDeltaY * 0.01)));
      zoomAt(transformRef.current.scale * factor, {
        x: native.offsetX,
        y: native.offsetY,
      });
    },
    [wheelActivation, zoomAt],
  );

  const handlePointerDown = useCallback(
    (event: GpuiPointerEvent) => {
      const native = event.nativeEvent;
      if (native.button !== undefined && native.button !== 0) return;
      dragRef.current = {
        startPageX: native.pageX,
        startPageY: native.pageY,
        startTransform: transformRef.current,
        moved: false,
      };
      if (
        fittedContent &&
        viewport &&
        canPanContent(transformRef.current.scale, fittedContent, viewport)
      ) {
        setIsDragging(true);
      }
    },
    [fittedContent, viewport],
  );

  const handlePointerMove = useCallback(
    (event: GpuiPointerEvent) => {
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
    (event: GpuiPointerEvent) => {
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
    [fittedContent, onPressOutsideContent, reset, viewport],
  );

  const handlePointerCancel = useCallback(() => {
    dragRef.current = null;
    setIsDragging(false);
  }, []);

  const canPan =
    fittedContent !== null &&
    viewport !== null &&
    canPanContent(transform.scale, fittedContent, viewport);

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

  // GPUI's desktop View delivers onWheel and pointer events that React Native's core ViewProps omit.
  const desktopHandlers = useMemo(
    () =>
      ({
        onWheel: handleWheel,
        onPointerDown: handlePointerDown,
        onPointerMove: handlePointerMove,
        onPointerUp: handlePointerUp,
        onPointerCancel: handlePointerCancel,
      }) as unknown as ViewProps,
    [handlePointerCancel, handlePointerDown, handlePointerMove, handlePointerUp, handleWheel],
  );

  return (
    <View onLayout={handleLayout} style={[styles.root, style]} testID={testID}>
      <View
        accessibilityLabel={accessibilityLabel}
        accessibilityRole={accessibilityLabel ? "image" : undefined}
        pointerEvents="box-only"
        style={canvasStyle}
        testID={testID ? `${testID}-canvas` : undefined}
        {...desktopHandlers}
      >
        {fittedContent ? (
          <View style={frameStyle}>
            <View style={contentStyle}>{children}</View>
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
