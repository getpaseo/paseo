import { useMemo } from "react";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useKeyboardShift, type RawKeyboardTranslateViewProps } from "./context";
import { resolveRawKeyboardLift } from "./policy";

export type { RawKeyboardTranslateViewProps };

/** Translates a window-anchored view on Android's UI thread using raw keyboard height. */
export function RawKeyboardTranslateView({
  children,
  enabled = true,
  bottomClearance = 0,
  keyboardGap = 0,
  style,
  ...props
}: RawKeyboardTranslateViewProps) {
  const { rawHeight } = useKeyboardShift();
  const keyboardStyle = useAnimatedStyle(
    () => ({
      transform: [
        {
          translateY: -resolveRawKeyboardLift({
            rawKeyboardHeight: rawHeight.value,
            enabled,
            bottomClearance,
            keyboardGap,
          }),
        },
      ],
    }),
    [bottomClearance, enabled, keyboardGap, rawHeight],
  );
  const combinedStyle = useMemo(() => [style, keyboardStyle], [keyboardStyle, style]);
  return (
    <Animated.View style={combinedStyle} {...props}>
      {children}
    </Animated.View>
  );
}
