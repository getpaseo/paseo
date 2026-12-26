import { useMemo, type ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import { useTargetRawKeyboardHeight } from "./context";
import { resolveRawKeyboardLift } from "./policy";

export interface RawKeyboardTranslateViewProps extends ViewProps {
  children: ReactNode;
  enabled?: boolean;
  bottomMargin: number;
  keyboardGap: number;
  maxLift: number;
}

export function RawKeyboardTranslateView({
  children,
  enabled = true,
  bottomMargin,
  keyboardGap,
  maxLift,
  style,
  ...props
}: RawKeyboardTranslateViewProps) {
  const rawKeyboardHeight = useTargetRawKeyboardHeight();
  const lift = resolveRawKeyboardLift({
    rawKeyboardHeight,
    enabled,
    bottomMargin,
    keyboardGap,
    maxLift,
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
