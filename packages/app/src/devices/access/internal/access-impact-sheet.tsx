import { useCallback, useMemo, useState, type ReactNode } from "react";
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
import type { SheetOutcome } from "./change-lock";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import type { AccessImpact } from "./model";

const FOOTER_END_ALIGNED = { justifyContent: "flex-end" } as const;
const SNAP_POINTS: string[] = ["72%", "92%"];
const ONLINE_DOT = <StatusDot tone="online" />;

const CHANGES = {
  enable: {
    title: "devices.accessImpact.enableTitle",
    intro: "devices.accessImpact.enableIntro",
    confirm: "devices.accessImpact.enableConfirm",
    confirming: "devices.accessImpact.enabling",
    testID: "enable-access-control",
  },
  /** A host password keeps admitting, so turning access control on leaves it as a way in. */
  enableKeepingPassword: {
    title: "devices.accessImpact.enableTitle",
    intro: "devices.access.enableHintPassword",
    confirm: "devices.accessImpact.enableConfirm",
    confirming: "devices.accessImpact.enabling",
    testID: "enable-access-control",
  },
  relayInvites: {
    title: "devices.accessImpact.relayTitle",
    intro: "devices.accessImpact.relayIntro",
    confirm: "devices.accessImpact.relayConfirm",
    confirming: "devices.accessImpact.relayConfirming",
    testID: "require-relay-invites",
  },
} as const;

export interface AccessImpactSheetProps {
  visible: boolean;
  change: keyof typeof CHANGES;
  hostName: string;
  impact: AccessImpact;
  /** A consequence beyond who is connected right now. */
  warning?: ReactNode;
  /** Anything but `done` keeps the sheet open and shows why. */
  onConfirm: () => Promise<SheetOutcome>;
  onClose: () => void;
}

/**
 * Confirms a change that drops connections by showing who keeps theirs and who is cut off, so the
 * owner is never surprised by a device that drops. It cannot be dismissed while the change is in
 * flight, because its answer is what the sheet shows.
 */
export function AccessImpactSheet({ visible, ...props }: AccessImpactSheetProps) {
  if (!visible) return null;
  return <AccessImpactSheetOpen {...props} />;
}

function AccessImpactSheetOpen({
  change,
  hostName,
  impact,
  warning,
  onConfirm,
  onClose,
}: Omit<AccessImpactSheetProps, "visible">) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = CHANGES[change];

  const handleConfirm = useCallback(async () => {
    setBusy(true);
    setError(null);
    const outcome = await onConfirm();
    if (outcome.status === "done") {
      onClose();
      return;
    }
    setError(outcome.status === "busy" ? t("devices.access.changeError") : outcome.message);
    setBusy(false);
  }, [onClose, onConfirm, t]);

  const header = useMemo<SheetHeader>(
    () => ({
      title: t(copy.title),
      subtitle: hostName ? <SheetHeaderSubtitle text={hostName} /> : undefined,
    }),
    [copy.title, hostName, t],
  );

  const footer = (
    <>
      <Button
        variant="secondary"
        onPress={onClose}
        disabled={busy}
        testID={`${copy.testID}-cancel`}
      >
        {t("common.actions.cancel")}
      </Button>
      <Button
        variant="default"
        onPress={handleConfirm}
        loading={busy}
        testID={`${copy.testID}-confirm`}
      >
        {busy ? t(copy.confirming) : t(copy.confirm)}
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
      testID={`${copy.testID}-sheet`}
    >
      <Text style={styles.intro}>{t(copy.intro)}</Text>
      {warning}
      {impact.clientsStatus === "ready" ? (
        <>
          <SessionGroup
            title={t("devices.accessImpact.staysConnected")}
            items={impact.staysConnected}
            testID={`${copy.testID}-stays`}
          />
          <SessionGroup
            title={t("devices.accessImpact.disconnects")}
            items={impact.disconnects}
            testID={`${copy.testID}-disconnects`}
          />
        </>
      ) : (
        <Text style={styles.intro} testID={`${copy.testID}-clients-pending`}>
          {t(
            impact.clientsStatus === "loading"
              ? "devices.accessImpact.clientsLoading"
              : "devices.accessImpact.clientsUnavailable",
          )}
        </Text>
      )}
      {error ? (
        <Alert size="sm" variant="error" description={error} testID={`${copy.testID}-error`} />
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
      testID={`access-impact-session-${session.sessionId}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  intro: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
