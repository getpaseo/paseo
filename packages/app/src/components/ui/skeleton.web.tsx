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

/** Opaque handle shared by a skeleton's shapes so they animate in lockstep. */
class SkeletonPulseHandle {
  readonly #moving: boolean;

  constructor(moving: boolean) {
    this.#moving = moving;
  }

  static isMoving(handle: SkeletonPulseHandle): boolean {
    return handle.#moving;
  }
}

export type { SkeletonPulseHandle };

const MOVING_HANDLE = new SkeletonPulseHandle(true);
const STILL_HANDLE = new SkeletonPulseHandle(false);

/**
 * Shared motion signal per skeleton so shapes move together on the compositor.
 * Matches `skeleton.native.tsx`'s hook/shape contract; Metro selects `.web.tsx` before `.tsx`.
 */
export function useSkeletonPulse(): SkeletonPulseHandle {
  return useIndicatorMotion() === "moving" ? MOVING_HANDLE : STILL_HANDLE;
}

/** A placeholder shape; `style` sets its size, radius and color. */
export function SkeletonPulse({
  pulse,
  style,
  testID = "skeleton-pulse",
}: {
  pulse: SkeletonPulseHandle;
  style: StyleProp<ViewStyle>;
  testID?: string;
}) {
  let loop: IndicatorLoop | null = null;
  if (SkeletonPulseHandle.isMoving(pulse)) {
    loop = SKELETON_PULSE_LOOP;
  }
  const targetRef = useIndicatorLoop(loop);
  const pulseStyle = useMemo(() => [style, RESTING_STYLE], [style]);
  return <View ref={targetRef} style={pulseStyle} testID={testID} />;
}
