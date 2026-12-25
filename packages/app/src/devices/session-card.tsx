import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { describeSessionStatus, formatSessionTitle, formatTransportLabel } from "./device-display";
import { StatusDot } from "./status-dot";

const ONLINE_DOT = <StatusDot tone="online" />;
const OFFLINE_DOT = <StatusDot tone="offline" />;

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

/**
 * One connection. `hint` replaces how it is connected. The host keeps a session for a while after its
 * socket closes, and the row does not guess why it closed: a command that finished never returns.
 */
export function SessionRow({ session, hint }: { session: DaemonSessionSummary; hint?: string }) {
  const { t } = useTranslation();
  const { isReconnecting: isDropped } = describeSessionStatus(session, t);
  return (
    <SettingsRow
      label={formatSessionTitle(session, t)}
      hint={hint ?? formatTransportLabel(session.transport, null, t)}
      leading={isDropped ? OFFLINE_DOT : ONLINE_DOT}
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
