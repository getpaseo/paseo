import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { SettingsRow } from "@/components/settings";
import { Switch } from "@/components/ui/switch";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";

/** The "Default system prompt" switch for Settings and setup. Each caller owns the value. */
export function DefaultSystemPromptSwitchRow({
  value,
  onValueChange,
  disabled,
  error,
}: {
  value: boolean;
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
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const { config, patchConfig } = useDaemonConfig(serverId);
  const { mutate, isPending, error } = useMutation({
    mutationFn: async (enabled: boolean) => {
      const result = await patchConfig({ defaultSystemPrompt: enabled });
      if (!result) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return result;
    },
  });
  const handleValueChange = useCallback((enabled: boolean) => mutate(enabled), [mutate]);

  return (
    <DefaultSystemPromptSwitchRow
      value={config?.defaultSystemPrompt === true}
      onValueChange={handleValueChange}
      disabled={!isConnected || isPending}
      error={error?.message}
    />
  );
}
