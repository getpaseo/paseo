import { useState, type ReactNode } from "react";
import { StyleSheet as RNStyleSheet, View } from "react-native";
import Animated, {
  ReduceMotion,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import { LoadingState } from "@/components/ui/loading-state";
import type { SwitchCover } from "./workspace-switch";

/** Switches that finish sooner than this never show a spinner behind the closing drawer. */
export const SWITCH_SPINNER_DELAY_MS = 180;

export interface SwitchCoverSurface extends SwitchCover {
  covering: SharedValue<boolean>;
  spinnerOpacity: SharedValue<number>;
}

export interface SwitchMountMarkerProps {
  switchId: number;
  liftOnMount: boolean;
}

function createReanimatedSwitchCover(
  covering: SharedValue<boolean>,
  spinnerOpacity: SharedValue<number>,
): SwitchCoverSurface {
  let coveredId = 0;
  function forceLift(id: number): void {
    if (coveredId !== id) return;
    coveredId = 0;
    covering.value = false;
    spinnerOpacity.value = 0;
  }
  return {
    covering,
    spinnerOpacity,
    show(id) {
      const wasCovering = coveredId !== 0;
      coveredId = id;
      if (wasCovering) return;
      covering.value = true;
      // The delay is not motion, so reduced-motion settings must not skip it.
      spinnerOpacity.value = withDelay(
        SWITCH_SPINNER_DELAY_MS,
        withTiming(1, { duration: 0, reduceMotion: ReduceMotion.Never }),
        ReduceMotion.Never,
      );
    },
    requestLift(id, laidOut) {
      void laidOut.then(() => forceLift(id));
    },
    forceLift,
  };
}

export function useSwitchCoverSurface(): SwitchCoverSurface {
  const covering = useSharedValue(false);
  const spinnerOpacity = useSharedValue(0);
  const [cover] = useState(() => createReanimatedSwitchCover(covering, spinnerOpacity));
  return cover;
}

export function SwitchCoverDeckView({
  cover: { covering, spinnerOpacity },
  children,
}: {
  cover: SwitchCoverSurface;
  children: ReactNode;
}) {
  const deckProps = useAnimatedProps(
    () => ({
      pointerEvents: covering.value ? ("none" as const) : ("auto" as const),
      accessibilityElementsHidden: covering.value,
      importantForAccessibility: covering.value
        ? ("no-hide-descendants" as const)
        : ("auto" as const),
    }),
    null,
    undefined,
  );
  const maskStyle = useAnimatedStyle(
    () => ({
      opacity: covering.value ? 1 : 0,
      pointerEvents: covering.value ? ("auto" as const) : ("none" as const),
    }),
    [covering],
  );
  const maskProps = useAnimatedProps(
    () => ({
      accessibilityViewIsModal: covering.value,
      accessibilityElementsHidden: !covering.value,
      importantForAccessibility: covering.value
        ? ("auto" as const)
        : ("no-hide-descendants" as const),
    }),
    null,
    undefined,
  );
  const indicatorStyle = useAnimatedStyle(
    () => ({
      opacity: spinnerOpacity.value,
    }),
    [spinnerOpacity],
  );
  const indicatorProps = useAnimatedProps(
    () => ({
      accessibilityElementsHidden: !spinnerOpacity.value,
      importantForAccessibility: spinnerOpacity.value
        ? ("auto" as const)
        : ("no-hide-descendants" as const),
    }),
    null,
    undefined,
  );

  return (
    <View style={rnStyles.deck} collapsable={false}>
      <Animated.View style={rnStyles.deck} animatedProps={deckProps} collapsable={false}>
        {children}
      </Animated.View>
      <Animated.View
        testID="workspace-switch-mask"
        animatedProps={maskProps}
        style={[rnStyles.overlay, maskStyle]}
        collapsable={false}
      >
        <View style={styles.maskSurface} />
      </Animated.View>
      <Animated.View
        testID="workspace-switch-indicator-host"
        pointerEvents="none"
        animatedProps={indicatorProps}
        style={[rnStyles.overlay, indicatorStyle]}
        collapsable={false}
      >
        <LoadingState testID="workspace-switch-indicator" />
      </Animated.View>
    </View>
  );
}

/** No-op on web/GPUI where the Reanimated surface lifts directly in JS. */
export function SwitchMountMarker(_props: SwitchMountMarkerProps): null {
  return null;
}

const rnStyles = RNStyleSheet.create({
  deck: { flex: 1 },
  overlay: {
    ...RNStyleSheet.absoluteFill,
  },
});

const styles = StyleSheet.create((theme) => ({
  maskSurface: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
}));
