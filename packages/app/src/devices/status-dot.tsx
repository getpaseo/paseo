import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

export type StatusDotTone = "online" | "warning" | "error" | "offline";

const DEFAULT_SLOT_WIDTH = 10;
const TONE_COLOR = {
  online: "statusDotSuccess",
  warning: "statusDotWarning",
  error: "statusDotDanger",
  offline: "foregroundExtraMuted",
} as const;

/**
 * A small status mark for a row's leading slot. `slotWidth` widens the slot around the centered dot
 * so a row's label lands on the rail of the rows around it, such as an account's avatar above it.
 * `unknown` keeps the slot and draws no mark.
 */
export function StatusDot({
  tone,
  slotWidth = DEFAULT_SLOT_WIDTH,
}: {
  tone: StatusDotTone | "unknown";
  slotWidth?: number;
}) {
  return (
    <View style={[styles.dotSlot, { width: slotWidth }]}>
      {tone === "unknown" ? null : <View style={styles.dot(tone)} />}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  dotSlot: {
    alignItems: "center",
    justifyContent: "center",
  },
  dot: (tone: StatusDotTone) => ({
    width: 7,
    height: 7,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors[TONE_COLOR[tone]],
  }),
}));
