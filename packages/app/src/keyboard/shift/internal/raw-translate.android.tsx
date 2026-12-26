import type { ReactNode } from "react";
import type { ViewProps } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useKeyboardShift } from "./context";
import { resolveRawKeyboardLift } from "./policy";

export interface RawKeyboardTranslateViewProps extends ViewProps {
  children: ReactNode;
  enabled?: boolean;
  bottomMargin: number;
  keyboardGap: number;
  maxLift: number;
}

/** Android UI-thread keyboard translation driven by raw keyboard height from `KeyboardShiftContext`. */
export function RawKeyboardTranslateView({
  children,
  enabled = true,
  bottomMargin,
  keyboardGap,
  maxLift,
  style,
  ...props
}: RawKeyboardTranslateViewProps) {
  const { rawKeyboardHeight } = useKeyboardShift();
  const keyboardStyle = useAnimatedStyle(
    () => ({
      transform: [
        {
          translateY: -resolveRawKeyboardLift({
            rawKeyboardHeight: rawKeyboardHeight.value,
            enabled,
            bottomMargin,
            keyboardGap,
            maxLift,
          }),
        },
      ],
    }),
    [bottomMargin, enabled, keyboardGap, maxLift],
  );

  return (
    <Animated.View style={[style, keyboardStyle]} {...props}>
      {children}
    </Animated.View>
  );
}
