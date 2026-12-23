import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { useReplicaQueries, useReplicaQuery, type ReplicaQueriesInput } from "@/data/query";
import { daemonConfigQueryKey, patchDaemonConfig } from "@/data/daemon-config";
import {
  type HostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeConnectionStatuses,
  useHostRuntimeIsConnected,
  useHostRuntimeStore,
} from "@/runtime/host-runtime";

interface UseDaemonConfigResult {
  config: MutableDaemonConfig | null;
  isLoading: boolean;
  patchConfig: (patch: MutableDaemonConfigPatch) => Promise<MutableDaemonConfig | undefined>;
}

/** How every reader fills a host's entry in the config cache. */
function daemonConfigQueryInput(
  store: HostRuntimeStore,
  serverId: string | null,
  { connected, disconnectedMessage }: { connected: boolean; disconnectedMessage: string },
): ReplicaQueriesInput<MutableDaemonConfig> {
  return {
    queryKey: daemonConfigQueryKey(serverId),
    enabled: serverId !== null && connected,
    pushEvent: "status:daemon_config_changed",
    queryFn: async () => {
      const client = serverId === null ? null : store.getClient(serverId);
      if (!client) throw new Error(disconnectedMessage);
      return (await client.getDaemonConfig()).config;
    },
  };
}

/** The config alone, for readers that only need to look something up on a host. */
export function useDaemonConfigData(
  serverId: string | null,
  enabled = true,
): MutableDaemonConfig | null {
  const { t } = useTranslation();
  const store = useHostRuntimeStore();
  const client = useHostRuntimeClient(serverId ?? "");
  const isConnected = useHostRuntimeIsConnected(serverId ?? "");
  const configQuery = useReplicaQuery(
    daemonConfigQueryInput(store, serverId, {
      connected: Boolean(enabled && client && isConnected),
      disconnectedMessage: t("workspace.terminal.hostDisconnected"),
    }),
  );
  return configQuery.data ?? null;
}

export function useDaemonConfig(serverId: string | null): UseDaemonConfigResult {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const store = useHostRuntimeStore();
  const client = useHostRuntimeClient(serverId ?? "");
  const isConnected = useHostRuntimeIsConnected(serverId ?? "");
  const configQuery = useReplicaQuery(
    daemonConfigQueryInput(store, serverId, {
      connected: Boolean(client && isConnected),
      disconnectedMessage: t("workspace.terminal.hostDisconnected"),
    }),
  );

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
  const store = useHostRuntimeStore();
  const statuses = useHostRuntimeConnectionStatuses(serverIds);
  const queries = useReplicaQueries(
    serverIds.map((serverId) =>
      daemonConfigQueryInput(store, serverId, {
        connected: statuses.get(serverId) === "online",
        disconnectedMessage: t("workspace.terminal.hostDisconnected"),
      }),
    ),
  );
  return queries.map((query) => query.data ?? null);
}
