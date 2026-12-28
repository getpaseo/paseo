import { useMemo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AppearanceText as Text } from "@/appearance/text";
import { useSettingsRowLayout } from "./row-density";

/**
 * A row's label line: the label, and beside it an accessory such as a badge or an info tip. Rows
 * with inline controls and rows that lead somewhere both draw it, so their labels and hints keep
 * the same distances whether or not a row carries an accessory.
 */
export function SettingsRowTitle({
  label,
  accessory,
  numberOfLines,
}: {
  label: string;
  accessory?: ReactNode;
  /** Cuts the label with an ellipsis instead of wrapping it. */
  numberOfLines?: number;
}) {
  const layout = useSettingsRowLayout();
  const titleStyle = useMemo(() => [layout.title, styles.title], [layout]);
  if (!accessory) {
    return (
      <Text style={layout.title} numberOfLines={numberOfLines}>
        {label}
      </Text>
    );
  }
  return (
    <View style={styles.line}>
      <Text style={titleStyle} numberOfLines={numberOfLines}>
        {label}
      </Text>
      <View style={styles.accessory}>{accessory}</View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  // No wrap: keep the accessory (such as an info tip or status badge) beside the label rather than
  // stranding it on an orphan line when a long label wraps to two lines.
  line: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  title: { flexShrink: 1, minWidth: 0 },
  // An accessory is taller than the label's line. It hangs into the row's padding instead, so the
  // label and hint keep the distances of a row without one.
  accessory: { flexShrink: 0, marginVertical: -theme.spacing[1] },
}));
