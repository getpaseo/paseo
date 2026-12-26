import { useTranslation } from "react-i18next";
import { SettingsCard, SettingsRow, SettingsSection } from "@/components/settings";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { formatCommandLine } from "./command-line";
import { EnvironmentVariableRows } from "./environment-variables";

const NO_VARIABLES: Record<string, string> = {};

/**
 * What config.json passes to this provider's program at launch. The command is read-only here: a
 * config patch can set one but cannot remove it.
 */
export function AdvancedSection({
  serverId,
  provider,
  disabled,
}: {
  serverId: string;
  provider: string;
  /** The provider is being removed, so a write would leave a config entry behind it. */
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const { config } = useDaemonConfig(serverId);
  // What the host holds is unknown until its config has loaded.
  if (!config) return null;
  const configured = config.providers?.[provider];
  const command = configured?.command ? formatCommandLine(configured.command) : null;
  return (
    <SettingsSection title={t("settings.providers.instance.advanced")} testID="provider-advanced">
      <SettingsCard>
        <SettingsRow
          label={t("settings.providers.instance.launchCommand")}
          hint={command ?? t("settings.providers.instance.defaultValue")}
        />
        <EnvironmentVariableRows
          serverId={serverId}
          provider={provider}
          variables={configured?.env ?? NO_VARIABLES}
          disabled={disabled}
        />
      </SettingsCard>
    </SettingsSection>
  );
}
