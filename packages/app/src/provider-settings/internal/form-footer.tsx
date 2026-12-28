import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";

/** Cancel beside the action that finishes a provider form, in its sheet's footer. */
export function FormFooter({
  submitLabel,
  onCancel,
  onSubmit,
  canSubmit,
  submitting,
  cancelDisabled,
  cancelTestID,
  submitTestID,
}: {
  submitLabel: string;
  onCancel: () => void;
  onSubmit: () => void;
  canSubmit: boolean;
  submitting: boolean;
  cancelDisabled?: boolean;
  cancelTestID?: string;
  submitTestID: string;
}) {
  const { t } = useTranslation();
  return (
    <View style={styles.footer}>
      <Button
        style={styles.button}
        variant="secondary"
        onPress={onCancel}
        disabled={cancelDisabled}
        testID={cancelTestID}
      >
        {t("common.actions.cancel")}
      </Button>
      <Button
        style={styles.button}
        variant="default"
        onPress={onSubmit}
        disabled={!canSubmit}
        loading={submitting}
        testID={submitTestID}
      >
        {submitLabel}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  button: {
    flex: 1,
  },
}));
