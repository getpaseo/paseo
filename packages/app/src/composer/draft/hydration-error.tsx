import { View } from "react-native";
import { AppearanceText as Text } from "@/appearance/text";
import { StyleSheet } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { AgentInputDraft } from "./input-draft";

export function DraftHydrationError({
  draft,
}: {
  draft: Pick<AgentInputDraft, "hydrationError" | "retryHydration">;
}) {
  const { t } = useTranslation();
  if (!draft.hydrationError) return null;
  return (
    <View style={styles.row}>
      <Text accessibilityRole="alert" style={styles.message}>
        {t("composer.errors.draftLoadFailed")}
      </Text>
      <Button variant="secondary" size="sm" onPress={draft.retryHydration}>
        {t("common.actions.retry")}
      </Button>
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[2],
  },
  message: { flex: 1, color: theme.colors.palette.red[300], fontSize: theme.fontSize.sm },
}));
