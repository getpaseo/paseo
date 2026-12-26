import { useEffect, useMemo, type ReactNode, type Ref } from "react";
import { Animated, StyleSheet, useAnimatedValue, View, type ViewProps } from "react-native";
import { useKeyboardAnimation } from "react-native-keyboard-controller";
import { useTargetRawKeyboardHeight } from "./context";
import { resolveRawKeyboardLift } from "./policy";

export interface RawKeyboardTranslateViewProps extends ViewProps {
  children: ReactNode;
  enabled?: boolean;
  /** Resting distance from this view's bottom edge to the window's bottom edge. */
  bottomMargin: number;
  /** Desired gap between this view's bottom edge and the open keyboard's top edge. */
  keyboardGap: number;
  /** Maximum upward lift in points, preventing collision with controls pinned above. */
  maxLift: number;
}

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

/**
 * UI-thread keyboard translation anchored to raw window keyboard height (without subtracting
 * bottom safe-area inset). Uses native-driver `Animated` on iOS to stay locked to UIKit's
 * keyboard curve and commits `restingTranslateY` to Fabric so lifted buttons stay tappable.
 */
export function RawKeyboardTranslateView({
  children,
  enabled = true,
  bottomMargin,
  keyboardGap,
  maxLift,
  style,
  ...props
}: RawKeyboardTranslateViewProps) {
  const { height } = useKeyboardAnimation();
  const clampedMaxLift = Math.max(0, maxLift);
  const clearanceBeforeLift = Math.max(0, bottomMargin - keyboardGap);
  const zeroLift = useAnimatedValue(0);

  const translateY = useMemo(() => {
    if (!(clampedMaxLift > 0)) {
      return zeroLift;
    }
    return Animated.add(height, clearanceBeforeLift).interpolate({
      inputRange: [-clampedMaxLift, 0],
      outputRange: [-clampedMaxLift, 0],
      extrapolate: "clamp",
    });
  }, [clampedMaxLift, clearanceBeforeLift, height, zeroLift]);

  const enabledValue = useAnimatedValue(enabled ? 1 : 0);
  const keyboardStyle = useMemo(
    () => ({ transform: [{ translateY: Animated.multiply(translateY, enabledValue) }] }),
    [enabledValue, translateY],
  );

  const targetRawKeyboardHeight = useTargetRawKeyboardHeight();
  const restingLift = resolveRawKeyboardLift({
    rawKeyboardHeight: targetRawKeyboardHeight,
    enabled,
    bottomMargin,
    keyboardGap,
    maxLift: clampedMaxLift,
  });

  useEffect(() => {
    const frame = requestAnimationFrame(() => enabledValue.setValue(enabled ? 1 : 0));
    return () => cancelAnimationFrame(frame);
  }, [enabled, enabledValue, translateY]);

  return (
    <DrivenRawFrame style={[style, keyboardStyle]} restingTranslateY={-restingLift} {...props}>
      {children}
    </DrivenRawFrame>
  );
}
