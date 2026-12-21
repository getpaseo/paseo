import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  isPointInsideTransformedContent,
  panContent,
  zoomContentAtPoint,
  type ViewportPoint,
  type ViewportTransform,
} from "./geometry";
import { ViewportToolbar } from "./toolbar";
import type { ZoomableViewportProps } from "./types";
import {
  DEFAULT_MAX_SCALE,
  DEFAULT_MIN_SCALE,
  useDesktopViewport,
  wheelZoomFactor,
} from "./use-desktop-viewport";

interface DragGesture {
  type: "drag";
  pointerId: number;
  startPoint: ViewportPoint;
  startTransform: ViewportTransform;
}

interface PinchGesture {
  type: "pinch";
  distance: number;
  midpoint: ViewportPoint;
}

type ActiveGesture = DragGesture | PinchGesture;

function midpoint(points: ViewportPoint[]): ViewportPoint {
  return {
    x: (points[0].x + points[1].x) / 2,
    y: (points[0].y + points[1].y) / 2,
  };
}

function distance(points: ViewportPoint[]): number {
  return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
}

function preventDragStart(event: React.DragEvent<HTMLDivElement>): void {
  event.preventDefault();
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
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef(new Map<number, ViewportPoint>());
  const gestureRef = useRef<ActiveGesture | null>(null);
  const suppressClickRef = useRef(false);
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
  const [isHovered, setIsHovered] = useState(false);
  const [isFocusWithin, setIsFocusWithin] = useState(false);
  const [hasTouchInput, setHasTouchInput] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width <= 0 || entry.contentRect.height <= 0) return;
      setViewport({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [setViewport]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const activeCanvas = canvas;
    function zoomWithWheel(event: WheelEvent) {
      const hasModifier = event.ctrlKey || event.metaKey;
      if (wheelActivation === "modifier" && !hasModifier) return;
      event.preventDefault();
      const bounds = activeCanvas.getBoundingClientRect();
      zoomAt(transformRef.current.scale * wheelZoomFactor(event.deltaY), {
        x: event.clientX - bounds.left,
        y: event.clientY - bounds.top,
      });
    }
    activeCanvas.addEventListener("wheel", zoomWithWheel, { passive: false });
    return () => activeCanvas.removeEventListener("wheel", zoomWithWheel);
  }, [transformRef, wheelActivation, zoomAt]);

  const beginPointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      if (event.pointerType !== "mouse") setHasTouchInput(true);
      if (pointersRef.current.size === 0) suppressClickRef.current = false;
      event.currentTarget.setPointerCapture(event.pointerId);
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const points = Array.from(pointersRef.current.values());
      if (points.length >= 2) {
        gestureRef.current = {
          type: "pinch",
          distance: distance(points),
          midpoint: midpoint(points),
        };
        setIsDragging(true);
        return;
      }
      gestureRef.current = {
        type: "drag",
        pointerId: event.pointerId,
        startPoint: points[0],
        startTransform: transformRef.current,
      };
      setIsDragging(canPanAtCurrentTransform());
    },
    [canPanAtCurrentTransform, transformRef],
  );

  const movePointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!pointersRef.current.has(event.pointerId) || !fittedContent || !viewport) return;
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const gesture = gestureRef.current;
      const points = Array.from(pointersRef.current.values());
      if (gesture?.type === "pinch" && points.length >= 2) {
        suppressClickRef.current = true;
        const nextMidpoint = midpoint(points);
        const nextDistance = distance(points);
        const panned = panContent({
          transform: transformRef.current,
          delta: {
            x: nextMidpoint.x - gesture.midpoint.x,
            y: nextMidpoint.y - gesture.midpoint.y,
          },
          fittedContent,
          viewport,
          limits,
        });
        const next = zoomContentAtPoint({
          transform: panned,
          scale: panned.scale * (nextDistance / gesture.distance),
          focalPoint: nextMidpoint,
          fittedContent,
          viewport,
          limits,
        });
        gestureRef.current = { type: "pinch", distance: nextDistance, midpoint: nextMidpoint };
        commitTransform(next);
        return;
      }
      if (gesture?.type !== "drag" || gesture.pointerId !== event.pointerId) return;
      if (
        Math.hypot(event.clientX - gesture.startPoint.x, event.clientY - gesture.startPoint.y) > 3
      ) {
        suppressClickRef.current = true;
      }
      commitTransform(
        panContent({
          transform: gesture.startTransform,
          delta: {
            x: event.clientX - gesture.startPoint.x,
            y: event.clientY - gesture.startPoint.y,
          },
          fittedContent,
          viewport,
          limits,
        }),
      );
    },
    [commitTransform, fittedContent, limits, transformRef, viewport],
  );

  const endPointer = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      pointersRef.current.delete(event.pointerId);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const remaining = Array.from(pointersRef.current.entries());
      if (remaining.length === 1) {
        const [pointerId, point] = remaining[0];
        gestureRef.current = {
          type: "drag",
          pointerId,
          startPoint: point,
          startTransform: transformRef.current,
        };
        setIsDragging(canPanAtCurrentTransform());
        return;
      }
      gestureRef.current = null;
      setIsDragging(false);
    },
    [canPanAtCurrentTransform, transformRef],
  );

  const handleCanvasClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      if (!fittedContent || !viewport || !onPressOutsideContent) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      const isInside = isPointInsideTransformedContent({
        point: { x: event.clientX - bounds.left, y: event.clientY - bounds.top },
        transform: transformRef.current,
        fittedContent,
        viewport,
      });
      if (!isInside) onPressOutsideContent();
    },
    [fittedContent, onPressOutsideContent, transformRef, viewport],
  );

  const renderedCanvasStyle = useMemo<React.CSSProperties>(() => {
    let cursor: React.CSSProperties["cursor"] = "default";
    if (canPan) cursor = isDragging ? "grabbing" : "grab";
    return { ...canvasDomStyle, cursor };
  }, [canPan, isDragging]);
  const renderedContentStyle = useMemo<React.CSSProperties>(
    () => ({
      ...contentDomStyle,
      width: fittedContent?.width ?? 0,
      height: fittedContent?.height ?? 0,
      transform: `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})`,
    }),
    [fittedContent, transform],
  );
  const controlsVisible = isHovered || isFocusWithin || hasTouchInput;
  const handleFocus = useCallback(() => setIsFocusWithin(true), []);
  const handleBlur = useCallback(() => setIsFocusWithin(false), []);
  const handleMouseEnter = useCallback(() => setIsHovered(true), []);
  const handleMouseLeave = useCallback(() => setIsHovered(false), []);

  return (
    <View style={[styles.root, style]} testID={testID}>
      <div
        aria-label={accessibilityLabel}
        data-testid={testID ? `${testID}-canvas` : undefined}
        onClick={handleCanvasClick}
        onDoubleClick={reset}
        onDragStart={preventDragStart}
        onFocusCapture={handleFocus}
        onBlurCapture={handleBlur}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onPointerCancel={endPointer}
        onPointerDown={beginPointer}
        onPointerMove={movePointer}
        onPointerUp={endPointer}
        ref={canvasRef}
        role={accessibilityLabel ? "img" : undefined}
        style={renderedCanvasStyle}
      >
        <div style={renderedContentStyle}>{children}</div>
      </div>
      <div
        onBlurCapture={handleBlur}
        onFocusCapture={handleFocus}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        style={toolbarDomStyle}
      >
        <ViewportToolbar
          actions={actions}
          maxScale={maxScale}
          minScale={minScale}
          onReset={reset}
          onZoomIn={zoomIn}
          onZoomOut={zoomOut}
          scale={transform.scale}
          visible={controlsVisible}
        />
      </div>
    </View>
  );
}

const styles = StyleSheet.create(() => ({
  root: { flex: 1, minHeight: 0, overflow: "hidden", position: "relative" },
}));

const canvasDomStyle: React.CSSProperties = {
  position: "absolute",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  overflow: "hidden",
  touchAction: "none",
  userSelect: "none",
};
const contentDomStyle: React.CSSProperties = {
  flexShrink: 0,
  transformOrigin: "center center",
};
const toolbarDomStyle: React.CSSProperties = {
  position: "absolute",
  top: 0,
  right: 0,
  width: 200,
  height: 48,
  zIndex: 1,
};
