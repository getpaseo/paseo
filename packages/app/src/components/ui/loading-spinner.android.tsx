import React, { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Animated, StyleSheet, View, type ActivityIndicatorProps } from "react-native";
import { useIndicatorMotion } from "@/components/indicator-motion";
import { sharedIndicatorClock, useRunningClock } from "@/components/indicator-motion/clock";
import { STATUS_RING_PERIOD_MS, STATUS_RING_STEPS } from "@/components/status-ring/geometry";

interface LoadingSpinnerProps {
  color: string;
  size?: ActivityIndicatorProps["size"];
  style?: ActivityIndicatorProps["style"];
  /** What is loading. Screen readers announce "Loading" when this is absent. */
  accessibilityLabel?: string;
}

const sharedRotation = sharedIndicatorClock
  .cycle(STATUS_RING_PERIOD_MS, { steps: STATUS_RING_STEPS })
  .interpolate({
    inputRange: [0, STATUS_RING_PERIOD_MS],
    outputRange: ["0deg", "360deg"],
  });

const turningTransform = { transform: [{ rotate: sharedRotation }] };

function resolveSpinnerDiameter(size: ActivityIndicatorProps["size"]): number {
  if (typeof size === "number" && Number.isFinite(size) && size > 0) {
    return size;
  }
  return size === "large" ? 32 : 18;
}

const styles = StyleSheet.create({
  frame: {
    alignItems: "center",
    justifyContent: "center",
  },
  ring: {
    position: "absolute",
    top: 0,
    left: 0,
  },
});

/**
 * Android loading spinner driven on the shared stepped native indicator clock.
 * Replaces `android.widget.ProgressBar` so loading indicators do not trigger 60fps
 * `VectorDrawable repaint` and `computePalette` work on the UI/RenderThread.
 */
export function LoadingSpinner({
  color,
  size = "small",
  style,
  accessibilityLabel,
}: LoadingSpinnerProps) {
  const { t } = useTranslation();
  const motion = useIndicatorMotion();
  useRunningClock(sharedIndicatorClock, motion === "moving");

  const diameter = resolveSpinnerDiameter(size);
  const strokeWidth = Math.max(1.5, Math.round((diameter / 9) * 2) / 2);
  const ringGeometry = useMemo(
    () => ({
      width: diameter,
      height: diameter,
      borderRadius: diameter / 2,
      borderWidth: strokeWidth,
    }),
    [diameter, strokeWidth],
  );

  return (
    <View
      style={[styles.frame, { width: diameter, height: diameter }, style]}
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel ?? t("common.loading")}
    >
      <View style={[styles.ring, ringGeometry, { borderColor: color, opacity: 0.25 }]} />
      <Animated.View
        style={[
          styles.ring,
          ringGeometry,
          { borderColor: "transparent", borderTopColor: color },
          motion !== "resting" && turningTransform,
        ]}
      />
    </View>
  );
}
