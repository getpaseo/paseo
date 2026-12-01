import { useEffect } from "react";
import { Animated } from "react-native";

// A decay that never slows is a clock: with a velocity of one unit per millisecond the value is the
// time since it started. Decay is the one native-driven animation that computes its value from the
// frame's timestamp instead of replaying a 60 fps recording, so the motion is exact at any refresh
// rate and never ends or loops.
const CLOCK_CONFIG = { velocity: 1, deceleration: 1 - 1e-12, useNativeDriver: true };

// The clock starts on a frame and advances a whole frame at a time, so at 60, 90 and 120 Hz a step
// that is a whole number of frames long would turn over exactly on a frame, and rounding would
// decide frame by frame which side of the step it fell on. Turning each step over this fraction of
// a step early puts the turn between two frames at all three rates.
const STEP_LEAD = 1 / 8;

/**
 * Milliseconds, counted on the UI thread by React Native's native animation driver.
 *
 * Views bound to it are updated by the native driver directly. Nothing reaches the JS thread, React
 * does not render, and no shadow tree is committed — which is what a Reanimated shared value costs
 * on every frame it changes.
 */
export interface IndicatorClock {
  /**
   * Where a cycle of `periodMs` currently is, as milliseconds into the cycle.
   *
   * With `steps`, the position holds at each of that many even steps instead of advancing every
   * frame. A view bound to a held position is not redrawn until the step turns over.
   */
  cycle(periodMs: number, steps?: number): Animated.AnimatedInterpolation<number>;
  /** Runs the clock until the returned function is called. It restarts from zero when idle. */
  run(): () => void;
}

export function createIndicatorClock(
  elapsedMs = new Animated.Value(0, { useNativeDriver: true }),
): IndicatorClock {
  let runners = 0;
  let ticking: Animated.CompositeAnimation | null = null;

  return {
    cycle(periodMs, steps) {
      if (!steps) {
        return Animated.modulo(elapsedMs, periodMs);
      }
      const stepMs = periodMs / steps;
      const position = Animated.modulo(Animated.add(elapsedMs, stepMs * STEP_LEAD), periodMs);
      return Animated.subtract(position, Animated.modulo(position, stepMs));
    },
    run() {
      runners += 1;
      if (!ticking) {
        elapsedMs.setValue(0);
        ticking = Animated.decay(elapsedMs, CLOCK_CONFIG);
        ticking.start();
      }
      return () => {
        runners -= 1;
        if (runners === 0) {
          ticking?.stop();
          ticking = null;
        }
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
