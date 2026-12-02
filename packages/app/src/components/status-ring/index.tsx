import { memo } from "react";
import { Animated, View } from "react-native";
import { useIndicatorMotion } from "@/components/indicator-motion";
import { sharedIndicatorClock, useRunningClock } from "@/components/indicator-motion/clock";
import {
  StatusRingFrame,
  type StatusRingProps,
  rotatorStyles,
  styles,
} from "@/components/status-ring/frame";
import { STATUS_RING_PERIOD_MS, STATUS_RING_STEPS } from "@/components/status-ring/geometry";

// One rotation for every ring in the app, so a row that appears mid-flight lands in step with the
// rings already turning.
const rotation = sharedIndicatorClock
  .cycle(STATUS_RING_PERIOD_MS, { steps: STATUS_RING_STEPS })
  .interpolate({
    inputRange: [0, STATUS_RING_PERIOD_MS],
    outputRange: ["0deg", "360deg"],
  });
const turning = { transform: [{ rotate: rotation }] };

/** Native running indicator. The native animation driver turns the quarter; see `clock.ts`. */
export const StatusRing = memo(function StatusRing({ backdrop }: StatusRingProps) {
  const motion = useIndicatorMotion();
  useRunningClock(sharedIndicatorClock, motion === "moving");

  return (
    <StatusRingFrame backdrop={backdrop}>
      <Animated.View style={[rotatorStyles.rotator, motion !== "resting" && turning]}>
        <View style={styles.arc} />
      </Animated.View>
    </StatusRingFrame>
  );
});
