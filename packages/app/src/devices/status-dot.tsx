import { useMemo } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

export type StatusDotTone = "online" | "warning" | "error" | "offline";

const DEFAULT_SLOT_WIDTH = 10;

/**
 * A small status mark for a row's leading slot. `slotWidth` widens the slot around the centered dot
 * so a row's label lands on the rail of the rows around it, such as an account's avatar above it.
 */
export function StatusDot({
  tone,
  slotWidth = DEFAULT_SLOT_WIDTH,
}: {
  tone: StatusDotTone;
  slotWidth?: number;
}) {
  const slotStyle = useMemo(() => [styles.dotSlot, { width: slotWidth }], [slotWidth]);
  return (
    <View style={slotStyle}>
      <View
        style={[
          styles.dot,
          tone === "online" && styles.dotOnline,
          tone === "warning" && styles.dotWarning,
          tone === "error" && styles.dotError,
          tone === "offline" && styles.dotOffline,
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  dotSlot: {
    alignItems: "center",
    justifyContent: "center",
  },
  dot: {
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
  },
  dotOnline: {
    backgroundColor: theme.colors.statusDotSuccess,
  },
  dotWarning: {
    backgroundColor: theme.colors.statusDotWarning,
  },
  dotError: {
    backgroundColor: theme.colors.statusDotDanger,
  },
  dotOffline: {
    backgroundColor: theme.colors.foregroundExtraMuted,
  },
}));
