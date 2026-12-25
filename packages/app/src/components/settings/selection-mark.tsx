import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

/**
 * The bar down the leading edge of the row whose page is open beside the list. It tells that row
 * from the one under the pointer, which shares its fill.
 */
export function SettingsSelectionMark() {
  return <View style={styles.mark} />;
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
