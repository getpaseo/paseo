import { useContext, useEffect, useMemo, type Ref } from "react";
import { Animated, StyleSheet, useAnimatedValue, View, type ViewProps } from "react-native";
import { useKeyboardAnimation } from "react-native-keyboard-controller";
import { KeyboardTargetRawHeightContext, type RawKeyboardTranslateViewProps } from "./context";
import { resolveRawKeyboardLift } from "./policy";

export type { RawKeyboardTranslateViewProps };

function RawRestingFrame({
  restingTranslateY,
  style,
  ...props
}: ViewProps & { restingTranslateY: number; ref?: Ref<View> }) {
  const resting = useMemo(
    () => ({ ...StyleSheet.flatten(style), transform: [{ translateY: restingTranslateY }] }),
    [restingTranslateY, style],
  );
  return <View {...props} style={resting} />;
}

const DrivenRawFrame = Animated.createAnimatedComponent(RawRestingFrame);

/** Translates a window-anchored view on iOS's native keyboard curve using raw keyboard height. */
export function RawKeyboardTranslateView({
  children,
  enabled = true,
  bottomClearance = 0,
  keyboardGap = 0,
  style,
  ...props
}: RawKeyboardTranslateViewProps) {
  const { height } = useKeyboardAnimation();
  const translateY = useMemo(() => {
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
  }, [bottomClearance, height, keyboardGap]);

  const enabledValue = useAnimatedValue(enabled ? 1 : 0);
  const keyboardStyle = useMemo(
    () => ({ transform: [{ translateY: Animated.multiply(translateY, enabledValue) }] }),
    [enabledValue, translateY],
  );
  const combinedStyle = useMemo(() => [style, keyboardStyle], [keyboardStyle, style]);
  const targetRawHeight = useContext(KeyboardTargetRawHeightContext);
  const restingLift = resolveRawKeyboardLift({
    rawKeyboardHeight: targetRawHeight,
    enabled,
    bottomClearance,
    keyboardGap,
  });

  useEffect(() => {
    const frame = requestAnimationFrame(() => enabledValue.setValue(enabled ? 1 : 0));
    return () => cancelAnimationFrame(frame);
  }, [enabled, enabledValue, translateY]);

  return (
    <DrivenRawFrame style={combinedStyle} restingTranslateY={-restingLift} {...props}>
      {children}
    </DrivenRawFrame>
  );
}
