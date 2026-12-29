import { View, type ViewStyle } from "react-native";
import { useIndicatorMotion } from "@/components/indicator-motion";
import { type IndicatorLoop, useIndicatorLoop } from "@/components/indicator-motion/loop.web";
import { type SyncedLoaderProps, useSyncedLoaderLayout } from "./layout";
import {
  SYNCED_LOADER_DOT_COUNT,
  SYNCED_LOADER_DURATION_MS,
  SYNCED_LOADER_RESTING_STEP,
  getSyncedLoaderDotOpacity,
} from "./state";

const DOTS = Array.from({ length: SYNCED_LOADER_DOT_COUNT }, (_, dot) => dot);

// One keyframe per step, held until the next: `step-end` makes the opacity jump instead of fade.
// The shared phase keeps every loader in the app on the same step.
const BLINKING: IndicatorLoop[] = DOTS.map((dot) => ({
  keyframes: [
    ...DOTS.map((step) => ({
      offset: step / SYNCED_LOADER_DOT_COUNT,
      opacity: getSyncedLoaderDotOpacity(step, dot),
      easing: "step-end",
    })),
    { offset: 1, opacity: getSyncedLoaderDotOpacity(0, dot) },
  ],
  durationMs: SYNCED_LOADER_DURATION_MS,
  phase: "shared",
}));

const RESTING = DOTS.map(
  (dot): ViewStyle => ({ opacity: getSyncedLoaderDotOpacity(SYNCED_LOADER_RESTING_STEP, dot) }),
);

/**
 * Web loader. Each dot steps through its six opacities on the browser's compositor, which draws a
 * frame when a step changes and nothing in between; see `loop.web.ts`.
 */
export function SyncedLoader(props: SyncedLoaderProps) {
  const layout = useSyncedLoaderLayout(props);
  const moving = useIndicatorMotion() === "moving";

  return (
    <View style={layout.container} testID="synced-loader">
      <View style={layout.grid}>
        {DOTS.map((dot) => (
          <Dot key={dot} dot={dot} style={layout.dots[dot]} moving={moving} />
        ))}
      </View>
    </View>
  );
}

function Dot({ dot, style, moving }: { dot: number; style: ViewStyle; moving: boolean }) {
  const dotRef = useIndicatorLoop(moving ? BLINKING[dot] : null);
  return <View ref={dotRef} style={[style, RESTING[dot]]} testID="synced-loader-dot" />;
}
