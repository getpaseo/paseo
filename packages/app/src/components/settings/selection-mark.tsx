import { createContext, useContext } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

/** Where a list hears which of its rows is marked, to bring it on screen. */
export const MarkedRowContext = createContext<((row: View | null) => void) | null>(null);

/**
 * The bar down the leading edge of the row whose page is open beside the list. It tells that row
 * from the one under the pointer, which shares its fill. It is as tall as the row, so the list can
 * measure the row by it.
 */
export function SettingsSelectionMark() {
  const markRow = useContext(MarkedRowContext);
  return <View ref={markRow} style={styles.mark} />;
}

const styles = StyleSheet.create((theme) => ({
  mark: {
    position: "absolute",
    top: 0,
    bottom: 0,
    left: 0,
    width: theme.borderWidth[2],
    backgroundColor: theme.colors.accent,
    pointerEvents: "none",
  },
}));
