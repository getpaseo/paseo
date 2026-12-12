import { useEffect, useRef, type ReactNode } from "react";
import { View, type ViewProps } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { forwardGpuiKeyEvent, type GpuiKeyEvent } from "./sources/hardware.gpui";

type GpuiKeyHandler = (event: { nativeEvent: GpuiKeyEvent }) => void;

// GPUI's desktop View props, which React Native's own types do not list.
const keyHandlers = {
  onKeyDown: (event) => forwardGpuiKeyEvent(event.nativeEvent, "down"),
  onKeyUp: (event) => forwardGpuiKeyEvent(event.nativeEvent, "up"),
} satisfies Record<"onKeyDown" | "onKeyUp", GpuiKeyHandler> as ViewProps;

/**
 * GPUI sends a key press only to the focused view, and it bubbles to this root,
 * so the shortcut pipeline hears every press made in the window. The root is
 * focusable so a press still lands here when nothing inside it has focus: a
 * click on an unfocusable area focuses the root, the root takes focus at
 * launch, and the runtime returns focus here when the focused view unmounts.
 * The root stays out of Tab order, so Tab only visits the controls inside it.
 */
export function KeyboardRoot({ children }: { children: ReactNode }): ReactNode {
  const rootRef = useRef<View>(null);
  useEffect(() => {
    rootRef.current?.focus();
  }, []);
  return (
    <View
      ref={rootRef}
      focusable
      accessibilityRespondsToUserInteraction={false}
      style={styles.root}
      {...keyHandlers}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  // An explicit zero outline suppresses the built-in focus ring.
  root: { flex: 1, outlineWidth: 0, outlineColor: "transparent" },
});
