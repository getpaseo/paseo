import { useCallback, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { useReplicaQueries, useReplicaQuery } from "@/data/query";
import { daemonConfigQueryKey, patchDaemonConfig } from "@/data/daemon-config";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeConnectionStatuses,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";

interface UseDaemonConfigResult {
  config: MutableDaemonConfig | null;
  isLoading: boolean;
  patchConfig: (patch: MutableDaemonConfigPatch) => Promise<MutableDaemonConfig | undefined>;
}

export function useDaemonConfig(serverId: string | null): UseDaemonConfigResult {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId ?? "");
  const isConnected = useHostRuntimeIsConnected(serverId ?? "");
  const queryKey = useMemo(() => daemonConfigQueryKey(serverId), [serverId]);

  const configQuery = useReplicaQuery({
    queryKey,
    enabled: Boolean(serverId && client && isConnected),
    pushEvent: "status:daemon_config_changed",
    queryFn: async () => {
      if (!client) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      const result = await client.getDaemonConfig();
      return result.config;
    },
  });

  const patchConfig = useCallback(
    async (patch: MutableDaemonConfigPatch) => {
      if (!client) {
        return undefined;
      }
      return patchDaemonConfig({ client, queryClient, serverId, patch });
    },
    [client, queryClient, serverId],
  );

  return {
    config: configQuery.data ?? null,
    isLoading: configQuery.isLoading,
    patchConfig,
  };
}

/** Several hosts' configs, in the order asked for. Null until a host has answered. */
export function useDaemonConfigs(serverIds: readonly string[]): (MutableDaemonConfig | null)[] {
  const { t } = useTranslation();
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const queries = useReplicaQueries(
    serverIds.map((serverId) => ({
      queryKey: daemonConfigQueryKey(serverId),
      enabled: statuses.get(serverId) === "online",
      pushEvent: "status:daemon_config_changed",
      queryFn: async () => {
        const client = getHostRuntimeStore().getClient(serverId);
        if (!client) throw new Error(t("workspace.terminal.hostDisconnected"));
        return (await client.getDaemonConfig()).config;
      },
    })),
  );
  return queries.map((query) => query.data ?? null);
}
