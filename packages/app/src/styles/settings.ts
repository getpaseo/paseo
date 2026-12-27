import { StyleSheet } from "react-native-unistyles";
import { isIOS } from "@/constants/platform";
import { iosGroupColor } from "@/styles/ios-surfaces";
import { BORDER_WIDTH } from "@/styles/theme";

export const SETTINGS_CARD_BORDER_WIDTH = isIOS ? 0 : BORDER_WIDTH[1];

export const settingsStyles = StyleSheet.create((theme) => ({
  section: {
    marginBottom: isIOS ? theme.spacing[7] : theme.spacing[6],
  },
  sectionHeader: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: isIOS ? theme.spacing[2] : theme.spacing[3],
    marginLeft: isIOS ? theme.spacing[4] : theme.spacing[1],
  },
  sectionHeaderTitle: {
    flexShrink: isIOS ? 1 : 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    fontWeight: isIOS ? theme.fontWeight.medium : theme.fontWeight.normal,
  },
  card: {
    backgroundColor: isIOS ? iosGroupColor(theme) : theme.colors.surface1,
    borderRadius: isIOS ? 20 : theme.borderRadius.lg,
    ...(isIOS ? { borderCurve: "continuous" as const } : {}),
    borderWidth: SETTINGS_CARD_BORDER_WIDTH,
    borderColor: theme.colors.border,
    overflow: "hidden",
  },
  rowBorder: {
    borderTopWidth: isIOS ? StyleSheet.hairlineWidth : 1,
    borderTopColor: theme.colors.border,
  },
  rowError: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
    marginTop: theme.spacing[1],
  },
}));
