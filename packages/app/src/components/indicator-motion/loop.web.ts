import { useLayoutEffect, useRef, type RefObject } from "react";
import type { View } from "react-native";
import { INDICATOR_STEP_MS } from "./steps";

const TIMELINE_ORIGIN_MS = 0;

export interface IndicatorLoop {
  /** One cycle. Keep the array's identity stable: a new array restarts the loop. */
  keyframes: Keyframe[];
  durationMs: number;
  /**
   * `shared` puts every instance at the same point of the cycle, wherever and whenever it mounted:
   * the loop counts from the document timeline's origin instead of from its own start. `own` starts
   * the cycle at the step of the indicator step grid the loop starts in, so a stepped loop turns
   * over with every other; see `steps.ts`.
   */
  phase: "shared" | "own";
}

// The start of the step of the indicator step grid the document timeline is in now.
function currentStepStartMs(): number {
  const now = Number(document.timeline.currentTime ?? 0);
  return Math.floor(now / INDICATOR_STEP_MS) * INDICATOR_STEP_MS;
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
    animation.startTime = loop.phase === "shared" ? TIMELINE_ORIGIN_MS : currentStepStartMs();
    return () => {
      animation.cancel();
    };
  }, [loop]);

  return target;
}
