import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
import { AttachmentLeadView } from "./lead";
import type { AttachmentEntry } from "./types";

const CLUSTER_SIZE = 18;
const CLUSTER_LIMIT = 3;

/** Several attachments on a single line: a few leads, the count, the kinds. Tap opens the list. */
export function AttachmentSummary({
  entries,
  countLabel,
  kindsLabel,
  fill,
  onPress,
}: {
  entries: readonly AttachmentEntry[];
  countLabel: string;
  kindsLabel: string;
  /** A draft fills the composer's width; a sent message hugs its content. */
  fill: boolean;
  onPress: () => void;
}) {
  return (
    <PressHighlight
      style={fill ? styles.fill : styles.hug}
      highlightStyle={styles.pressed}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={`${countLabel}, ${kindsLabel}`}
      testID="attachment-summary"
    >
      <View style={styles.cluster}>
        {entries.slice(0, CLUSTER_LIMIT).map((entry, index) => (
          <View key={entry.key} style={index === 0 ? styles.tile : styles.tileOverlapped}>
            <AttachmentLeadView lead={entry.lead} size={CLUSTER_SIZE} radius={4} />
          </View>
        ))}
      </View>
      <Text style={styles.count}>{countLabel}</Text>
      <Text style={styles.kinds} numberOfLines={1}>
        {kindsLabel}
      </Text>
      <ThemedChevron size={14} uniProps={mutedIconMapping} />
    </PressHighlight>
  );
}

const ThemedChevron = withUnistyles(ChevronUp);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const styles = StyleSheet.create((theme) => {
  const row = {
    height: 28,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[1.5],
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface1,
  } as const;
  const tile = {
    width: CLUSTER_SIZE,
    height: CLUSTER_SIZE,
    borderRadius: theme.borderRadius.base,
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    backgroundColor: theme.colors.surface2,
    // A ring in the row's own color separates the overlapped tiles.
    borderWidth: 0,
  } as const;
  return {
    fill: { ...row, alignSelf: "stretch" },
    hug: { ...row, alignSelf: "flex-start", maxWidth: "100%" },
    pressed: { backgroundColor: theme.colors.surface2 },
    cluster: { flexDirection: "row", flexShrink: 0 },
    tile,
    tileOverlapped: { ...tile, marginLeft: -5 },
    count: { flexShrink: 0, color: theme.colors.foreground, fontSize: theme.fontSize.base },
    kinds: {
      flexShrink: 1,
      flexGrow: 1,
      minWidth: 0,
      color: theme.colors.foregroundMuted,
      fontSize: theme.fontSize.sm,
    },
  };
});
