import { useEffect } from "react";
import { Dimensions } from "react-native";
import type { AnchorMoveListenerOptions } from "./anchor-move-listener";

export type { AnchorMoveListenerOptions };

const MOVE_TOLERANCE_PX = 1;

interface MeasuredRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MeasurableNode {
  measureInWindow(callback: (x: number, y: number, width: number, height: number) => void): void;
}

function isMeasurableNode(value: unknown): value is MeasurableNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<MeasurableNode>).measureInWindow === "function"
  );
}

export function containsKeyboardFocus(_element: unknown): boolean {
  return false;
}

export function hasAnchorMoved(baseline: MeasuredRect, next: MeasuredRect): boolean {
  return (
    Math.abs(next.x - baseline.x) > MOVE_TOLERANCE_PX ||
    Math.abs(next.y - baseline.y) > MOVE_TOLERANCE_PX
  );
}

export interface WatchAnchorMoveDeps {
  measure: (callback: (rect: MeasuredRect) => void) => void;
  onDismiss: () => void;
  scheduleFrame: (callback: () => void) => number;
  cancelFrame: (id: number) => void;
}

/**
 * Watches a measurable anchor across frames while an overlay is open and calls `onDismiss`
 * once its window origin shifts more than 1px (scroll, sidebar slide, or split resize).
 * Ignores initial zero-sized frames before layout settles and avoids overlapping async reads.
 */
export function startAnchorMoveWatcher(deps: WatchAnchorMoveDeps): () => void {
  let cancelled = false;
  let dismissed = false;
  let inFlight = false;
  let frameId: number | null = null;
  let baseline: MeasuredRect | null = null;

  const tick = () => {
    frameId = null;
    if (cancelled || dismissed) return;
    if (!inFlight) {
      inFlight = true;
      deps.measure((rect) => {
        inFlight = false;
        if (cancelled || dismissed) return;
        if (!baseline) {
          if (rect.width > 0 || rect.height > 0) {
            baseline = rect;
          }
          return;
        }
        if (hasAnchorMoved(baseline, rect)) {
          dismissed = true;
          deps.onDismiss();
        }
      });
    }
    if (!cancelled && !dismissed) {
      frameId = deps.scheduleFrame(tick);
    }
  };

  frameId = deps.scheduleFrame(tick);
  return () => {
    cancelled = true;
    if (frameId !== null) {
      deps.cancelFrame(frameId);
      frameId = null;
    }
  };
}

export function useAnchorMoveDismiss({
  enabled,
  triggerRef,
  onDismiss,
  dismissOnResize = false,
}: AnchorMoveListenerOptions): void {
  useEffect(() => {
    if (!enabled) return;

    const subscription = dismissOnResize
      ? Dimensions.addEventListener("change", () => {
          onDismiss();
        })
      : null;

    const node = triggerRef.current;
    const stopWatching = isMeasurableNode(node)
      ? startAnchorMoveWatcher({
          measure: (callback) => {
            node.measureInWindow((x, y, width, height) => {
              callback({ x, y, width, height });
            });
          },
          onDismiss,
          scheduleFrame: requestAnimationFrame,
          cancelFrame: cancelAnimationFrame,
        })
      : null;

    return () => {
      subscription?.remove();
      stopWatching?.();
    };
  }, [dismissOnResize, enabled, onDismiss, triggerRef]);
}
