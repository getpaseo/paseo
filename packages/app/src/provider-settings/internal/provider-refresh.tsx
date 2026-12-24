import RotateCw from "lucide-react-native/icons/rotate-cw";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useTimeAgo } from "@/hooks/use-time-ago";

/** Asking the provider again for its status, version and models. */
export interface ProviderRefresh {
  /** When the provider last answered. Absent before its first answer. */
  checkedAt: string | undefined;
  /** A check is running, whoever asked for it. */
  busy: boolean;
  run: () => void;
}

/** "Checked 5m ago", kept current, or nothing before the provider's first answer. */
export function useCheckedLabel(checkedAt: string | undefined): string | undefined {
  const { t } = useTranslation();
  const time = useTimeAgo(checkedAt ? new Date(checkedAt) : null);
  return checkedAt ? t("settings.providers.detail.checked", { time }) : undefined;
}

/** Refresh as an icon in a section header. */
export function ProviderRefreshButton({ refresh }: { refresh: ProviderRefresh }) {
  const { t } = useTranslation();
  const label = refresh.busy
    ? t("settings.providers.diagnostic.refreshing")
    : t("settings.providers.diagnostic.refresh");
  return (
    <Button
      variant="ghost"
      leftIcon={RotateCw}
      onPress={refresh.run}
      loading={refresh.busy}
      accessibilityLabel={label}
      testID="provider-refresh"
    />
  );
}
