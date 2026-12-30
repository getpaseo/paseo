import { useMemo } from "react";
import { View, type ViewProps } from "react-native";
import { SafeAreaInsetsContext, useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * Owns the remaining bottom safe-area inset at a host boundary: pads `insets.bottom` once
 * (when positive) and publishes `SafeAreaInsetsContext` with `bottom: 0` to descendants so nested
 * inset-aware views (such as `ComposerDock` or nested host containers) never double-pad.
 */
export function BottomSafeAreaInset({ style, children, ...props }: ViewProps) {
  const insets = useSafeAreaInsets();
  const contentInsets = useMemo(
    () => (insets.bottom > 0 ? { ...insets, bottom: 0 } : insets),
    [insets],
  );
  const insetStyle = useMemo(
    () => (insets.bottom > 0 ? [style, { paddingBottom: insets.bottom }] : style),
    [insets.bottom, style],
  );
  return (
    <View {...props} style={insetStyle}>
      <SafeAreaInsetsContext.Provider value={contentInsets}>
        {children}
      </SafeAreaInsetsContext.Provider>
    </View>
  );
}
