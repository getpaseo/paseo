import { useCallback } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import X from "lucide-react-native/icons/x";
import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
import { canInspect } from "./entries";
import { AttachmentLeadView } from "./lead";
import type { AttachmentEntry } from "./types";

const CHIP_LEAD_SIZE = 18;
/** Every representation of the attachments sits in a line this tall. */
export const CHIP_HEIGHT = 28;
/** A long name is cut here, whatever room the row has. */
const CHIP_MAX_WIDTH = 260;

/** One attachment on a single line: glyph or thumbnail, name, type and, in a draft, remove. */
export function AttachmentChip({
  entry,
  disabled,
  onOpen,
  hidden = false,
}: {
  entry: AttachmentEntry;
  disabled: boolean;
  onOpen: (entry: AttachmentEntry) => void;
  /** Kept only so the row can be measured: nothing names it, finds it or lets it be pressed. */
  hidden?: boolean;
}) {
  const { onRemove } = entry;
  const handleOpen = useCallback(() => onOpen(entry), [onOpen, entry]);
  return (
    <View style={styles.chip} testID={hidden ? undefined : entry.testID}>
      <PressHighlight
        style={onRemove ? styles.body : styles.bodyReadOnly}
        highlightStyle={styles.pressed}
        disabled={entry.open === null ? !canInspect(entry) : disabled}
        onPress={handleOpen}
        accessibilityRole="button"
        accessibilityLabel={hidden ? undefined : entry.openLabel}
      >
        <AttachmentLeadView lead={entry.lead} size={CHIP_LEAD_SIZE} radius={3} />
        <Text style={styles.title} numberOfLines={1} ellipsizeMode="middle">
          {entry.title}
        </Text>
        {entry.type ? (
          <Text style={styles.type} numberOfLines={1}>
            {entry.type}
          </Text>
        ) : null}
      </PressHighlight>
      {onRemove ? (
        <PressHighlight
          style={styles.remove}
          highlightStyle={styles.pressed}
          disabled={disabled}
          onPress={onRemove}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={hidden ? undefined : entry.removeLabel}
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
    flexShrink: 1,
    minWidth: 0,
    maxWidth: CHIP_MAX_WIDTH,
    height: CHIP_HEIGHT,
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
