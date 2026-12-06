import { useCallback, useState, type ReactNode } from "react";
import type { NativeSyntheticEvent, StyleProp, ViewStyle } from "react-native";
import DesktopWindowControl, {
  type ControlStateEvent,
} from "./DesktopWindowControlNativeComponent";

export interface DesktopCaptionButtonProps {
  action: "minimize" | "maximize" | "close";
  label: string;
  onPress: () => void;
  style?: StyleProp<ViewStyle>;
  children: (state: { hovered: boolean; pressed: boolean }) => ReactNode;
}

export function DesktopCaptionButton({
  action,
  label,
  style,
  children,
}: DesktopCaptionButtonProps) {
  const [state, setState] = useState({ hovered: false, pressed: false });

  const handleControlStateChange = useCallback((event: NativeSyntheticEvent<ControlStateEvent>) => {
    const { hovered, pressed } = event.nativeEvent;
    setState((previous) =>
      previous.hovered === hovered && previous.pressed === pressed
        ? previous
        : { hovered, pressed },
    );
  }, []);

  return (
    <DesktopWindowControl
      action={action}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={style}
      onControlStateChange={handleControlStateChange}
    >
      {children(state)}
    </DesktopWindowControl>
  );
}
