import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { useHostQueries, useHostQuery, type HostQueriesInput } from "@/data/host-query";
import { daemonConfigQueryKey, patchDaemonConfig } from "@/data/daemon-config";
import { useHostRuntimeClient } from "@/runtime/host-runtime";

interface UseDaemonConfigResult {
  config: MutableDaemonConfig | null;
  isLoading: boolean;
  patchConfig: (patch: MutableDaemonConfigPatch) => Promise<MutableDaemonConfig | undefined>;
}

/** How every reader fills a host's entry in the config cache. */
function daemonConfigQueryInput(serverId: string | null): HostQueriesInput<MutableDaemonConfig> {
  return {
    serverId,
    queryKey: daemonConfigQueryKey(serverId),
    dataShape: "value",
    staleTimeMs: "untilInvalidated",
    gcTime: Infinity,
    read: async (client) => (await client.getDaemonConfig()).config,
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
  const queryClient = useQueryClient();
  const client = useHostRuntimeClient(serverId ?? "");
  const configQuery = useHostQuery(daemonConfigQueryInput(serverId));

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
  const queries = useHostQueries(serverIds.map((serverId) => daemonConfigQueryInput(serverId)));
  return queries.map((query) => query.data ?? null);
}
