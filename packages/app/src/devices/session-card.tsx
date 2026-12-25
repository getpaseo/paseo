import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { describeSessionStatus, formatSessionTitle, formatTransportLabel } from "./device-display";
import { StatusDot } from "./status-dot";

const STATUS_DOTS = {
  online: <StatusDot tone="online" />,
  warning: <StatusDot tone="warning" />,
};

/** The other connections a confirmation names: who each one is and how it is connected. */
export function SessionCard({
  sessions,
  testID,
}: {
  sessions: readonly DaemonSessionSummary[];
  testID: string;
}) {
  return (
    <SettingsCard testID={testID}>
      {sessions.map((session) => (
        <SessionRow key={session.sessionId} session={session} />
      ))}
    </SettingsCard>
  );
}

/** Stands in for the card while a confirmation cannot name the connected devices. */
export function SessionsPending({
  status,
  testID,
}: {
  status: "loading" | "error";
  testID: string;
}) {
  const { t } = useTranslation();
  return (
    <Text style={styles.pending} testID={testID}>
      {t(
        status === "loading"
          ? "devices.accessControl.clientsLoading"
          : "devices.accessControl.clientsUnavailable",
      )}
    </Text>
  );
}

/** One connection. `hint` replaces how it is connected, or that it dropped a moment ago. */
export function SessionRow({ session, hint }: { session: DaemonSessionSummary; hint?: string }) {
  const { t } = useTranslation();
  const { tone, label: reconnecting } = describeSessionStatus(session, t);
  return (
    <SettingsRow
      label={formatSessionTitle(session, t)}
      hint={hint ?? reconnecting ?? formatTransportLabel(session.transport, null, t)}
      leading={STATUS_DOTS[tone]}
      testID={`connected-session-${session.sessionId}`}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  pending: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
}));
