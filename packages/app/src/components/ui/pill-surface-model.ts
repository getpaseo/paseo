import type { ReactNode } from "react";
import type { StyleProp, ViewProps, ViewStyle } from "react-native";
import type { AnimatedStyle } from "react-native-reanimated";
import type { Theme } from "@/styles/theme";

export type PillMaterial = "glass" | "solid";
export type PillTone = "raised" | "primary";
export type PillGlassColorScheme = "light" | "dark";

export interface PillGlassThemeProps {
  colorScheme: PillGlassColorScheme;
  tintColor: string | undefined;
}

/** Resolves the pill surface material from native Liquid Glass availability. */
export function resolvePillMaterial(isLiquidGlassAvailable: boolean): PillMaterial {
  if (!isLiquidGlassAvailable) {
    return "solid";
  }
  return "glass";
}

/**
 * Maps Paseo's active theme onto explicit Liquid Glass props. Always emits `"light"` or `"dark"`
 * (never `"auto"`) so glass stays synchronized with Paseo's theme across live OS appearance flips.
 */
export function pillGlassThemeProps(theme: Theme, tone: PillTone): PillGlassThemeProps {
  return {
    colorScheme: theme.colorScheme,
    tintColor: tone === "primary" ? theme.colors.accent : undefined,
  };
}

export interface PillSurfaceProps {
  children?: ReactNode;
  /** `raised` is the neutral floating surface; `primary` tints with the accent color. */
  tone?: PillTone;
  /**
   * Whether the surface responds interactively to touch (native Liquid Glass highlight on iOS 26+).
   * Disabled automatically when `disabled` is true. Defaults to `true`.
   */
  interactive?: boolean;
  /**
   * When `false`, drops elevation shadows on solid surfaces (for capsules sitting inline in a
   * header). Defaults to `true`.
   */
  floating?: boolean;
  /** Stronger elevation shadow on solid surfaces (e.g. stacked quick-launch pills over a scrim). */
  elevated?: boolean;
  /**
   * React-driven hovered state for controls like `FloatingButton`. Applied on solid surfaces off
   * iOS 26+ and suppressed when disabled or pressed.
   */
  hovered?: boolean;
  /**
   * React-driven pressed state for controls like `FloatingButton`. Applied as a solid press fill
   * off iOS 26+ and suppressed on Liquid Glass where native `isInteractive` owns press feedback.
   */
  pressed?: boolean;
  /**
   * UI-thread animated opacity style for gesture-driven press feedback (e.g. `FloatingPlusLauncher`).
   * Rendered on solid surfaces and suppressed on Liquid Glass where native `isInteractive` handles
   * touch highlights.
   */
  pressedOverlayStyle?: AnimatedStyle<ViewStyle>;
  /**
   * UI-thread animated opacity style for active selection/scrub highlights (e.g. long-press
   * launcher pills), aligned by the surface to its outer pill edge.
   */
  highlightedOverlayStyle?: AnimatedStyle<ViewStyle>;
  /** Dims the surface with standard disabled opacity and suppresses interactive glass highlights. */
  disabled?: boolean;
  pointerEvents?: ViewProps["pointerEvents"];
  style?: StyleProp<ViewStyle>;
  testID?: string;
}

/**
 * Props for `PillGroup`, which wraps tight clusters of adjacent `PillSurface`s in a native
 * `GlassContainer` (`UIGlassContainerEffect`) on iOS 26+ for optical glass merging, and a plain
 * `View` elsewhere. Avoid wrapping full-width rows with wide pass-through spacers — native
 * `UIVisualEffectView` intercepts touches across its bounds.
 */
export interface PillGroupProps {
  children?: ReactNode;
  /** Distance at which neighbouring glass pills blend on iOS 26+; defaults to `FLOATING_GAP`. */
  spacing?: number;
  pointerEvents?: ViewProps["pointerEvents"];
  style?: StyleProp<ViewStyle>;
  testID?: string;
}
