import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderSubtitle,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { SheetOutcome } from "./change-lock";

const SNAP_POINTS: string[] = ["72%", "92%"];

export interface ConfirmChangeSheetProps<Effects> {
  title: string;
  hostName: string;
  effects: Effects;
  confirmLabel: string;
  /** Replaces the label, beside a spinner, while the change is made. Without it the button dims. */
  savingLabel?: string;
  confirmVariant?: "default" | "destructive";
  /** What to say when another change is still running. */
  busyMessage: string;
  snapPoints?: string[];
  testID: string;
  /** Anything but `done` keeps the sheet open and shows why. */
  onConfirm: () => Promise<SheetOutcome>;
  onClose: () => void;
  /** Says what the change does on this host. */
  children: (effects: Effects) => ReactNode;
}

/**
 * Confirms a change to who may connect by saying what it does on this host before it is made. It
 * cannot be dismissed while the change is in flight, because its answer is what the sheet shows.
 */
export function ConfirmChangeSheet<Effects>({
  title,
  hostName,
  effects: currentEffects,
  confirmLabel,
  savingLabel,
  confirmVariant = "default",
  busyMessage,
  snapPoints = SNAP_POINTS,
  testID,
  onConfirm,
  onClose,
  children,
}: ConfirmChangeSheetProps<Effects>) {
  const { t } = useTranslation();
  // What was confirmed stays on screen until the host answers: its answer can arrive after news of
  // the change itself, which would have the sheet describe making it a second time.
  const [submitted, setSubmitted] = useState<{ effects: Effects } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { effects } = submitted ?? { effects: currentEffects };
  const busy = submitted !== null;

  const handleConfirm = useCallback(async () => {
    setSubmitted({ effects: currentEffects });
    setError(null);
    const outcome = await onConfirm();
    if (outcome.status === "done") {
      onClose();
      return;
    }
    if (outcome.status === "busy") {
      setError(busyMessage);
    } else if (outcome.status === "connection_lost") {
      setError(t("devices.access.changeConnectionLost"));
    } else {
      setError(outcome.message);
    }
    setSubmitted(null);
  }, [busyMessage, currentEffects, onClose, onConfirm, t]);

  const header = useMemo<SheetHeader>(
    () => ({
      title,
      subtitle: hostName ? <SheetHeaderSubtitle text={hostName} /> : undefined,
    }),
    [hostName, title],
  );

  // The footer never scrolls, so an error here is seen however long the content above it is.
  const footer = useMemo(
    () => (
      <View style={styles.footer}>
        {error ? (
          <Alert size="sm" variant="error" description={error} testID={`${testID}-error`} />
        ) : null}
        <View style={styles.actions}>
          <Button variant="secondary" onPress={onClose} disabled={busy} testID={`${testID}-cancel`}>
            {t("common.actions.cancel")}
          </Button>
          <Button
            variant={confirmVariant}
            onPress={handleConfirm}
            disabled={busy}
            loading={busy && savingLabel !== undefined}
            testID={`${testID}-confirm`}
          >
            {busy ? (savingLabel ?? confirmLabel) : confirmLabel}
          </Button>
        </View>
      </View>
    ),
    [busy, confirmLabel, confirmVariant, error, handleConfirm, onClose, savingLabel, t, testID],
  );

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      dismissible={!busy}
      footer={footer}
      snapPoints={snapPoints}
      desktopMaxWidth={440}
      testID={`${testID}-sheet`}
    >
      {children(effects)}
    </AdaptiveModalSheet>
  );
}

export function SheetIntro({ children, testID }: { children: string; testID: string }) {
  return (
    <Text style={styles.intro} testID={testID}>
      {children}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  footer: {
    flex: 1,
    gap: theme.spacing[3],
  },
  actions: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: theme.spacing[2],
  },
  intro: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    lineHeight: Math.round(theme.fontSize.base * 1.4),
  },
}));
