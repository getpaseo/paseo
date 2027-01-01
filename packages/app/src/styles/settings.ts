import { StyleSheet } from "react-native-unistyles";
import { BORDER_WIDTH } from "@/styles/theme";

export const SETTINGS_CARD_BORDER_WIDTH = BORDER_WIDTH[1];

export const settingsStyles = StyleSheet.create((theme) => ({
  card: {
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: SETTINGS_CARD_BORDER_WIDTH,
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  rowBorder: {
    borderTopWidth: 1,
    borderTopColor: theme.colors.border,
  },
  rowError: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
}));
