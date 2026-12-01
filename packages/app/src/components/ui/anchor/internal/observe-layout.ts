import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import { Dimensions, type View } from "react-native";
import type { Rect, Size } from "./placement";

export type AnchorTarget = View | HTMLElement | null;

export interface AnchorLayoutObserverOptions {
  /** Only observes while true (typically while the floating surface is open). */
  enabled: boolean;
  /** Element the surface is anchored to. */
  anchorRef: RefObject<AnchorTarget>;
  /**
   * Optional host element whose origin defines the surface's coordinate frame (for example a
   * portal overlay). Its size and layout ancestors are observed alongside the anchor.
   */
  hostRef?: RefObject<AnchorTarget>;
  /** Optional floating surface element whose own box resize triggers re-placement. */
  surfaceRef?: RefObject<AnchorTarget>;
  /** Called whenever layout changes may have moved the anchor, host, viewport, or surface. */
  onLayoutChange: () => void;
  /** Commit React state updates synchronously on web inside ResizeObserver (via flushSync). */
  sync?: boolean;
}

export function readViewportSize(): Size {
  const { width, height } = Dimensions.get("window");
  return { width, height };
}

export function readElementRectSync(_element: AnchorTarget): Rect | null {
  return null;
}

const NATIVE_ROTATION_SETTLE_DELAYS_MS = [120, 400] as const;

function scheduleNativeSettle(onSettle: () => void): () => void {
  let raf1: number | null = null;
  let raf2: number | null = null;
  const timers: ReturnType<typeof setTimeout>[] = [];

  const runSecondFrame = () => {
    raf2 = null;
    onSettle();
  };

  raf1 = requestAnimationFrame(() => {
    raf1 = null;
    onSettle();
    raf2 = requestAnimationFrame(runSecondFrame);
  });

  for (const delayMs of NATIVE_ROTATION_SETTLE_DELAYS_MS) {
    timers.push(setTimeout(onSettle, delayMs));
  }

  return () => {
    if (raf1 !== null) cancelAnimationFrame(raf1);
    if (raf2 !== null) cancelAnimationFrame(raf2);
    for (const timer of timers) {
      clearTimeout(timer);
    }
  };
}

/**
 * Subscribes to layout changes that can move an anchored surface. Native listens for window
 * dimension changes (orientation, split view); keyboard translation stays owned by
 * `@/keyboard/shift`. The web companion observes DOM layout ancestors and element movement.
 *
 * On iOS, `Dimensions` emits before UIKit and Fabric finish laying out views in the new
 * orientation, so measuring synchronously inside the event mixes the new viewport with the old
 * trigger coordinates. Re-measuring across the next animation frames and after the rotation
 * transition settles lets consumers converge cleanly without stale placement; consumers skip
 * state updates when geometry is unchanged.
 */
export function useAnchorLayoutObserver({
  enabled,
  onLayoutChange,
}: AnchorLayoutObserverOptions): void {
  const callbackRef = useRef(onLayoutChange);
  useLayoutEffect(() => {
    callbackRef.current = onLayoutChange;
  });

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelPending: (() => void) | null = null;

    const handleChange = () => {
      cancelPending?.();
      cancelPending = scheduleNativeSettle(() => {
        callbackRef.current();
      });
    };

    const subscription = Dimensions.addEventListener("change", handleChange);

    return () => {
      cancelPending?.();
      subscription.remove();
    };
  }, [enabled]);
}
