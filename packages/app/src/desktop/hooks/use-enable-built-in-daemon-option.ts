import { useCallback } from "react";
import { router } from "expo-router";
import { getIsElectron } from "@/constants/platform";
import {
  useLocalDaemonServerIdState,
  type LocalDaemonServerIdState,
} from "@/hooks/use-is-local-daemon";
import { useHosts } from "@/runtime/host-runtime";
import { useDesktopSettings } from "@/desktop/settings/desktop-settings";
import { useDaemonStatus } from "@/desktop/hooks/use-daemon-status";
import { useBuiltInDaemonManagement } from "@/desktop/hooks/use-built-in-daemon-management";
import { buildSettingsHostSectionRoute } from "@/utils/host-routes";

export interface EnableBuiltInDaemonOption {
  visible: boolean;
  onPress: () => void;
}

export function isBuiltInDaemonOptionVisible(
  isElectron: boolean,
  localDaemon: LocalDaemonServerIdState,
  hosts: readonly { serverId: string }[],
): boolean {
  const isLocalhostConfigured =
    localDaemon.status === "resolved" &&
    localDaemon.serverId !== null &&
    hosts.some((host) => host.serverId === localDaemon.serverId);
  return isElectron && localDaemon.status === "resolved" && !isLocalhostConfigured;
}

export function useEnableBuiltInDaemonOption(): EnableBuiltInDaemonOption {
  const isElectron = getIsElectron();
  const localDaemon = useLocalDaemonServerIdState();
  const hosts = useHosts();
  const { settings, updateSettings } = useDesktopSettings();
  const { data, setStatus, refetch } = useDaemonStatus();
  const { enable } = useBuiltInDaemonManagement({
    daemonStatus: data?.status ?? null,
    settings: settings.daemon,
    updateSettings: (updates) => updateSettings({ daemon: updates }),
    setStatus,
    refreshStatus: refetch,
  });

  const visible = isBuiltInDaemonOptionVisible(isElectron, localDaemon, hosts);

  const onPress = useCallback(() => {
    void (async () => {
      const result = await enable();
      if (result?.kind === "enabled") {
        router.push(buildSettingsHostSectionRoute(result.newStatus.serverId, "daemon"));
      }
    })();
  }, [enable]);

  return { visible, onPress };
}
