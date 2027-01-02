import { useMemo } from "react";
import type { StyleProp, TextStyle } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";

/**
 * The muted label of a settings heading: a section's title, a card's title, or a fact beside one.
 * A section of a page is `SettingsSection`, which draws this itself.
 */
export function SettingsHeadingText({
  children,
  style,
  numberOfLines,
}: {
  children: string | number;
  style?: StyleProp<TextStyle>;
  numberOfLines?: number;
}) {
  const textStyle = useMemo(() => [styles.text, style], [style]);
  return (
    <Text style={textStyle} numberOfLines={numberOfLines}>
      {children}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  text: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.normal,
  },
}));
