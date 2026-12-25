import { useTranslation } from "react-i18next";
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
