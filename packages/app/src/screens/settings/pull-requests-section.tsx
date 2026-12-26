import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsSection, SettingsSelect } from "@/components/settings";
import { useAppSettings, type PullRequestActivityOrder } from "@/hooks/use-settings";

const ACTIVITY_ORDERS: readonly PullRequestActivityOrder[] = ["oldest", "newest"];

export function PullRequestsSection() {
  const { t } = useTranslation();
  const { settings, updateSettings } = useAppSettings();
  const options = useMemo(
    () =>
      ACTIVITY_ORDERS.map((value) => ({
        value,
        label: t(`settings.pullRequests.activityOrder.options.${value}`),
      })),
    [t],
  );
  const change = useCallback(
    (pullRequestActivityOrder: PullRequestActivityOrder) =>
      void updateSettings({ pullRequestActivityOrder }),
    [updateSettings],
  );
  return (
    <SettingsSection title={t("settings.pullRequests.title")}>
      <SettingsCard>
        <SettingsSelect
          label={t("settings.pullRequests.activityOrder.label")}
          value={settings.pullRequestActivityOrder}
          options={options}
          onValueChange={change}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
