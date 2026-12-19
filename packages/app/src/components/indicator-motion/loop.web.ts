import { useLayoutEffect, useRef, type RefObject } from "react";
import type { View } from "react-native";
import { INDICATOR_STEP_MS } from "./steps";

// Where the step grid starts on the document timeline. Browsers stamp a frame at a whole number of
// microseconds, often coarsened to 5 or 100. Each loop works out a step boundary from its own
// duration, so floating-point rounding can put a boundary that falls exactly on a frame's stamp
// before that frame for one loop and after it for another: the two then turn over on consecutive
// frames, and the window draws one more. Every third boundary of a grid from 0 is a whole number of
// milliseconds and so falls on a stamp. Starting the grid 2.5 µs in keeps every boundary at least
// a sixth of a microsecond from any stamp, far beyond the rounding.
const STEP_GRID_ORIGIN_MS = 0.0025;

export interface IndicatorLoop {
  /** One cycle. Keep the array's identity stable: a new array restarts the loop. */
  keyframes: Keyframe[];
  durationMs: number;
  /**
   * `shared` puts every instance at the same point of the cycle, wherever and whenever it mounted:
   * the loop counts from the step grid's origin instead of from its own start. `own` starts
   * the cycle at the step of the indicator step grid the loop starts in, so a stepped loop turns
   * over with every other; see `steps.ts`.
   */
  phase: "shared" | "own";
}

// The start of the step of the indicator step grid the document timeline is in now.
function currentStepStartMs(): number {
  const sinceOrigin = Number(document.timeline.currentTime ?? 0) - STEP_GRID_ORIGIN_MS;
  return STEP_GRID_ORIGIN_MS + Math.floor(sinceOrigin / INDICATOR_STEP_MS) * INDICATOR_STEP_MS;
}

/**
 * Repeats `loop` on the element the returned ref is attached to, for as long as `loop` is given.
 *
 * The browser's animation engine runs it. A loop over `transform` or `opacity` is carried by the
 * compositor, so the page does no work per frame: no script, no style, no paint.
 *
 * It is declared through the Web Animations API, not a CSS `@keyframes` rule, on purpose. A CSS
 * animation fires `animationiteration`, React listens for that event at the root, and a document
 * with a listener for it makes Chromium bring the main thread up around the end of every cycle of
 * every CSS animation. A script-declared animation has no such event and never wakes it.
 */
export function useIndicatorLoop(loop: IndicatorLoop | null): RefObject<View | null> {
  const target = useRef<View | null>(null);

  useLayoutEffect(() => {
    const element: unknown = target.current;
    if (!loop || !(element instanceof HTMLElement)) {
      return;
    }
    const animation = element.animate(loop.keyframes, {
      duration: loop.durationMs,
      iterations: Number.POSITIVE_INFINITY,
    });
    // An explicit start also keeps loops that start in the same commit exactly together.
    animation.startTime = loop.phase === "shared" ? STEP_GRID_ORIGIN_MS : currentStepStartMs();
    return () => {
      animation.cancel();
    };
  }, [loop]);

  return target;
}
