import { useCallback } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { MutableDaemonConfig, MutableDaemonConfigPatch } from "@getpaseo/protocol/messages";
import { useHostQueries, useHostQuery, type HostQueriesInput } from "@/data/host-query";
import { daemonConfigQueryKey, patchDaemonConfig } from "@/data/daemon-config";
import { queryClient as singletonQueryClient } from "@/data/query-client";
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

/** Saves a patch for a settings control, failing when the host is disconnected. */
export function useDaemonConfigMutation(serverId: string) {
  const { t } = useTranslation();
  const { patchConfig } = useDaemonConfig(serverId);
  return useMutation({
    mutationFn: async (patch: MutableDaemonConfigPatch) => {
      const result = await patchConfig(patch);
      if (!result) {
        throw new Error(t("workspace.terminal.hostDisconnected"));
      }
      return result;
    },
  });
}

/** Several hosts' configs, in the order asked for. Null until a host has answered. */
export function useDaemonConfigs(serverIds: readonly string[]): (MutableDaemonConfig | null)[] {
  const queries = useHostQueries(serverIds.map((serverId) => daemonConfigQueryInput(serverId)));
  return queries.map((query) => query.data ?? null);
}

/**
 * Warms a host's config cache outside render, the same way the providers snapshot is prefetched
 * for the focused workspace. The daemon config gates agent profiles in every composer, but no
 * surface read it before the new-workspace draft mounted its picker, so a draft opened for a
 * host whose config had never been fetched (or had been invalidated while unobserved) showed no
 * profiles until something else happened to read the config. Prefetching with the workspace —
 * staleTime Infinity, like the snapshot — fills the cache ahead of that mount.
 */
export function prefetchDaemonConfig(serverId: string, client: DaemonClient): void {
  void singletonQueryClient.prefetchQuery({
    queryKey: daemonConfigQueryKey(serverId),
    staleTime: Infinity,
    gcTime: Infinity,
    queryFn: async () => (await client.getDaemonConfig()).config,
  });
}
