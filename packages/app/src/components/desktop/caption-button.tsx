import { useCallback, type ReactNode } from "react";
import {
  Pressable,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";

export interface DesktopCaptionButtonProps {
  action: "minimize" | "maximize" | "close";
  label: string;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
  children: (state: { hovered: boolean; pressed: boolean }) => ReactNode;
}

export function DesktopCaptionButton({
  label,
  onPress,
  style,
  children,
}: DesktopCaptionButtonProps) {
  const renderChildren = useCallback(
    (state: PressableStateCallbackType & { hovered?: boolean }) =>
      children({ hovered: Boolean(state.hovered), pressed: state.pressed }),
    [children],
  );

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={style}
    >
      {renderChildren}
    </Pressable>
  );
}
