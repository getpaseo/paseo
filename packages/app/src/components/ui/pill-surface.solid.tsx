import { forwardRef } from "react";
import { StyleSheet as RNStyleSheet, View } from "react-native";
import Animated, { type AnimatedStyle } from "react-native-reanimated";
import { StyleSheet } from "react-native-unistyles";
import type { ViewStyle } from "react-native";
import { FLOATING_CHROME_BORDER_WIDTH, floatingChrome } from "./floating-control";
import type { PillGroupProps, PillSurfaceProps } from "./pill-surface-model";

/**
 * Shared outer-aligned active highlight overlay rendered by both solid and glass `PillSurface`
 * implementations. Both surfaces reserve `FLOATING_CHROME_BORDER_WIDTH` on their box border so the
 * negative inset aligns the highlight flush to the outer pill edge.
 */
export function PillHighlightOverlay({
  animatedStyle,
}: {
  animatedStyle: AnimatedStyle<ViewStyle>;
}) {
  return (
    <Animated.View pointerEvents="none" style={[rnStyles.edgeOverlay, animatedStyle]}>
      <View style={styles.highlightFill} />
    </Animated.View>
  );
}

function resolveSolidPillToneStyle(
  tone: PillSurfaceProps["tone"],
  hovered: boolean,
  pressed: boolean,
  disabled: boolean,
) {
  const isPrimary = tone === "primary";
  const showPressed = pressed && !disabled;
  const showHovered = hovered && !disabled && !showPressed;
  return [
    isPrimary && styles.primary,
    showHovered && (isPrimary ? styles.primaryHovered : styles.hovered),
    showPressed && (isPrimary ? styles.primaryPressed : styles.pressed),
  ];
}

/** Solid pill surface backed by `floatingChrome(theme)`, used off iOS and on iOS < 26. */
export const SolidPillSurface = forwardRef<View, PillSurfaceProps>(function SolidPillSurface(
  {
    children,
    tone = "raised",
    floating = true,
    elevated = false,
    hovered = false,
    pressed = false,
    pressedOverlayStyle,
    highlightedOverlayStyle,
    disabled = false,
    pointerEvents,
    style,
    testID,
  },
  ref,
) {
  const pressedOverlayFill =
    tone === "primary" ? styles.primaryPressedOverlayFill : styles.pressedOverlayFill;
  return (
    <View
      ref={ref}
      pointerEvents={pointerEvents}
      style={[
        styles.surface,
        ...resolveSolidPillToneStyle(tone, hovered, pressed, disabled),
        elevated && floating && styles.elevated,
        !floating && styles.inline,
        disabled && styles.disabled,
        style,
      ]}
      testID={testID}
    >
      {pressedOverlayStyle ? (
        <Animated.View pointerEvents="none" style={[rnStyles.edgeOverlay, pressedOverlayStyle]}>
          <View style={pressedOverlayFill} />
        </Animated.View>
      ) : null}
      {highlightedOverlayStyle ? (
        <PillHighlightOverlay animatedStyle={highlightedOverlayStyle} />
      ) : null}
      {children}
    </View>
  );
});

/** Plain `View` fallback for `PillGroup`, shared by non-iOS platforms and iOS < 26. */
export const SolidPillGroup = forwardRef<View, PillGroupProps>(function SolidPillGroup(
  { children, pointerEvents, style, testID },
  ref,
) {
  return (
    <View ref={ref} pointerEvents={pointerEvents} style={style} testID={testID}>
      {children}
    </View>
  );
});

const rnStyles = RNStyleSheet.create({
  edgeOverlay: {
    position: "absolute",
    top: -FLOATING_CHROME_BORDER_WIDTH,
    left: -FLOATING_CHROME_BORDER_WIDTH,
    right: -FLOATING_CHROME_BORDER_WIDTH,
    bottom: -FLOATING_CHROME_BORDER_WIDTH,
  },
});

const styles = StyleSheet.create((theme) => ({
  surface: {
    ...floatingChrome(theme),
  },
  primary: {
    backgroundColor: theme.colors.accent,
    borderColor: theme.colors.accent,
  },
  elevated: {
    ...theme.shadow.md,
  },
  inline: {
    boxShadow: "none",
    shadowOpacity: 0,
    shadowRadius: 0,
    shadowOffset: { width: 0, height: 0 },
    elevation: 0,
  },
  hovered: {
    backgroundColor: theme.colors.surface3,
    borderColor: theme.colors.borderFocus,
  },
  primaryHovered: {
    backgroundColor: theme.colors.accentHover,
    borderColor: theme.colors.accentHover,
  },
  pressed: {
    backgroundColor: theme.colors.surface4,
  },
  primaryPressed: {
    backgroundColor: theme.colors.accentBright,
    borderColor: theme.colors.accentBright,
  },
  pressedOverlayFill: {
    flex: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface3,
    borderWidth: FLOATING_CHROME_BORDER_WIDTH,
    borderColor: theme.colors.border,
  },
  primaryPressedOverlayFill: {
    flex: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accentBright,
    borderWidth: FLOATING_CHROME_BORDER_WIDTH,
    borderColor: theme.colors.accentBright,
  },
  highlightFill: {
    flex: 1,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.surface4,
    borderWidth: 1.5,
    borderColor: theme.colors.borderFocus,
  },
  disabled: {
    opacity: theme.opacity[50],
  },
}));
