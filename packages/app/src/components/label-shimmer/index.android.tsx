import { memo, useMemo } from "react";
import { Animated, StyleSheet, Text, View } from "react-native";
import { useIndicatorMotion } from "@/components/indicator-motion";
import { sharedIndicatorClock, useRunningClock } from "@/components/indicator-motion/clock";
import { type LabelShimmerProps, getShimmerCycle } from "./sweep";

export { useLabelMeasurements } from "./measurements";

const PULSE_TEXT = { color: "#ffffff" };

// Plain React Native styles: the overlay is an `Animated.View` the native animation driver writes
// to, and a theme-tracked style on the same node gives it two writers. See docs/unistyles.md.
const styles = StyleSheet.create({
  overlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    flexDirection: "row",
    alignItems: "center",
    overflow: "hidden",
  },
  spacer: {
    flex: 1,
  },
});

/**
 * Android label shimmer: a gentle opacity pulse on the label text driven on the shared native
 * indicator clock. Avoids `@react-native-masked-view/masked-view` (which allocates a full-row
 * software/offscreen alpha layer and triggers a `drawLayer [a]` composite on every step on
 * Android tablets).
 */
export const LabelShimmer = memo(function LabelShimmer({
  label,
  secondaryLabel,
  labelStyle,
  secondaryLabelStyle,
  measurements,
}: LabelShimmerProps) {
  const { rowSize } = measurements;
  const measured = rowSize.width > 0 && rowSize.height > 0;
  const motion = useIndicatorMotion();
  const pulsing = motion !== "resting" && measured;
  useRunningClock(sharedIndicatorClock, motion === "moving" && measured);

  const { durationMs, steps } = getShimmerCycle(label, secondaryLabel);
  const pulseStyle = useMemo(
    () =>
      pulsing
        ? [
            styles.overlay,
            {
              opacity: sharedIndicatorClock.cycle(durationMs, { steps, phase: "own" }).interpolate({
                inputRange: [0, durationMs / 2, durationMs],
                outputRange: [0, 0.55, 0],
              }),
            },
          ]
        : null,
    [durationMs, pulsing, steps],
  );

  if (!pulsing) {
    return null;
  }

  return (
    <Animated.View pointerEvents="none" style={pulseStyle}>
      <Text style={[labelStyle, PULSE_TEXT]} numberOfLines={1}>
        {label}
      </Text>
      {secondaryLabel ? (
        <Text style={[secondaryLabelStyle, PULSE_TEXT]} numberOfLines={1}>
          {secondaryLabel}
        </Text>
      ) : (
        <View style={styles.spacer} />
      )}
    </Animated.View>
  );
});
