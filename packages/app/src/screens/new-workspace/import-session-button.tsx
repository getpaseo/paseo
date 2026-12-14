import { View } from "react-native";
import Import from "lucide-react-native/icons/import";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";

/**
 * The new workspace screen's entry to Import session: a compact header button on mobile,
 * and a small outlined pill beside the title and launch control on desktop.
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
    <View style={compact ? styles.compact : undefined}>
      <Button
        size="sm"
        // Ghost for its muted text that turns foreground on hover; desktop adds the quiet outline.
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
  pill: {
    borderRadius: theme.borderRadius.full,
    borderColor: theme.colors.borderAccent,
  },
}));
