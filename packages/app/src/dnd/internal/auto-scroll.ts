import type { WindowRect } from "../types";
import { pointInRect } from "./hit-test";
import type { SnapshottedScrollContainer } from "./types";

const NOMINAL_FRAME_MS = 1000 / 60;
const MAX_FRAME_DELTA_MS = 50;

export interface AutoScrollScheduler {
  requestFrame: (callback: (timestampMs: number) => void) => number;
  cancelFrame: (handle: number) => void;
}

export interface AutoScroller {
  updatePointer: (x: number, y: number) => void;
  stop: () => void;
  isRunning: () => boolean;
}

const DEFAULT_SCHEDULER: AutoScrollScheduler = {
  requestFrame: (cb) => globalThis.requestAnimationFrame(cb),
  cancelFrame: (id) => globalThis.cancelAnimationFrame(id),
};

export function computeContainerEdgeVelocity(
  container: {
    readonly axis: "vertical" | "horizontal";
    readonly rect: WindowRect;
    readonly edgePx: number;
    readonly maxSpeedPx: number;
  },
  x: number,
  y: number,
): number {
  const { rect, axis, edgePx, maxSpeedPx } = container;
  if (edgePx <= 0 || maxSpeedPx <= 0) return 0;
  if (!pointInRect(x, y, rect)) return 0;

  const coord = axis === "vertical" ? y : x;
  const start = axis === "vertical" ? rect.y : rect.x;
  const size = axis === "vertical" ? rect.height : rect.width;
  const edge = Math.min(edgePx, size / 2);
  if (edge <= 0) return 0;

  const distStart = coord - start;
  if (distStart < edge) return -((edge - distStart) / edge) * maxSpeedPx;
  const distEnd = start + size - coord;
  if (distEnd < edge) return ((edge - distEnd) / edge) * maxSpeedPx;
  return 0;
}

export function clampScrollOffset(
  offset: number,
  viewportSize: number,
  contentSize: number,
): number {
  const maxOffset = Math.max(0, contentSize - viewportSize);
  return Math.max(0, Math.min(maxOffset, offset));
}

export function createAutoScroller(options: {
  readonly getContainers: () => readonly SnapshottedScrollContainer[];
  readonly onApplyScrollOffset: (
    container: SnapshottedScrollContainer,
    nextOffset: number,
  ) => boolean;
  readonly scheduler?: AutoScrollScheduler;
}): AutoScroller {
  const scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
  let frameHandle: number | null = null;
  let lastTimestampMs: number | null = null;
  let pointerX = 0;
  let pointerY = 0;
  let hasPointer = false;

  function pendingOffset(c: SnapshottedScrollContainer, scale: number): number | null {
    if (c.registration.disabled) return null;
    const velocity = computeContainerEdgeVelocity(
      {
        axis: c.registration.axis,
        rect: c.rect,
        edgePx: c.registration.edgePx,
        maxSpeedPx: c.registration.maxSpeedPx,
      },
      pointerX,
      pointerY,
    );
    if (velocity === 0) return null;
    const nextOffset = clampScrollOffset(
      c.scrollOffset + velocity * scale,
      c.viewportSize,
      c.contentSize,
    );
    return nextOffset === c.scrollOffset ? null : nextOffset;
  }

  function canScrollAny(): boolean {
    return hasPointer && options.getContainers().some((c) => pendingOffset(c, 1) !== null);
  }

  function schedule(): void {
    if (frameHandle === null) frameHandle = scheduler.requestFrame(onFrame);
  }

  function onFrame(timestampMs: number): void {
    frameHandle = null;
    if (!hasPointer) return;
    const deltaMs =
      lastTimestampMs === null
        ? NOMINAL_FRAME_MS
        : Math.min(MAX_FRAME_DELTA_MS, Math.max(0, timestampMs - lastTimestampMs));
    lastTimestampMs = timestampMs;
    const scale = deltaMs / NOMINAL_FRAME_MS;

    let scrolledAny = false;
    for (const c of options.getContainers()) {
      const nextOffset = pendingOffset(c, scale);
      if (nextOffset === null) continue;
      if (options.onApplyScrollOffset(c, nextOffset)) {
        scrolledAny = true;
      }
    }

    if ((scrolledAny || scale === 0) && canScrollAny()) {
      schedule();
      return;
    }
    lastTimestampMs = null;
  }

  return {
    updatePointer(x, y) {
      pointerX = x;
      pointerY = y;
      hasPointer = true;
      if (canScrollAny()) {
        if (frameHandle === null) {
          lastTimestampMs = null;
          schedule();
        }
      } else if (frameHandle !== null) {
        scheduler.cancelFrame(frameHandle);
        frameHandle = null;
        lastTimestampMs = null;
      }
    },
    stop() {
      if (frameHandle !== null) {
        scheduler.cancelFrame(frameHandle);
        frameHandle = null;
      }
      lastTimestampMs = null;
      hasPointer = false;
    },
    isRunning: () => frameHandle !== null,
  };
}
