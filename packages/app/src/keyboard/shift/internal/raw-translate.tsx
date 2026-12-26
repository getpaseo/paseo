import { useContext, useMemo } from "react";
import { View } from "react-native";
import { KeyboardTargetRawHeightContext, type RawKeyboardTranslateViewProps } from "./context";
import { resolveRawKeyboardLift } from "./policy";

export type { RawKeyboardTranslateViewProps };

/** Web/desktop fallback: zero transform at rest; honors `KeyboardTargetRawHeightProvider`. */
export function RawKeyboardTranslateView({
  children,
  enabled = true,
  bottomClearance = 0,
  keyboardGap = 0,
  style,
  ...props
}: RawKeyboardTranslateViewProps) {
  const targetRawHeight = useContext(KeyboardTargetRawHeightContext);
  const lift = resolveRawKeyboardLift({
    rawKeyboardHeight: targetRawHeight,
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
