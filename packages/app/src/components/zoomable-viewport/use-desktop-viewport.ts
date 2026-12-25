import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  FIT_TRANSFORM,
  canPanContent,
  fitContentSize,
  isPointInsideTransformedContent,
  panContent,
  zoomContentAtPoint,
  type ViewportFitOptions,
  type ViewportPoint,
  type ViewportSize,
  type ViewportTransform,
} from "./geometry";

export const DEFAULT_MAX_SCALE = 8;
export const DEFAULT_MIN_SCALE = 0.25;
export const ZOOM_IN_FACTOR = 1.25;
export const ZOOM_OUT_FACTOR = 0.8;
export const DOUBLE_CLICK_MS = 300;
export const DOUBLE_CLICK_DISTANCE_PX = 6;

export interface TimedClick {
  time: number;
  x: number;
  y: number;
}

/** True when two clicks land close enough in time and space to count as a double-click. */
export function isDoubleClick(previous: TimedClick | null, current: TimedClick): boolean {
  if (!previous) return false;
  const elapsed = current.time - previous.time;
  return (
    elapsed >= 0 &&
    elapsed <= DOUBLE_CLICK_MS &&
    Math.hypot(current.x - previous.x, current.y - previous.y) <= DOUBLE_CLICK_DISTANCE_PX
  );
}

/** Maps a vertical pixel scroll delta to a clamped multiplicative zoom factor. */
export function wheelZoomFactor(pixelDeltaY: number): number {
  return Math.min(ZOOM_IN_FACTOR, Math.max(ZOOM_OUT_FACTOR, Math.exp(-pixelDeltaY * 0.01)));
}

export function useDesktopViewport({
  contentSize,
  fit,
  maxScale = DEFAULT_MAX_SCALE,
  minScale = DEFAULT_MIN_SCALE,
}: {
  contentSize: ViewportSize;
  fit?: ViewportFitOptions;
  maxScale?: number;
  minScale?: number;
}) {
  const transformRef = useRef<ViewportTransform>(FIT_TRANSFORM);
  const [viewport, setViewport] = useState<ViewportSize | null>(null);
  const [transform, setTransform] = useState<ViewportTransform>(FIT_TRANSFORM);

  const fittedContent = useMemo(
    () => (viewport ? fitContentSize(contentSize, viewport, fit) : null),
    [contentSize, fit, viewport],
  );
  const limits = useMemo(() => ({ minScale, maxScale }), [maxScale, minScale]);

  const commitTransform = useCallback((next: ViewportTransform) => {
    transformRef.current = next;
    setTransform(next);
  }, []);

  const reset = useCallback(() => commitTransform(FIT_TRANSFORM), [commitTransform]);

  useEffect(() => reset(), [contentSize.height, contentSize.width, reset, viewport]);

  const snapshotTransform = useCallback((): ViewportTransform => transformRef.current, []);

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

  const zoomByWheel = useCallback(
    (pixelDeltaY: number, focalPoint: ViewportPoint) => {
      zoomAt(transformRef.current.scale * wheelZoomFactor(pixelDeltaY), focalPoint);
    },
    [zoomAt],
  );

  const panFrom = useCallback(
    (startTransform: ViewportTransform, delta: ViewportPoint) => {
      if (!fittedContent || !viewport) return;
      commitTransform(
        panContent({
          transform: startTransform,
          delta,
          fittedContent,
          viewport,
          limits,
        }),
      );
    },
    [commitTransform, fittedContent, limits, viewport],
  );

  const pinchStep = useCallback(
    (delta: ViewportPoint, scaleFactor: number, focalPoint: ViewportPoint) => {
      if (!fittedContent || !viewport) return;
      const panned = panContent({
        transform: transformRef.current,
        delta,
        fittedContent,
        viewport,
        limits,
      });
      commitTransform(
        zoomContentAtPoint({
          transform: panned,
          scale: panned.scale * scaleFactor,
          focalPoint,
          fittedContent,
          viewport,
          limits,
        }),
      );
    },
    [commitTransform, fittedContent, limits, viewport],
  );

  const isPointInsideContent = useCallback(
    (point: ViewportPoint): boolean => {
      if (!fittedContent || !viewport) return true;
      return isPointInsideTransformedContent({
        point,
        transform: transformRef.current,
        fittedContent,
        viewport,
      });
    },
    [fittedContent, viewport],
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

  const zoomIn = useCallback(() => zoomFromCenter(ZOOM_IN_FACTOR), [zoomFromCenter]);
  const zoomOut = useCallback(() => zoomFromCenter(ZOOM_OUT_FACTOR), [zoomFromCenter]);

  const canPanAtCurrentTransform = useCallback(
    () =>
      fittedContent !== null &&
      viewport !== null &&
      canPanContent(transformRef.current.scale, fittedContent, viewport),
    [fittedContent, viewport],
  );

  const canPan =
    fittedContent !== null &&
    viewport !== null &&
    canPanContent(transform.scale, fittedContent, viewport);

  return {
    setViewport,
    fittedContent,
    transform,
    snapshotTransform,
    reset,
    zoomByWheel,
    zoomIn,
    zoomOut,
    panFrom,
    pinchStep,
    isPointInsideContent,
    canPan,
    canPanAtCurrentTransform,
  };
}
