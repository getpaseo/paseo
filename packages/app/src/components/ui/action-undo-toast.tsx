import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Shortcut } from "@/components/ui/shortcut";
import { useShortcutKeys } from "@/keyboard";

export interface ActionUndoToastProps {
  message: string;
  undoLabel: string;
  shortcutActionId?: string | null;
  undoTestID?: string;
  onUndo: () => void;
}

/** Shared toast row with an inline Undo button and optional keyboard shortcut hint. */
export function ActionUndoToast({
  message,
  undoLabel,
  shortcutActionId = null,
  undoTestID,
  onUndo,
}: ActionUndoToastProps) {
  const undoKeys = useShortcutKeys(shortcutActionId);
  const undoShortcut = useMemo(
    () => (undoKeys ? <Shortcut chord={undoKeys} style={styles.shortcut} /> : null),
    [undoKeys],
  );

  return (
    <View style={styles.row}>
      <Text style={styles.message}>{message}</Text>
      <Button size="sm" onPress={onUndo} testID={undoTestID} trailing={undoShortcut}>
        {undoLabel}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[3],
  },
  // Cancels the badge's own inset, which would otherwise add to the button's gap.
  shortcut: {
    marginLeft: -theme.spacing[1],
  },
  message: {
    flexShrink: 1,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.normal,
  },
}));
