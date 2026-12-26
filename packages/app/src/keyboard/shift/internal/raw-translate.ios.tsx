import { useMemo } from "react";
import { Animated } from "react-native";
import { useKeyboardAnimation } from "react-native-keyboard-controller";
import { useRawKeyboardHeightState, type RawKeyboardTranslateViewProps } from "./context";
import { IosKeyboardDrivenFrame } from "./driven-frame.ios";
import { resolveRawKeyboardLift, shouldDriveRawKeyboardLift } from "./policy";

export type { RawKeyboardTranslateViewProps };

/** Builds the native-driver Animated translateY graph mirroring `resolveRawKeyboardLift`. */
export function buildRawKeyboardTranslateY(
  height: Animated.AnimatedInterpolation<number>,
  bottomClearance: number,
  keyboardGap: number,
): Animated.AnimatedNode {
  const netClearance = bottomClearance - keyboardGap;
  if (netClearance >= 0) {
    return Animated.add(height, netClearance).interpolate({
      inputRange: [-1, 0],
      outputRange: [-1, 0],
      extrapolateLeft: "extend",
      extrapolateRight: "clamp",
    });
  }
  const shortfall = -netClearance;
  const gap = height.interpolate({
    inputRange: [-shortfall, 0],
    outputRange: [-shortfall, 0],
    extrapolate: "clamp",
  });
  return Animated.add(height, gap);
}

/**
 * Translates a window-anchored view on iOS's native keyboard curve using raw keyboard height.
 * Gates the native driver on `reserved > 0` so filtered accessory bars (< 120pt) never bounce
 * controls while real keyboards track smoothly through both open and dismissal.
 */
export function RawKeyboardTranslateView({
  children,
  enabled = true,
  bottomClearance = 0,
  keyboardGap = 0,
  style,
  ...props
}: RawKeyboardTranslateViewProps) {
  const { height } = useKeyboardAnimation();
  const translateY = useMemo(
    () => buildRawKeyboardTranslateY(height, bottomClearance, keyboardGap),
    [bottomClearance, height, keyboardGap],
  );
  const { target, reserved } = useRawKeyboardHeightState();
  const active = shouldDriveRawKeyboardLift({ enabled, reservedRawHeight: reserved });
  const restingLift = resolveRawKeyboardLift({
    rawKeyboardHeight: target,
    enabled: active,
    bottomClearance,
    keyboardGap,
  });

  return (
    <IosKeyboardDrivenFrame
      translateY={translateY}
      enabled={active}
      restingLift={restingLift}
      style={style}
      {...props}
    >
      {children}
    </IosKeyboardDrivenFrame>
  );
}
