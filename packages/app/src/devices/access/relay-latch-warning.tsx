import { useTranslation } from "react-i18next";
import { Alert } from "@/components/ui/alert";

/**
 * Shown before a change that turns access control on while old relay links still work: it closes
 * them for good.
 */
export function RelayLatchWarning() {
  const { t } = useTranslation();
  return (
    <Alert
      size="sm"
      variant="warning"
      description={t("devices.access.relayLatchWarning")}
      testID="relay-latch-warning"
    />
  );
}
