import { useEffect } from "react";
import { Animated, View } from "react-native";
import { useIndicatorMotion } from "@/components/indicator-motion";
import { type SyncedLoaderProps, useSyncedLoaderLayout } from "./layout";
import {
  SYNCED_LOADER_DOT_COUNT,
  SYNCED_LOADER_RESTING_STEP,
  getSyncedLoaderDotOpacity,
} from "./state";
import { createSyncedLoaderStepTicker } from "./step-ticker";

const DOTS = Array.from({ length: SYNCED_LOADER_DOT_COUNT }, (_, dot) => dot);
const STEPS = DOTS;

// The step every loader in the app is on. It lives in the native animation driver: setting it
// updates the dots on the UI thread without a React render or a shadow tree commit.
const step = new Animated.Value(SYNCED_LOADER_RESTING_STEP, { useNativeDriver: true });
const ticker = createSyncedLoaderStepTicker((nextStep) => step.setValue(nextStep));

const blinking = DOTS.map((dot) => ({
  opacity: step.interpolate({
    inputRange: STEPS,
    outputRange: STEPS.map((atStep) => getSyncedLoaderDotOpacity(atStep, dot)),
  }),
}));

const resting = DOTS.map((dot) => ({
  opacity: getSyncedLoaderDotOpacity(SYNCED_LOADER_RESTING_STEP, dot),
}));

/**
 * Native loader. The step changes six times a cycle, so a timer wakes the JS thread six times a
 * cycle and hands the step to the native animation driver. No frame callback runs between steps.
 */
export function SyncedLoader(props: SyncedLoaderProps) {
  const layout = useSyncedLoaderLayout(props);
  const motion = useIndicatorMotion();
  const dots = motion === "resting" ? resting : blinking;
  const moving = motion === "moving";

  useEffect(() => {
    if (!moving) return;
    return ticker.run();
  }, [moving]);

  return (
    <View style={layout.container} testID="synced-loader">
      <View style={layout.grid}>
        {DOTS.map((dot) => (
          <Animated.View
            key={dot}
            style={[layout.dots[dot], dots[dot]]}
            testID="synced-loader-dot"
          />
        ))}
      </View>
    </View>
  );
}
