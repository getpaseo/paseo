import { memo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { STATUS_RING_FRAME_SIZE, STATUS_WAITING_RING_SIZE } from "@/components/status-ring/geometry";
import { StatusWaitingRing } from "@/components/status-ring/waiting";

/** The gap a row's second line leaves between an icon and its text, such as a CI glyph and its state. */
const ICON_TEXT_GAP = 3;
/** The waiting ring is drawn this far inside its frame, which is sized for the running ring. */
const RING_FRAME_INSET = (STATUS_RING_FRAME_SIZE - STATUS_WAITING_RING_SIZE) / 2;

/**
 * How much a workspace's agents are waiting on, drawn as the waiting ring and the number, both
 * in the running blue. It sits on the title line and has the title line's height, so showing it
 * never changes the height of a row.
 *
 * It reads one number from the workspace descriptor. Whether to draw it at all (the "Waiting
 * count" row item, and a count above zero) is the row's decision, not this component's.
 */
export const WorkspaceWaitingCount = memo(function WorkspaceWaitingCount({
  count,
  testID,
}: {
  count: number;
  testID?: string;
}) {
  return (
    <View style={styles.count} testID={testID}>
      <StatusWaitingRing />
      <Text style={styles.number} numberOfLines={1}>
        {count}
      </Text>
    </View>
  );
});

const styles = StyleSheet.create((theme) => ({
  count: {
    height: 20,
    flexDirection: "row",
    alignItems: "center",
    // Measured from the ring's ink, not its frame, so the number sits as close as text does to
    // any other icon in the row.
    gap: ICON_TEXT_GAP - RING_FRAME_INSET,
    flexShrink: 0,
  },
  number: {
    color: theme.colors.statusDotRunning,
    fontSize: theme.fontSize.sm,
    lineHeight: 16,
    fontVariant: ["tabular-nums"],
  },
}));
