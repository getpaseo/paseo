import { useTranslation } from "react-i18next";
import { Alert } from "@/components/ui/alert";
import { useAccessStatus } from "./internal/use-daemon-access";

/**
 * Shown before a change that turns access control on while old relay links still work: it closes
 * them for good. Renders nothing on a host that already requires relay invites.
 */
export function RelayLatchWarning({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const { data } = useAccessStatus(serverId, true);
  if (data?.policy.relayRequiresAuth !== false) return null;
  return (
    <Alert
      size="sm"
      variant="warning"
      description={t("devices.access.relayLatchWarning")}
      testID="relay-latch-warning"
    />
  );
}
