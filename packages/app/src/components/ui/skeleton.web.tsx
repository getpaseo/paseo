import { useMemo } from "react";
import { type StyleProp, View, type ViewStyle } from "react-native";
import { useIndicatorMotion } from "@/components/indicator-motion";
import { type IndicatorLoop, useIndicatorLoop } from "@/components/indicator-motion/loop.web";

const RESTING_STYLE: ViewStyle = { opacity: 0.4 };

// Compositor-driven opacity pulse matching native's 2000ms 0.4 <-> 0.8 cycle. Running this
// through WAAPI instead of RN Web's Animated.loop avoids 60fps React commits that starve
// concurrent Suspense retries on slow CPUs.
const SKELETON_PULSE_LOOP: IndicatorLoop = {
  keyframes: [{ opacity: 0.4 }, { opacity: 0.8 }, { opacity: 0.4 }],
  durationMs: 2000,
  phase: "shared",
};

/**
 * Shared motion signal per skeleton so shapes move together on the compositor.
 * Matches `skeleton.native.tsx`'s hook/shape contract; Metro selects `.web.tsx` before `.tsx`.
 */
export function useSkeletonPulse(): boolean {
  return useIndicatorMotion() === "moving";
}

/** A placeholder shape; `style` sets its size, radius and color. */
export function SkeletonPulse({ pulse, style }: { pulse: boolean; style: StyleProp<ViewStyle> }) {
  const targetRef = useIndicatorLoop(pulse ? SKELETON_PULSE_LOOP : null);
  const pulseStyle = useMemo(() => [style, RESTING_STYLE], [style]);
  return <View ref={targetRef} style={pulseStyle} />;
}
