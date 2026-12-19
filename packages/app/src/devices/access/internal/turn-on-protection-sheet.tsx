import { useCallback, useMemo, useState } from "react";
import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import {
  AdaptiveModalSheet,
  SheetHeaderSubtitle,
  type SheetHeader,
} from "@/components/adaptive-modal-sheet";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { formatSessionTitle, formatTransportLabel } from "@/devices/device-display";
import { StatusDot } from "@/devices/status-dot";
import type { ProtectionImpact, ProtectionSessionItem } from "./model";

const FOOTER_END_ALIGNED = { justifyContent: "flex-end" } as const;
const SNAP_POINTS: string[] = ["72%", "92%"];

export interface TurnOnProtectionSheetProps {
  visible: boolean;
  hostName: string;
  impact: ProtectionImpact;
  /** Whether `impact` is the host's answer. Until it is, nobody is promised to stay connected. */
  clientsStatus: "loading" | "ready" | "error";
  /** A configured password still admits connections once protection is on. */
  passwordConfigured: boolean;
  /** Rejects when the daemon refuses; the sheet shows the message and stays open. */
  onConfirm: () => Promise<void>;
  onClose: () => void;
}

/**
 * Confirms turning protection on by showing who keeps their connection and who is cut off, so the
 * owner is never surprised by a device that drops.
 */
export function TurnOnProtectionSheet({ visible, ...props }: TurnOnProtectionSheetProps) {
  if (!visible) return null;
  return <TurnOnProtectionSheetOpen {...props} />;
}

function TurnOnProtectionSheetOpen({
  hostName,
  impact,
  clientsStatus,
  passwordConfigured,
  onConfirm,
  onClose,
}: Omit<TurnOnProtectionSheetProps, "visible">) {
  const { t } = useTranslation();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleClose = useCallback(() => {
    if (!submitting) onClose();
  }, [onClose, submitting]);

  const handleConfirm = useCallback(async () => {
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("devices.access.protectionError"));
      setSubmitting(false);
      return;
    }
    onClose();
  }, [onClose, onConfirm, t]);

  const header = useMemo<SheetHeader>(
    () => ({
      title: t("devices.protection.title"),
      subtitle: hostName ? <SheetHeaderSubtitle text={hostName} /> : undefined,
    }),
    [hostName, t],
  );

  const footer = (
    <>
      <Button
        variant="secondary"
        onPress={handleClose}
        disabled={submitting}
        testID="turn-on-protection-cancel"
      >
        {t("common.actions.cancel")}
      </Button>
      <Button
        variant="default"
        onPress={handleConfirm}
        loading={submitting}
        testID="turn-on-protection-confirm"
      >
        {submitting ? t("devices.protection.confirming") : t("devices.protection.confirm")}
      </Button>
    </>
  );

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={handleClose}
      dismissible={!submitting}
      footer={footer}
      footerContainerStyle={FOOTER_END_ALIGNED}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={440}
      testID="turn-on-protection-sheet"
    >
      <Text style={styles.intro}>
        {t(passwordConfigured ? "devices.protection.introPassword" : "devices.protection.intro")}
      </Text>
      {clientsStatus === "ready" ? (
        <>
          <SessionGroup
            title={t("devices.protection.staysConnected")}
            items={impact.staysConnected}
            testID="turn-on-protection-stays"
          />
          <SessionGroup
            title={t("devices.protection.disconnects")}
            items={impact.disconnects}
            testID="turn-on-protection-disconnects"
          />
        </>
      ) : (
        <Text style={styles.intro} testID="turn-on-protection-clients-pending">
          {t(
            clientsStatus === "loading"
              ? "devices.protection.clientsLoading"
              : "devices.protection.clientsUnavailable",
          )}
        </Text>
      )}
      {error ? (
        <Alert size="sm" variant="error" description={error} testID="turn-on-protection-error" />
      ) : null}
    </AdaptiveModalSheet>
  );
}

function SessionGroup({
  title,
  items,
  testID,
}: {
  title: string;
  items: readonly ProtectionSessionItem[];
  testID: string;
}) {
  if (items.length === 0) return null;
  return (
    <SettingsSection title={title} flush>
      <SettingsCard testID={testID}>
        {items.map((item) => (
          <SessionRow key={item.sessionId} item={item} />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

function SessionRow({ item }: { item: ProtectionSessionItem }) {
  const { t } = useTranslation();
  const title = formatSessionTitle(item.session, t);
  const thisDevice = t("devices.connected.thisDevice");
  const hint =
    item.isThisDevice && title !== thisDevice
      ? thisDevice
      : formatTransportLabel(item.transport, null, t);
  return (
    <SettingsRow
      label={title}
      hint={hint}
      leading={ONLINE_DOT}
      testID={`turn-on-protection-session-${item.sessionId}`}
    />
  );
}

const ONLINE_DOT = <StatusDot tone="online" />;

const styles = StyleSheet.create((theme) => ({
  intro: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
