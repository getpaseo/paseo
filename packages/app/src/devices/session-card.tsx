import { Text } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import type { DaemonSessionSummary } from "@getpaseo/protocol/daemon-clients";
import { SettingsCard, SettingsRow } from "@/components/settings";
import { formatSessionTitle, formatTransportLabel } from "./device-display";
import { StatusDot } from "./status-dot";

const ONLINE_DOT = <StatusDot tone="online" />;

/** The connected devices a confirmation names: who each one is and how it is connected. */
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

/** Stands in for the cards while a confirmation cannot name the connected devices. */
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
          ? "devices.accessImpact.clientsLoading"
          : "devices.accessImpact.clientsUnavailable",
      )}
    </Text>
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
