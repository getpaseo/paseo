import { useCallback } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import X from "lucide-react-native/icons/x";
import { SHEET_HORIZONTAL_PADDING_SCALE } from "@/components/adaptive-modal-sheet";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
import { AttachmentLeadView } from "./lead";
import type { AttachmentEntry } from "./types";

const ROW_LEAD_SIZE = 36;

/** Every attachment on its own row, with its full name, so nothing is cut short. */
export function AttachmentList({
  entries,
  disabled,
  onOpen,
}: {
  entries: readonly AttachmentEntry[];
  disabled: boolean;
  onOpen: (entry: AttachmentEntry) => void;
}) {
  return (
    <View testID="attachment-list">
      {entries.map((entry, index) => (
        <AttachmentRow
          key={entry.key}
          entry={entry}
          disabled={disabled}
          first={index === 0}
          onOpen={onOpen}
        />
      ))}
    </View>
  );
}

function AttachmentRow({
  entry,
  disabled,
  first,
  onOpen,
}: {
  entry: AttachmentEntry;
  disabled: boolean;
  first: boolean;
  onOpen: (entry: AttachmentEntry) => void;
}) {
  const { onRemove } = entry;
  // A file at the root has its name for a path: say its type rather than the name twice.
  const detail = entry.detail && entry.detail !== entry.title ? entry.detail : entry.type;
  const handleOpen = useCallback(() => onOpen(entry), [onOpen, entry]);
  return (
    <View style={first ? styles.row : styles.rowDivided} testID={entry.testID}>
      <PressHighlight
        style={onRemove ? styles.body : styles.bodyReadOnly}
        highlightStyle={styles.pressed}
        disabled={disabled || entry.open === null}
        onPress={handleOpen}
        accessibilityRole="button"
        accessibilityLabel={entry.openLabel}
      >
        <View style={styles.lead}>
          <AttachmentLeadView lead={entry.lead} size={ROW_LEAD_SIZE} radius={6} />
        </View>
        <View style={styles.text}>
          <Text style={styles.title}>{entry.title}</Text>
          {detail ? <Text style={styles.type}>{detail}</Text> : null}
        </View>
      </PressHighlight>
      {onRemove ? (
        <PressHighlight
          style={styles.remove}
          highlightStyle={styles.pressed}
          disabled={disabled}
          onPress={onRemove}
          accessibilityRole="button"
          accessibilityLabel={entry.removeLabel}
        >
          <ThemedX size={16} uniProps={mutedIconMapping} />
        </PressHighlight>
      ) : null}
    </View>
  );
}

const ThemedX = withUnistyles(X);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const styles = StyleSheet.create((theme) => {
  const row = {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
  } as const;
  return {
    row,
    rowDivided: {
      ...row,
      borderTopWidth: theme.borderWidth[1],
      borderTopColor: theme.colors.border,
    },
    pressed: { backgroundColor: theme.colors.surface2 },
    body: {
      flex: 1,
      minWidth: 0,
      minHeight: 56,
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[3],
      paddingVertical: theme.spacing[1.5],
      paddingLeft: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    },
    // With no remove button to end the row, the text keeps the same margin as on the left.
    bodyReadOnly: {
      flex: 1,
      minWidth: 0,
      minHeight: 56,
      flexDirection: "row",
      alignItems: "center",
      gap: theme.spacing[3],
      paddingVertical: theme.spacing[1.5],
      paddingHorizontal: theme.spacing[SHEET_HORIZONTAL_PADDING_SCALE],
    },
    // The lead's frame, so a glyph sits in a tile and a thumbnail fills it.
    lead: {
      width: ROW_LEAD_SIZE,
      height: ROW_LEAD_SIZE,
      borderRadius: theme.borderRadius.md,
      borderWidth: theme.borderWidth[1],
      borderColor: theme.colors.borderAccent,
      backgroundColor: theme.colors.surface2,
      overflow: "hidden",
      alignItems: "center",
      justifyContent: "center",
    },
    text: { flex: 1, minWidth: 0 },
    title: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
    type: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
    remove: {
      width: 44,
      height: 44,
      marginRight: theme.spacing[1],
      alignItems: "center",
      justifyContent: "center",
    },
  };
});
