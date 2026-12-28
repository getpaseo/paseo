import { useCallback, useMemo } from "react";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { SettingsSelect } from "@/components/settings";
import { useDaemonConfig } from "@/hooks/use-daemon-config";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeIsConnected } from "@/runtime/host-runtime";

const INHERIT_SHELL_VALUE = "__inherit__";
const EMPTY_SHELLS: readonly string[] = [];

function shellBasename(shellPath: string): string {
  const parts = shellPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? shellPath;
}

export function AgentShellRow({ serverId }: { serverId: string }) {
  const { t } = useTranslation();
  const isConnected = useHostRuntimeIsConnected(serverId);
  const isSupported = useHostFeature(serverId, "agentShellSetting");
  const { config, patchConfig } = useDaemonConfig(serverId);

  const mutation = useMutation({
    mutationFn: async (next: string | null) => {
      const result = await patchConfig({ agentShell: next });
      if (!result) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return result;
    },
  });

  const handleSelect = useCallback(
    (next: string) => {
      mutation.mutate(next === INHERIT_SHELL_VALUE ? null : next);
    },
    [mutation],
  );

  const handleCustomValue = useCallback(
    (raw: string) => {
      const trimmed = raw.trim();
      mutation.mutate(trimmed.length > 0 ? trimmed : null);
    },
    [mutation],
  );

  const savedShell = config?.agentShell ?? null;
  const inheritedShell = config?.defaultAgentShell ?? null;
  const availableShells = config?.availableAgentShells ?? EMPTY_SHELLS;

  const options = useMemo(() => {
    const defaultLabel = inheritedShell
      ? t("settings.host.agents.shell.systemDefaultWithPath", {
          shell: shellBasename(inheritedShell),
        })
      : t("settings.host.agents.shell.systemDefault");
    const items: Array<{ value: string; label: string }> = [
      { value: INHERIT_SHELL_VALUE, label: defaultLabel },
    ];
    for (const shellPath of availableShells) {
      items.push({
        value: shellPath,
        label: `${shellBasename(shellPath)} (${shellPath})`,
      });
    }
    if (savedShell && !availableShells.includes(savedShell)) {
      items.push({
        value: savedShell,
        label: `${shellBasename(savedShell)} (${savedShell})`,
      });
    }
    return items;
  }, [availableShells, inheritedShell, savedShell, t]);

  if (!config || (!isSupported && config.agentShell === undefined)) return null;

  const hint = savedShell
    ? t("settings.host.agents.shell.hintExplicit", { shell: savedShell })
    : t("settings.host.agents.shell.hint");

  return (
    <SettingsSelect
      label={t("settings.host.agents.shell.title")}
      hint={hint}
      value={savedShell ?? INHERIT_SHELL_VALUE}
      options={options}
      onValueChange={handleSelect}
      searchable
      searchPlaceholder={t("settings.host.agents.shell.searchPlaceholder")}
      allowCustomValue
      customValuePrefix={t("settings.host.agents.shell.customPrefix")}
      onCustomValue={handleCustomValue}
      disabled={!isConnected || mutation.isPending}
      error={mutation.error?.message}
      errorTestID="host-page-agent-shell-error"
      testID="host-page-agent-shell-row"
    />
  );
}
