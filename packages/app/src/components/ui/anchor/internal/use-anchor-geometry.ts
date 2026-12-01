import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  type AnchorTarget,
  readElementRectSync,
  readViewportSize,
  useAnchorLayoutObserver,
} from "./observe-layout";
import { isSameRect, isSameSize, measureElement, type Rect, type Size } from "./placement";

export interface UseAnchorGeometryOptions {
  /** Only measures and observes while true (typically while the floating surface is open). */
  enabled: boolean;
  /** Anchor element ref measured when `anchorRect` is not explicitly provided. */
  anchorRef: RefObject<AnchorTarget>;
  /** Explicit anchor rect (for example a pointer context-menu point). Skips DOM/native measurement. */
  anchorRect?: Rect | null;
  /** Commit React state updates synchronously on web inside ResizeObserver (via flushSync). */
  sync?: boolean;
}

export interface AnchorGeometry {
  triggerRect: Rect | null;
  viewport: Size;
}

/**
 * Owns measuring and live-tracking viewport-space geometry for an anchored floating surface.
 * Handles sync web reads, async native `measureInWindow` fallback with stale-request cancellation,
 * 0x0 hidden-element filtering, and layout observation across resizes and orientation changes.
 */
export function useAnchorGeometry({
  enabled,
  anchorRef,
  anchorRect = null,
  sync = true,
}: UseAnchorGeometryOptions): AnchorGeometry {
  const [triggerRect, setTriggerRect] = useState<Rect | null>(null);
  const [viewport, setViewport] = useState<Size>(readViewportSize);
  const enabledRef = useRef(enabled);
  const requestIdRef = useRef(0);
  enabledRef.current = enabled;

  const measureCurrent = useCallback(() => {
    if (!enabledRef.current) return;
    const nextViewport = readViewportSize();
    setViewport((current) => (isSameSize(current, nextViewport) ? current : nextViewport));

    if (anchorRect) {
      setTriggerRect((current) => (isSameRect(current, anchorRect) ? current : anchorRect));
      return;
    }

    const anchor = anchorRef.current;
    if (!anchor) {
      setTriggerRect(null);
      return;
    }

    const syncRect = readElementRectSync(anchor);
    if (syncRect) {
      if (syncRect.width === 0 && syncRect.height === 0) return;
      requestIdRef.current += 1;
      setTriggerRect((current) => (isSameRect(current, syncRect) ? current : syncRect));
      return;
    }

    if (!("measureInWindow" in anchor)) return;
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    void measureElement(anchor).then((rect) => {
      if (!enabledRef.current || requestIdRef.current !== requestId) return undefined;
      if (rect.width === 0 && rect.height === 0) return undefined;
      setTriggerRect((current) => (isSameRect(current, rect) ? current : rect));
      return undefined;
    });
  }, [anchorRect, anchorRef]);

  useEffect(() => {
    if (!enabled) {
      requestIdRef.current += 1;
      setTriggerRect(null);
      return undefined;
    }
    measureCurrent();
    return () => {
      requestIdRef.current += 1;
    };
  }, [enabled, measureCurrent]);

  useAnchorLayoutObserver({
    enabled,
    anchorRef,
    onLayoutChange: measureCurrent,
    sync,
  });

  return { triggerRect, viewport };
}
