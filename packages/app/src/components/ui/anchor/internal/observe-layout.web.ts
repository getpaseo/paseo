import { useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { Dimensions } from "react-native";
import type { AnchorLayoutObserverOptions, AnchorTarget } from "./observe-layout";
import type { Rect, Size } from "./placement";

function asHtmlElement(target: AnchorTarget): HTMLElement | null {
  if (!target || typeof HTMLElement === "undefined") return null;
  return target instanceof HTMLElement ? target : null;
}

export function readViewportSize(): Size {
  if (typeof window !== "undefined") {
    return { width: window.innerWidth, height: window.innerHeight };
  }
  const { width, height } = Dimensions.get("window");
  return { width, height };
}

export function readElementRectSync(target: AnchorTarget): Rect | null {
  const element = asHtmlElement(target);
  if (!element || !element.isConnected) return null;
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

function collectBoxAndAncestors(targets: Set<Element>, element: HTMLElement | null): void {
  let current: Element | null = element;
  while (current) {
    targets.add(current);
    current = current.parentElement;
  }
}

const MOVE_EPSILON_PX = 0.5;
const CLIPPED_RATIO_EPSILON = 0.001;
const MIN_VISIBLE_THRESHOLD = 1e-7;

interface ClippedArmOptions {
  ratio: number;
  relaxTop: boolean;
  relaxRight: boolean;
  relaxBottom: boolean;
  relaxLeft: boolean;
}

interface MoveArmConfig {
  slack: number;
  clipped?: ClippedArmOptions;
}

function buildClippedThreshold(ratio: number): number[] {
  if (ratio <= 0) return [MIN_VISIBLE_THRESHOLD];
  const lower = Math.max(MIN_VISIBLE_THRESHOLD, ratio - CLIPPED_RATIO_EPSILON);
  const upper = Math.min(1, ratio + CLIPPED_RATIO_EPSILON);
  return lower === upper ? [lower] : [lower, upper];
}

function detectClippedEdges(entry: IntersectionObserverEntry, rect: DOMRect): ClippedArmOptions {
  const ir = entry.intersectionRect;
  const ratio = entry.intersectionRatio;
  if (ratio <= 0 || ir.width <= 0 || ir.height <= 0) {
    return {
      ratio: 0,
      relaxTop: true,
      relaxRight: true,
      relaxBottom: true,
      relaxLeft: true,
    };
  }
  const clippedTop = ir.top > rect.top + MOVE_EPSILON_PX;
  const clippedRight = ir.right < rect.right - MOVE_EPSILON_PX;
  const clippedBottom = ir.bottom < rect.bottom - MOVE_EPSILON_PX;
  const clippedLeft = ir.left > rect.left + MOVE_EPSILON_PX;
  // Relax the inset opposite each clipped edge so movement out of the clip increases
  // intersectionRatio above the upper threshold while movement deeper into the clip drops it.
  return {
    ratio,
    relaxTop: clippedBottom,
    relaxRight: clippedLeft,
    relaxBottom: clippedTop,
    relaxLeft: clippedRight,
  };
}

/**
 * Watches for visual position shifts of `element` that happen without any ancestor resizing
 * (for example, a sibling button mounting inside a fixed-width flex row or a CSS transform).
 * Uses a viewport-clipped IntersectionObserver tightly boxed around the element's current rect,
 * re-armed on the next animation frame whenever the element moves. Partly clipped triggers stay
 * watched by bracketing their visible intersectionRatio and relaxing the inset opposite clipped
 * edges.
 */
function observeElementMove(
  element: HTMLElement,
  onMove: () => void,
): { rearm: (knownRect?: { x: number; y: number } | null) => void; dispose: () => void } {
  if (typeof IntersectionObserver === "undefined" || typeof document === "undefined") {
    return { rearm: () => {}, dispose: () => {} };
  }

  let io: IntersectionObserver | null = null;
  let rearmFrame: number | null = null;
  let disposed = false;
  let lastKnownRect: { x: number; y: number } | null = null;

  const hasMovedFrom = (prev: { x: number; y: number } | null, next: DOMRect): boolean => {
    if (!prev) return false;
    return (
      Math.abs(next.x - prev.x) >= MOVE_EPSILON_PX || Math.abs(next.y - prev.y) >= MOVE_EPSILON_PX
    );
  };

  const cleanupObserver = () => {
    io?.disconnect();
    io = null;
    if (rearmFrame !== null) {
      cancelAnimationFrame(rearmFrame);
      rearmFrame = null;
    }
  };

  const scheduleArm = (config: MoveArmConfig = { slack: 0 }) => {
    if (disposed) return;
    if (rearmFrame !== null) {
      cancelAnimationFrame(rearmFrame);
    }
    rearmFrame = requestAnimationFrame(() => {
      rearmFrame = null;
      arm(config);
    });
  };

  const arm = (config: MoveArmConfig = { slack: 0 }) => {
    if (disposed || !element.isConnected) return;
    cleanupObserver();

    const root = document.documentElement;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    // Catch moves that occurred while the observer was re-arming between frames.
    if (hasMovedFrom(lastKnownRect, rect)) {
      lastKnownRect = { x: rect.x, y: rect.y };
      onMove();
    } else {
      lastKnownRect = { x: rect.x, y: rect.y };
    }

    const { slack, clipped } = config;
    const insetTop = clipped?.relaxTop ? 0 : Math.max(0, Math.floor(rect.top) - slack);
    const insetLeft = clipped?.relaxLeft ? 0 : Math.max(0, Math.floor(rect.left) - slack);
    const insetRight = clipped?.relaxRight
      ? 0
      : Math.max(0, Math.floor(root.clientWidth - rect.right) - slack);
    const insetBottom = clipped?.relaxBottom
      ? 0
      : Math.max(0, Math.floor(root.clientHeight - rect.bottom) - slack);
    const rootMargin =
      clipped && clipped.ratio <= 0
        ? "0px"
        : `${-insetTop}px ${-insetRight}px ${-insetBottom}px ${-insetLeft}px`;
    const threshold = clipped ? buildClippedThreshold(clipped.ratio) : 1;
    const armedRect = { x: rect.x, y: rect.y };
    let firstRun = true;

    io = new IntersectionObserver(
      (entries) => {
        if (disposed) return;
        const entry = entries[0];
        const ratio = entry?.intersectionRatio ?? 1;
        if (firstRun) {
          firstRun = false;
          if (!clipped && ratio < 1) {
            io?.disconnect();
            io = null;
            if (slack === 0) {
              // Sub-pixel coordinates can produce ratio < 1 at slack 0; retry once with 1px slack.
              scheduleArm({ slack: 1 });
            } else if (entry) {
              // Genuinely clipped by a scroll container or viewport edge: bracket the visible ratio.
              scheduleArm({ slack: 1, clipped: detectClippedEdges(entry, rect) });
            }
          }
          return;
        }
        const nextRect = element.getBoundingClientRect();
        const moved = hasMovedFrom(armedRect, nextRect);
        lastKnownRect = { x: nextRect.x, y: nextRect.y };
        io?.disconnect();
        io = null;
        if (moved) {
          onMove();
        }
        scheduleArm({ slack: 0 });
      },
      { root: document, rootMargin, threshold },
    );

    io.observe(element);
  };

  arm({ slack: 0 });

  return {
    rearm: (knownRect?: { x: number; y: number } | null) => {
      if (disposed) return;
      if (knownRect) {
        lastKnownRect = knownRect;
      } else if (element.isConnected) {
        const rect = element.getBoundingClientRect();
        lastKnownRect = { x: rect.x, y: rect.y };
      }
      io?.disconnect();
      io = null;
      scheduleArm({ slack: 0 });
    },
    dispose: () => {
      disposed = true;
      cleanupObserver();
    },
  };
}

/**
 * Observes every DOM layout source that can change an anchored surface's placement:
 * - `ResizeObserver` over `anchor`, `anchor` ancestors, `host`, `host` ancestors, and `surface`
 *   (runs after layout and before paint, so `sync: true` paints the new position with 0-frame lag),
 * - `IntersectionObserver` move detection on `anchor` for sibling/transform shifts inside
 *   fixed-size containers,
 * - `window` and `visualViewport` resize events.
 */
export function useAnchorLayoutObserver({
  enabled,
  anchorRef,
  hostRef,
  surfaceRef,
  onLayoutChange,
  sync = false,
}: AnchorLayoutObserverOptions): void {
  const callbackRef = useRef(onLayoutChange);
  useLayoutEffect(() => {
    callbackRef.current = onLayoutChange;
  });

  useLayoutEffect(() => {
    if (!enabled || typeof window === "undefined") return undefined;

    const anchor = asHtmlElement(anchorRef.current);
    const host = hostRef ? asHtmlElement(hostRef.current) : null;
    const surface = surfaceRef ? asHtmlElement(surfaceRef.current) : null;

    let flushing = false;
    const notify = (useFlushSync: boolean) => {
      if (useFlushSync && !flushing) {
        flushing = true;
        try {
          flushSync(() => callbackRef.current());
        } finally {
          flushing = false;
        }
      } else {
        callbackRef.current();
      }
    };

    const moveObserver = anchor
      ? observeElementMove(anchor, () => {
          notify(false);
        })
      : undefined;

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      const targets = new Set<Element>();
      collectBoxAndAncestors(targets, anchor);
      collectBoxAndAncestors(targets, host);
      if (surface) targets.add(surface);
      if (targets.size === 0 && typeof document !== "undefined" && document.documentElement) {
        targets.add(document.documentElement);
      }

      resizeObserver = new ResizeObserver(() => {
        // Read anchor's clean post-layout rect BEFORE notify(sync) mutates surface inline styles,
        // avoiding a forced second layout recalc on the same frame.
        const preFlushRect = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
        notify(sync);
        moveObserver?.rearm(preFlushRect ? { x: preFlushRect.x, y: preFlushRect.y } : null);
      });
      for (const target of targets) {
        resizeObserver.observe(target);
      }
    }

    const handleViewportResize = () => {
      notify(false);
      moveObserver?.rearm();
    };

    window.addEventListener("resize", handleViewportResize);
    window.visualViewport?.addEventListener("resize", handleViewportResize);

    return () => {
      resizeObserver?.disconnect();
      moveObserver?.dispose();
      window.removeEventListener("resize", handleViewportResize);
      window.visualViewport?.removeEventListener("resize", handleViewportResize);
    };
  }, [anchorRef, enabled, hostRef, surfaceRef, sync]);
}
