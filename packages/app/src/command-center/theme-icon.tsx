import { View } from "react-native";
import Monitor from "lucide-react-native/icons/monitor";
import { StyleSheet } from "react-native-unistyles";
import { ICON_SIZE } from "@/styles/theme";
import { inlineUnistylesStyle } from "@/styles/unistyles-inline-style";
import type { CommandCenterIcon } from "./contributions";
import { getCommandCenterIcon } from "./icon";

const systemThemeIcon = getCommandCenterIcon(Monitor);
const swatchIcons = new Map<string, CommandCenterIcon>();

const styles = StyleSheet.create((theme) => ({
  swatch: {
    width: ICON_SIZE.sm,
    height: ICON_SIZE.sm,
    borderRadius: theme.borderRadius.full,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.surface3,
  },
}));

/**
 * Stable Command Center icon per theme swatch so `ResultRow` does not remount icon components
 * across contribution rebuilds. Uses `Monitor` for System (adaptive).
 */
export function getThemeCommandCenterIcon(swatch: string | null): CommandCenterIcon {
  if (swatch === null) return systemThemeIcon;
  const backgroundColor = swatch;
  const cached = swatchIcons.get(backgroundColor);
  if (cached) return cached;

  function ThemeSwatchIcon() {
    return <View style={[styles.swatch, inlineUnistylesStyle({ backgroundColor })]} />;
  }
  swatchIcons.set(backgroundColor, ThemeSwatchIcon);
  return ThemeSwatchIcon;
}
