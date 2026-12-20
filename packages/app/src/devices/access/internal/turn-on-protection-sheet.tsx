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
import type { TurnOnOutcome } from "./change-lock";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { ProtectionImpact } from "./model";

const FOOTER_END_ALIGNED = { justifyContent: "flex-end" } as const;
const SNAP_POINTS: string[] = ["72%", "92%"];
const ONLINE_DOT = <StatusDot tone="online" />;

export interface TurnOnProtectionSheetProps {
  visible: boolean;
  hostName: string;
  impact: ProtectionImpact;
  /** A configured password still admits connections once protection is on. */
  passwordConfigured: boolean;
  /** Anything but `done` keeps the sheet open and shows why. */
  onConfirm: () => Promise<TurnOnOutcome>;
  onClose: () => void;
}

/**
 * Confirms turning protection on by showing who keeps their connection and who is cut off, so the
 * owner is never surprised by a device that drops. It cannot be dismissed while the change is in
 * flight, because its answer is what the sheet shows.
 */
export function TurnOnProtectionSheet({ visible, ...props }: TurnOnProtectionSheetProps) {
  if (!visible) return null;
  return <TurnOnProtectionSheetOpen {...props} />;
}

function TurnOnProtectionSheetOpen({
  hostName,
  impact,
  passwordConfigured,
  onConfirm,
  onClose,
}: Omit<TurnOnProtectionSheetProps, "visible">) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleConfirm = useCallback(async () => {
    setBusy(true);
    setError(null);
    const outcome = await onConfirm();
    if (outcome.status === "done") {
      onClose();
      return;
    }
    setError(outcome.status === "busy" ? t("devices.access.protectionError") : outcome.message);
    setBusy(false);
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
        onPress={onClose}
        disabled={busy}
        testID="turn-on-protection-cancel"
      >
        {t("common.actions.cancel")}
      </Button>
      <Button
        variant="default"
        onPress={handleConfirm}
        loading={busy}
        testID="turn-on-protection-confirm"
      >
        {busy ? t("devices.protection.confirming") : t("devices.protection.confirm")}
      </Button>
    </>
  );

  return (
    <AdaptiveModalSheet
      visible
      header={header}
      onClose={onClose}
      dismissible={!busy}
      footer={footer}
      footerContainerStyle={FOOTER_END_ALIGNED}
      snapPoints={SNAP_POINTS}
      desktopMaxWidth={440}
      testID="turn-on-protection-sheet"
    >
      <Text style={styles.intro}>
        {t(passwordConfigured ? "devices.protection.introPassword" : "devices.protection.intro")}
      </Text>
      {impact.clientsStatus === "ready" ? (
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
            impact.clientsStatus === "loading"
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
  items: readonly DaemonSessionSummary[];
  testID: string;
}) {
  if (items.length === 0) return null;
  return (
    <SettingsSection title={title} flush>
      <SettingsCard testID={testID}>
        {items.map((session) => (
          <SessionRow key={session.sessionId} session={session} />
        ))}
      </SettingsCard>
    </SettingsSection>
  );
}

function SessionRow({ session }: { session: DaemonSessionSummary }) {
  const { t } = useTranslation();
  const title = formatSessionTitle(session, t);
  const thisDevice = t("devices.connected.thisDevice");
  const hint =
    session.isCurrentSession && title !== thisDevice
      ? thisDevice
      : formatTransportLabel(session.transport, null, t);
  return (
    <SettingsRow
      label={title}
      hint={hint}
      leading={ONLINE_DOT}
      testID={`turn-on-protection-session-${session.sessionId}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  intro: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
