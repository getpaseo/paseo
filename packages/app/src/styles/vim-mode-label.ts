import { StyleSheet } from "react-native-unistyles";

/** The mode label of an editor in vim mode, in its toolbar; every editor with vim uses it. */
export const vimModeLabelStyles = StyleSheet.create((theme) => ({
  label: {
    color: theme.colors.foregroundMuted,
    fontFamily: theme.fontFamily.mono,
    fontSize: theme.fontSize.sm,
  },
}));
