import { useCallback } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import X from "lucide-react-native/icons/x";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
import { AttachmentLeadView } from "./lead";
import type { AttachmentEntry } from "./types";

const CHIP_LEAD_SIZE = 18;

/** One attachment on a single line: glyph or thumbnail, name, type and, in a draft, remove. */
export function AttachmentChip({
  entry,
  disabled,
  onOpen,
}: {
  entry: AttachmentEntry;
  disabled: boolean;
  onOpen: (entry: AttachmentEntry) => void;
}) {
  const { onRemove } = entry;
  const handleOpen = useCallback(() => onOpen(entry), [onOpen, entry]);
  return (
    <View style={styles.chip} testID={entry.testID}>
      <PressHighlight
        style={onRemove ? styles.body : styles.bodyReadOnly}
        highlightStyle={styles.pressed}
        disabled={disabled || entry.open === null}
        onPress={handleOpen}
        accessibilityRole="button"
        accessibilityLabel={entry.openLabel}
      >
        <AttachmentLeadView lead={entry.lead} size={CHIP_LEAD_SIZE} radius={3} />
        <Text style={styles.title} numberOfLines={1} ellipsizeMode="middle">
          {entry.title}
        </Text>
        {entry.type ? <Text style={styles.type}>{entry.type}</Text> : null}
      </PressHighlight>
      {onRemove ? (
        <PressHighlight
          style={styles.remove}
          highlightStyle={styles.pressed}
          disabled={disabled}
          onPress={onRemove}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={entry.removeLabel}
        >
          <ThemedX size={12} uniProps={mutedIconMapping} />
        </PressHighlight>
      ) : null}
    </View>
  );
}

const ThemedX = withUnistyles(X);
const mutedIconMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

const styles = StyleSheet.create((theme) => ({
  chip: {
    alignSelf: "flex-start",
    maxWidth: "100%",
    height: 28,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: theme.borderRadius.md,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.borderAccent,
    backgroundColor: theme.colors.surface1,
  },
  body: {
    flexShrink: 1,
    minWidth: 0,
    height: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingLeft: theme.spacing[2],
  },
  bodyReadOnly: {
    flexShrink: 1,
    minWidth: 0,
    height: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1.5],
    paddingHorizontal: theme.spacing[2],
  },
  pressed: { backgroundColor: theme.colors.surface2 },
  title: {
    flexShrink: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  type: {
    flexShrink: 0,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  remove: {
    width: 26,
    height: 26,
    marginLeft: -theme.spacing[1],
    borderRadius: theme.borderRadius.base,
    alignItems: "center",
    justifyContent: "center",
  },
}));
