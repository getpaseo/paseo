import { memo } from "react";
import { View } from "react-native";
import { useIndicatorMotion } from "@/components/indicator-motion";
import { type IndicatorLoop, useIndicatorLoop } from "@/components/indicator-motion/loop.web";
import {
  StatusRingFrame,
  type StatusRingProps,
  rotatorStyles,
  styles,
} from "@/components/status-ring/frame";
import { STATUS_RING_PERIOD_MS, STATUS_RING_STEPS } from "@/components/status-ring/geometry";

// A sidebar full of agents can hold dozens of rings at once; the shared phase keeps them turning as
// one, and a row that appears mid-flight lands in step with the rings already turning.
const TURNING: IndicatorLoop = {
  keyframes: [
    { transform: "rotate(0deg)", easing: `steps(${STATUS_RING_STEPS})` },
    { transform: "rotate(360deg)" },
  ],
  durationMs: STATUS_RING_PERIOD_MS,
  phase: "shared",
};

/** Web running indicator. The browser's compositor turns the quarter; see `loop.web.ts`. */
export const StatusRing = memo(function StatusRing({ backdrop }: StatusRingProps) {
  const moving = useIndicatorMotion() === "moving";
  const rotatorRef = useIndicatorLoop(moving ? TURNING : null);

  return (
    <StatusRingFrame backdrop={backdrop}>
      <View ref={rotatorRef} style={rotatorStyles.rotator}>
        <View style={styles.arc} />
      </View>
    </StatusRingFrame>
  );
});
