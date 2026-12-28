import Import from "lucide-react-native/icons/import";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";

/**
 * The new workspace screen's way into Import session: a ghost button in the header on compact
 * layouts, an outlined pill under the composer otherwise. Both are muted until hovered.
 */
export function ImportSessionButton({
  compact,
  onPress,
}: {
  compact: boolean;
  onPress: () => void;
}) {
  const { t } = useTranslation();
  return (
    <View style={compact ? styles.compact : styles.wide}>
      <Button
        // Ghost for its muted text that turns foreground on hover; the pill adds the outline.
        variant="ghost"
        leftIcon={Import}
        numberOfLines={compact ? 1 : undefined}
        onPress={onPress}
        style={compact ? styles.compactButton : styles.pill}
        textStyle={compact ? styles.compactText : undefined}
        testID="new-workspace-import-session"
      >
        {t("importSession.title")}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  compact: {
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "100%",
  },
  compactButton: {
    maxWidth: "100%",
  },
  compactText: {
    flexShrink: 1,
  },
  // The composer sits spacing[4] in from the dock; the pill's border lines up with the
  // composer's border, spacing[4] below it.
  wide: {
    alignItems: "flex-start",
    paddingHorizontal: theme.spacing[4],
    paddingTop: theme.spacing[4],
  },
  pill: {
    borderRadius: theme.borderRadius.full,
    borderColor: theme.colors.borderAccent,
  },
}));
