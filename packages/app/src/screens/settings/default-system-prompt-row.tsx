import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsRow } from "@/components/settings";
import { Switch } from "@/components/ui/switch";
import { useDaemonConfig, useDaemonConfigMutation } from "@/hooks/use-daemon-config";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";

/** The "Default system prompt" switch for Settings and setup. Each caller owns the value. */
export function DefaultSystemPromptSwitchRow({
  value,
  onValueChange,
  disabled,
  error,
}: {
  /** `null` while the host's config loads. */
  value: boolean | null;
  onValueChange: (enabled: boolean) => void;
  disabled?: boolean;
  error?: string;
}) {
  const { t } = useTranslation();
  const label = t("settings.host.orchestration.defaultSystemPrompt.title");
  return (
    <SettingsRow
      label={label}
      hint={t("settings.host.orchestration.defaultSystemPrompt.hint")}
      error={error}
    >
      <Switch
        value={value}
        onValueChange={onValueChange}
        disabled={disabled}
        accessibilityLabel={label}
      />
    </SettingsRow>
  );
}

/**
 * The switch bound to the host's config. Render it only for a host with the `defaultSystemPrompt`
 * feature.
 */
export function HostDefaultSystemPromptRow({ serverId }: { serverId: string }) {
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config } = useDaemonConfig(serverId);
  const { mutate, isPending, error } = useDaemonConfigMutation(serverId);
  const handleValueChange = useCallback(
    (enabled: boolean) => mutate({ defaultSystemPrompt: enabled }),
    [mutate],
  );

  return (
    <DefaultSystemPromptSwitchRow
      value={config ? config.defaultSystemPrompt === true : null}
      onValueChange={handleValueChange}
      disabled={!isConnected || isPending}
      error={error?.message}
    />
  );
}
