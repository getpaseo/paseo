import { useCallback, useRef, useState } from "react";
import type { LayoutChangeEvent } from "react-native";

/**
 * Reads a real width out of a layout event. Retained tabs stay mounted under
 * `display: none`, so an inactive panel emits width 0 — that is "not rendered",
 * not "very narrow", and must never drive a width-based collapse.
 */
export function readMeasuredWidth(event: LayoutChangeEvent): number | null {
  const width = event.nativeEvent.layout.width;
  return width > 0 ? width : null;
}

/**
 * Tracks the width of a container via onLayout.
 */
export function useContainerWidth(): {
  onLayout: (e: LayoutChangeEvent) => void;
  width: number;
} {
  const [width, setWidth] = useState(0);
  const lastWidthRef = useRef(0);
  return {
    onLayout: useCallback((e: LayoutChangeEvent) => {
      const nextWidth = e.nativeEvent.layout.width;
      // Avoid queuing a no-op SyncLane update when layout reports the same width: React retains
      // unchanged updates on the fiber queue and skips them on a lower-priority render, which
      // forces pending passive effects to flush synchronously on the next workspace switch.
      if (nextWidth === lastWidthRef.current) {
        return;
      }
      lastWidthRef.current = nextWidth;
      setWidth(nextWidth);
    }, []),
    width,
  };
}

/**
 * Tracks only whether a container is narrower than a threshold.
 */
export function useContainerWidthBelow(
  threshold: number,
  options?: { initialIsBelow?: boolean },
): {
  onLayout: (e: LayoutChangeEvent) => void;
  isBelow: boolean;
} {
  const initialIsBelow = options?.initialIsBelow ?? true;
  const [isBelow, setIsBelow] = useState(initialIsBelow);
  const lastIsBelowRef = useRef(initialIsBelow);
  return {
    onLayout: useCallback(
      (e: LayoutChangeEvent) => {
        const width = readMeasuredWidth(e);
        if (width === null) {
          return;
        }
        const nextIsBelow = width < threshold;
        if (nextIsBelow === lastIsBelowRef.current) {
          return;
        }
        lastIsBelowRef.current = nextIsBelow;
        setIsBelow(nextIsBelow);
      },
      [threshold],
    ),
    isBelow,
  };
}
