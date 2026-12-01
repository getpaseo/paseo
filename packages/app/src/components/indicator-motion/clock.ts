import { useEffect } from "react";
import { Animated, Easing } from "react-native";

// The clock counts time in spans this long: a linear timing of one unit per millisecond, which the
// native driver reads off the frame's timestamp. Only the end of a span comes back to the JS
// thread, which starts the next one where that one ended.
//
// A decay that never slows would count without spans, but the driver ends a decay whose value did
// not move between two frames, and two frames that carry the same millisecond are enough. A timing
// has no such check.
//
// The timing is sent to the driver as one value for every 60th of a second, so a longer span costs
// more each time the clock starts.
const SPAN_MS = 10 * 60 * 1000;

// The clock starts on a frame and advances a whole frame at a time, so at 60, 90 and 120 Hz a step
// that is a whole number of frames long would turn over exactly on a frame, and rounding would
// decide frame by frame which side of the step it fell on. Turning each step over this fraction of
// a step early puts the turn between two frames at all three rates.
const STEP_LEAD = 1 / 8;

/**
 * Milliseconds for which the clock has run, counted on the UI thread by React Native's native
 * animation driver.
 *
 * Views bound to it are updated by the native driver directly. Nothing reaches the JS thread, React
 * does not render, and no shadow tree is committed — which is what a Reanimated shared value costs
 * on every frame it changes.
 */
export interface CycleOptions {
  /**
   * Hold the position at each of this many even steps instead of advancing it every frame. A view
   * bound to a held position is not redrawn until the step turns over.
   */
  steps?: number;
  /**
   * `shared`, the default, counts the cycle from the clock's start, so every cycle of the same
   * length is at the same point. `own` starts the cycle at the clock's latest step, so it begins at
   * its first position; it still turns over with every other cycle of the same step length.
   */
  phase?: "shared" | "own";
}

export interface IndicatorClock {
  /** Where a cycle of `periodMs` currently is, as milliseconds into the cycle. */
  cycle(periodMs: number, options?: CycleOptions): Animated.AnimatedInterpolation<number>;
  /**
   * Runs the clock until the returned function is called. A clock nobody runs holds its time, and
   * counts on from it when it runs again, so a view bound to it stays where it stopped.
   */
  run(): () => void;
}

/** What advances the clock's value through one span, or until it is stopped. */
export interface ClockDriver {
  start(onEnd: (result: { finished: boolean }) => void): void;
  /** Stops counting, then reports the time the clock stopped at. */
  stop(onHeld: (heldMs: number) => void): void;
}

function countSpan(elapsedMs: Animated.Value, fromMs: number): ClockDriver {
  const span = Animated.timing(elapsedMs, {
    toValue: fromMs + SPAN_MS,
    duration: SPAN_MS,
    easing: Easing.linear,
    useNativeDriver: true,
  });
  return {
    start: (onEnd) => span.start(onEnd),
    stop: (onHeld) => elapsedMs.stopAnimation(onHeld),
  };
}

/**
 * The native driver owns the clock's time: the JS thread never sets it, only starts and stops the
 * counting. `now` lets the JS thread follow along. The native driver starts counting a frame or two
 * after it is asked, so a cycle with its own phase can start a step into its pass, or a step
 * before it; the run-in before the first position hides either.
 */
export function createIndicatorClock(
  elapsedMs = new Animated.Value(0, { useNativeDriver: true }),
  now: () => number = () => performance.now(),
  drive: (elapsedMs: Animated.Value, fromMs: number) => ClockDriver = countSpan,
): IndicatorClock {
  let runners = 0;
  let ticking: ClockDriver | null = null;
  // While the clock counts: when, on the JS thread, it read zero.
  let zeroAtMs = 0;
  // While it does not: the time it holds.
  let heldMs = 0;
  let lastStopped: ClockDriver | null = null;

  function currentStepStartMs(stepMs: number): number {
    const elapsed = ticking ? now() - zeroAtMs : heldMs;
    return Math.floor(elapsed / stepMs) * stepMs;
  }

  function count(fromMs: number) {
    zeroAtMs = now() - fromMs;
    const driver = drive(elapsedMs, fromMs);
    ticking = driver;
    driver.start(({ finished }) => {
      if (finished && ticking === driver) count(fromMs + SPAN_MS);
    });
  }

  function hold() {
    if (runners > 0 || !ticking) return;
    const stopped = ticking;
    ticking = null;
    lastStopped = stopped;
    // The JS thread's reading stands until the native driver reports its own.
    heldMs = now() - zeroAtMs;
    stopped.stop((reportedMs) => {
      if (!ticking && lastStopped === stopped) heldMs = reportedMs;
    });
  }

  return {
    cycle(periodMs, { steps, phase = "shared" } = {}) {
      const stepMs = steps ? periodMs / steps : 0;
      const lead = stepMs * STEP_LEAD;
      // Shift by a whole number of steps, forwards, so the position never goes negative.
      const shift = phase === "own" ? periodMs - (currentStepStartMs(stepMs || 1) % periodMs) : 0;
      const position = Animated.modulo(Animated.add(elapsedMs, lead + shift), periodMs);
      if (!steps) {
        return position;
      }
      return Animated.subtract(position, Animated.modulo(position, stepMs));
    },
    run() {
      runners += 1;
      if (!ticking) {
        count(heldMs);
      }
      return () => {
        runners -= 1;
        // One commit can take the last indicator away and bring another, as when a panel replaces
        // another. Stopping after the commit keeps the clock counting through that.
        if (runners === 0) queueMicrotask(hold);
      };
    },
  };
}

/** One clock for indicators that must move as one, wherever they are on screen. */
export const sharedIndicatorClock = createIndicatorClock();

/** Runs the clock for as long as an indicator bound to it is moving. */
export function useRunningClock(clock: IndicatorClock, moving: boolean): void {
  useEffect(() => {
    if (!moving) return;
    return clock.run();
  }, [clock, moving]);
}
