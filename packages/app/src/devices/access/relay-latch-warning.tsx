import { useTranslation } from "react-i18next";
import { Alert } from "@/components/ui/alert";
import { useSessionStore } from "@/stores/session-store";
import { admitsUncredentialedRelay } from "./internal/model";
import { useAccessStatus } from "./internal/use-daemon-access";

/**
 * Shown before a change that turns access control on while old relay links still work: it closes
 * them for good. Renders nothing on a host where those links already fail to get in.
 */
export function RelayLatchWarning({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const { data } = useAccessStatus(serverId, true);
  const passwordConfigured = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.passwordConfigured === true,
  );
  if (!data || !admitsUncredentialedRelay({ policy: data.policy, passwordConfigured })) return null;
  return (
    <Alert
      size="sm"
      variant="warning"
      description={t("devices.access.relayLatchWarning")}
      testID="relay-latch-warning"
    />
  );
}
