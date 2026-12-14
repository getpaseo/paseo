import { useCallback, type ReactNode } from "react";
import {
  Pressable,
  type PressableStateCallbackType,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { desktopWindowChromeHost } from "@/desktop/window-chrome-host";

export interface DesktopCaptionButtonProps {
  action: "minimize" | "maximize" | "close";
  label: string;
  style?: StyleProp<ViewStyle>;
  children: (state: { hovered: boolean; pressed: boolean }) => ReactNode;
}

function executeCaptionAction(action: DesktopCaptionButtonProps["action"]): void {
  if (action === "minimize") {
    void desktopWindowChromeHost.minimize();
    return;
  }
  if (action === "maximize") {
    void desktopWindowChromeHost.toggleMaximize();
    return;
  }
  void desktopWindowChromeHost.close();
}

export function DesktopCaptionButton({
  action,
  label,
  style,
  children,
}: DesktopCaptionButtonProps) {
  const handlePress = useCallback(() => {
    executeCaptionAction(action);
  }, [action]);

  const renderChildren = useCallback(
    (state: PressableStateCallbackType & { hovered?: boolean }) =>
      children({ hovered: Boolean(state.hovered), pressed: state.pressed }),
    [children],
  );

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={handlePress}
      style={style}
    >
      {renderChildren}
    </Pressable>
  );
}
