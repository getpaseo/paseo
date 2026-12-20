import { useMemo, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { SheetHeaderSubtitle, type SheetHeader } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";

export function useBotSheetHeader(title: string, subtitle?: string): SheetHeader {
  return useMemo(
    () => ({ title, ...(subtitle ? { subtitle: <SheetHeaderSubtitle text={subtitle} /> } : {}) }),
    [subtitle, title],
  );
}

export function BotModalFooter({
  cancelLabel,
  confirmLabel,
  onCancel,
  onConfirm,
  pending,
  canConfirm = true,
  confirmTestID,
}: {
  cancelLabel?: string;
  confirmLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
  pending: boolean;
  canConfirm?: boolean;
  confirmTestID?: string;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <View style={styles.footer}>
      <Button variant="secondary" onPress={onCancel} disabled={pending}>
        {cancelLabel ?? t("common.actions.cancel")}
      </Button>
      <Button
        variant="default"
        loading={pending}
        disabled={!canConfirm || pending}
        onPress={onConfirm}
        testID={confirmTestID}
      >
        {confirmLabel}
      </Button>
    </View>
  );
}

export function BotModalBody({ children }: { children: ReactNode }): ReactElement {
  return <View style={styles.body}>{children}</View>;
}

const styles = StyleSheet.create((theme) => ({
  footer: { flex: 1, flexDirection: "row", justifyContent: "flex-end", gap: theme.spacing[2] },
  body: { gap: theme.spacing[4], paddingVertical: theme.spacing[2] },
}));
