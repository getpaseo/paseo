import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { SettingsCard } from "@/components/settings";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { settingsStyles } from "@/styles/settings";
import { DraftTextRow } from "./draft-text-row";
import type { ProviderEntry } from "./provider-config";

/** What an instance is called. Renaming keeps its models and its running agents. */
export function InstanceIdentity({ serverId, entry }: { serverId: string; entry: ProviderEntry }) {
  const { t } = useTranslation();
  const { config, patchConfig } = useDaemonConfig(serverId);
  const providerId = entry.provider;
  const rename = useCallback(
    async (label: string) => {
      await patchConfig({ providers: { [providerId]: { label } } });
    },
    [patchConfig, providerId],
  );
  const describe = useCallback(
    async (description: string) => {
      await patchConfig({ providers: { [providerId]: { description } } });
    },
    [patchConfig, providerId],
  );
  return (
    <View style={settingsStyles.section}>
      <SettingsCard testID="provider-instance-identity">
        <DraftTextRow
          required
          label={t("settings.providers.instance.name")}
          value={entry.label ?? providerId}
          onSave={rename}
        />
        <DraftTextRow
          label={t("settings.providers.instance.description")}
          placeholder={t("settings.providers.instance.optional")}
          value={config?.providers?.[providerId]?.description ?? ""}
          onSave={describe}
        />
      </SettingsCard>
    </View>
  );
}
