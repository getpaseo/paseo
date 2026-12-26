import { useMemo, type ReactNode } from "react";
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
import type { SwitchCoverCommand, SwitchPresentation } from "./workspace-switch";

/** Switches that finish sooner than this never show a spinner behind the closing drawer. */
export const SWITCH_SPINNER_DELAY_MS = 180;

export interface SwitchCoverSurfaceState {
  covering: SharedValue<boolean>;
  spinnerOpacity: SharedValue<number>;
}

export interface SwitchCoverSurfaceDriver {
  state: SwitchCoverSurfaceState;
  present(next: SwitchPresentation): void;
  onCoverCommand?(command: SwitchCoverCommand): void;
}

export interface SwitchMountMarkerProps {
  switchId: number;
  liftOnMount: boolean;
}

function applySwitchPresentation(
  covering: SharedValue<boolean>,
  spinnerOpacity: SharedValue<number>,
  nextCovering: boolean,
): void {
  "worklet";
  covering.value = nextCovering;
  // The delay is not motion, so reduced-motion settings must not skip it.
  spinnerOpacity.value = nextCovering
    ? withDelay(
        SWITCH_SPINNER_DELAY_MS,
        withTiming(1, { duration: 0, reduceMotion: ReduceMotion.Never }),
        ReduceMotion.Never,
      )
    : 0;
}

export function useSwitchCoverSurfaceDriver(): SwitchCoverSurfaceDriver {
  const covering = useSharedValue(false);
  const spinnerOpacity = useSharedValue(0);

  return useMemo(
    () => ({
      state: { covering, spinnerOpacity },
      present(next: SwitchPresentation) {
        applySwitchPresentation(covering, spinnerOpacity, next.covering);
      },
    }),
    [covering, spinnerOpacity],
  );
}

export function SwitchCoverDeckView({
  state: { covering, spinnerOpacity },
  children,
}: {
  state: SwitchCoverSurfaceState;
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
