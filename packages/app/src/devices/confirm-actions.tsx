import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { Button } from "@/components/ui/button";
import { useIsCompactFormFactor } from "@/constants/layout";

/** Cancel and confirm for a change the host has to answer. */
export function ConfirmActions({
  confirmLabel,
  destructive = false,
  busy,
  onConfirm,
  onCancel,
  confirmTestID,
  cancelTestID,
}: {
  confirmLabel: string;
  destructive?: boolean;
  /** Waiting for the host's answer. */
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  confirmTestID: string;
  cancelTestID: string;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  return (
    <View style={styles.actions}>
      <Button
        variant="secondary"
        style={styles.action}
        onPress={onCancel}
        disabled={busy}
        testID={cancelTestID}
      >
        {t("common.actions.cancel")}
      </Button>
      <Button
        variant={destructive ? "destructive" : "default"}
        style={isCompact ? styles.confirmCompact : styles.action}
        loading={busy}
        onPress={onConfirm}
        testID={confirmTestID}
      >
        {confirmLabel}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  actions: {
    width: "100%",
    flexDirection: "row",
    gap: theme.spacing[3],
  },
  action: {
    flex: 1,
  },
  // On a phone, half the row is too narrow for the label. The split is fixed, not sized to the
  // label, so the buttons hold still when the label changes on submit.
  confirmCompact: {
    flex: 1.6,
  },
}));
