import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { SettingsCard, SettingsCollapsibleRow, SettingsRow } from "@/components/settings";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { settingsStyles } from "@/styles/settings";
import { formatCommandLine } from "./command-line";

/**
 * The overrides config.json holds for this provider, folded away. They are read-only: a config patch
 * can set a command but cannot remove one, and environment values may be credentials.
 */
export function AdvancedSection({ serverId, provider }: { serverId: string; provider: string }) {
  const { t } = useTranslation();
  const { config } = useDaemonConfig(serverId);
  const configured = config?.providers?.[provider];
  if (!configured) return null;
  const command = configured.command ? formatCommandLine(configured.command) : null;
  const variables = Object.keys(configured.env ?? {}).join(", ");
  return (
    <View style={settingsStyles.section}>
      <SettingsCard>
        <SettingsCollapsibleRow
          label={t("settings.providers.instance.advanced")}
          hint={t("settings.providers.instance.advancedHint")}
          testID="provider-advanced"
        >
          <SettingsRow
            label={t("settings.providers.instance.launchCommand")}
            hint={command ?? t("settings.providers.instance.defaultValue")}
          />
          <SettingsRow
            label={t("settings.providers.instance.environment")}
            hint={variables || t("settings.providers.instance.none")}
          />
        </SettingsCollapsibleRow>
      </SettingsCard>
    </View>
  );
}
