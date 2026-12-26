import { forwardRef } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { floatingChrome } from "./floating-control";
import type { PillSurfaceProps } from "./pill-surface-model";

/** Solid pill surface backed by `floatingChrome(theme)`, used off iOS and on iOS < 26. */
export const SolidPillSurface = forwardRef<View, PillSurfaceProps>(function SolidPillSurface(
  { children, tone = "raised", floating = true, disabled = false, pointerEvents, style, testID },
  ref,
) {
  return (
    <View
      ref={ref}
      pointerEvents={pointerEvents}
      style={[
        styles.surface,
        tone === "primary" && styles.primary,
        !floating && styles.inline,
        disabled && styles.disabled,
        style,
      ]}
      testID={testID}
    >
      {children}
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  surface: {
    ...floatingChrome(theme),
  },
  primary: {
    backgroundColor: theme.colors.accent,
    borderColor: theme.colors.accent,
  },
  inline: {
    boxShadow: "none",
    shadowOpacity: 0,
    shadowRadius: 0,
    shadowOffset: { width: 0, height: 0 },
    elevation: 0,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
}));
