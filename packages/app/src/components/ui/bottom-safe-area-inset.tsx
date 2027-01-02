import { useMemo } from "react";
import { View, type ViewProps } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

export interface BottomSafeAreaInsetProps extends ViewProps {
  /**
   * When `false`, omit `paddingBottom` while keeping the same wrapper tree and leaving
   * `SafeAreaInsetsContext` unchanged so descendants can apply the bottom inset themselves.
   */
  applyPadding?: boolean;
}

/**
 * Owns the remaining bottom safe-area inset at a host boundary: pads `insets.bottom` once
 * (when positive) and publishes `SafeAreaInsetsContext` with `bottom: 0` to descendants so nested
 * inset-aware views (such as `ComposerDock` or nested host containers) never double-pad.
 */
export function BottomSafeAreaInset({
  style,
  children,
  applyPadding = true,
  ...props
}: BottomSafeAreaInsetProps) {
  const insets = useSafeAreaInsets();
  const shouldPad = applyPadding && insets.bottom > 0;
  const contentInsets = useMemo(
    () => (shouldPad ? { ...insets, bottom: 0 } : insets),
    [insets, shouldPad],
  );
  const insetStyle = useMemo(
    () => (shouldPad ? [style, { paddingBottom: insets.bottom }] : style),
    [insets.bottom, shouldPad, style],
  );
  return (
    <View {...props} style={insetStyle}>
      <SafeAreaInsetsContext.Provider value={contentInsets}>
        {children}
      </SafeAreaInsetsContext.Provider>
    </View>
  );
}
