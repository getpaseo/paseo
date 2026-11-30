import { useEffect } from "react";
import { Animated } from "react-native";

// A decay that never slows is a clock: with a velocity of one unit per millisecond the value is the
// time since it started. Decay is the one native-driven animation that computes its value from the
// frame's timestamp instead of replaying a 60 fps recording, so the motion is exact at any refresh
// rate and never ends or loops.
const CLOCK_CONFIG = { velocity: 1, deceleration: 1 - 1e-12, useNativeDriver: true };

/**
 * Milliseconds, counted on the UI thread by React Native's native animation driver.
 *
 * Views bound to it are updated by the native driver directly. Nothing reaches the JS thread, React
 * does not render, and no shadow tree is committed — which is what a Reanimated shared value costs
 * on every frame it changes.
 */
export interface IndicatorClock {
  /** Where a cycle of `periodMs` currently is, as milliseconds into the cycle. */
  cycle(periodMs: number): Animated.AnimatedModulo<number>;
  /** Runs the clock until the returned function is called. It restarts from zero when idle. */
  run(): () => void;
}

export function createIndicatorClock(): IndicatorClock {
  const elapsedMs = new Animated.Value(0, { useNativeDriver: true });
  let runners = 0;
  let ticking: Animated.CompositeAnimation | null = null;

  return {
    cycle(periodMs) {
      return Animated.modulo(elapsedMs, periodMs);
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
