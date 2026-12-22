import { View } from "react-native";
import type { KeyboardTranslateViewProps } from "./translate-props";

export function KeyboardTranslateView({
  children,
  enabled: _enabled,
  bottomClearance: _bottomClearance,
  localClearance: _localClearance,
  keyboardGap: _keyboardGap,
  ...props
}: KeyboardTranslateViewProps) {
  return <View {...props}>{children}</View>;
}
