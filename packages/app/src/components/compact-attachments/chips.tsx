import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { AttachmentChip } from "./chip";
import type { AttachmentEntry } from "./types";

/**
 * Attachments as chips side by side. Measuring, the row wraps instead of shrinking the chips, so
 * its height says whether they would all fit on one line.
 */
export function AttachmentChips({
  entries,
  disabled,
  onOpen,
  measuring = false,
}: {
  entries: readonly AttachmentEntry[];
  disabled: boolean;
  onOpen: (entry: AttachmentEntry) => void;
  measuring?: boolean;
}) {
  return (
    <View style={measuring ? styles.measuring : styles.row}>
      {entries.map((entry) => (
        <AttachmentChip
          key={entry.key}
          entry={entry}
          disabled={disabled}
          onOpen={onOpen}
          measuring={measuring}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const row = {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
  } as const;
  return {
    row: { ...row, flexShrink: 1, minWidth: 0 },
    measuring: { ...row, flexWrap: "wrap" },
  };
});
