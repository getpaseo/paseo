import { useMemo } from "react";
import { View } from "react-native";
import { useRawKeyboardHeightState, type RawKeyboardTranslateViewProps } from "./context";
import { resolveRawKeyboardLift } from "./policy";

export type { RawKeyboardTranslateViewProps };

/** Web/desktop fallback: zero transform at rest; honors `KeyboardRawHeightProvider`. */
export function RawKeyboardTranslateView({
  children,
  enabled = true,
  bottomClearance = 0,
  keyboardGap = 0,
  style,
  ...props
}: RawKeyboardTranslateViewProps) {
  const { target } = useRawKeyboardHeightState();
  const lift = resolveRawKeyboardLift({
    rawKeyboardHeight: target,
    enabled,
    bottomClearance,
    keyboardGap,
  });
  const combinedStyle = useMemo(
    () => (lift > 0 ? [style, { transform: [{ translateY: -lift }] }] : style),
    [lift, style],
  );
  return (
    <View style={combinedStyle} {...props}>
      {children}
    </View>
  );
}
