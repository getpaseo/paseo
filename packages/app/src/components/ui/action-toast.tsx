import { useMemo } from "react";
import { Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { Shortcut } from "@/components/ui/shortcut";
import { useShortcutKeys } from "@/keyboard";

export interface ActionToastProps {
  message: string;
  actionLabel: string;
  shortcutActionId?: string | null;
  actionTestID?: string;
  onAction: () => void;
}

/** Shared toast row with one inline button and an optional keyboard shortcut hint. */
export function ActionToast({
  message,
  actionLabel,
  shortcutActionId = null,
  actionTestID,
  onAction,
}: ActionToastProps) {
  const shortcutKeys = useShortcutKeys(shortcutActionId);
  const shortcut = useMemo(
    () => (shortcutKeys ? <Shortcut chord={shortcutKeys} style={styles.shortcut} /> : null),
    [shortcutKeys],
  );

  return (
    <View style={styles.row}>
      <Text style={styles.message}>{message}</Text>
      <Button size="sm" onPress={onAction} testID={actionTestID} trailing={shortcut}>
        {actionLabel}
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
