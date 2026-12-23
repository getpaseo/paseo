import type { QueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import { useFetchQueries, useFetchQuery, type FetchQueriesInput } from "@/data/query";
import { useHostFeature, useHostFeatureMap } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
  useHosts,
} from "@/runtime/host-runtime";

export function pluginListQueryKey(serverId: string) {
  return ["plugins", serverId] as const;
}

export function pluginUpdatesQueryKey(serverId: string) {
  return ["plugin-updates", serverId] as const;
}

/**
 * Refetches what a host's plugins look like after another client or the CLI changed one. Updates
 * go too: their proposals name the revision each plugin had when checked.
 */
export function invalidateHostPlugins(queryClient: QueryClient, serverId: string) {
  void queryClient.invalidateQueries({ queryKey: pluginListQueryKey(serverId) });
  void queryClient.invalidateQueries({ queryKey: pluginUpdatesQueryKey(serverId) });
}

/** A host's configured plugins, as listed on the Plugins screen. One cache entry per host. */
export function usePluginList(serverId: string, options: { enabled?: boolean } = {}) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "pluginManagement");
  return useFetchQuery({
    queryKey: pluginListQueryKey(serverId),
    queryFn: async () => {
      if (!client) throw new Error("Plugin host is offline");
      return client.listPlugins();
    },
    enabled: (options.enabled ?? true) && Boolean(client && connected && supported),
    dataShape: "list",
    staleTimeMs: 1_000,
  });
}

/** The manifest's display name, or the plugin id when it has none. */
export function pluginDisplayName(plugin: Pick<PluginListItem, "id" | "name">): string {
  return plugin.name ?? plugin.id;
}

/** The display name of one configured plugin; its id until the list loads. */
export function usePluginDisplayName(
  target: { serverId: string; pluginId: string } | null,
): string | undefined {
  const plugins = usePluginList(target?.serverId ?? "", { enabled: target !== null });
  if (!target) return undefined;
  const plugin = plugins.data?.find((candidate) => candidate.id === target.pluginId);
  return plugin ? pluginDisplayName(plugin) : target.pluginId;
}

/** One host's plugin list as an entry for `useFetchQueries`, for reading several hosts at once. */
export function pluginListQueryInput(
  serverId: string,
  enabled: boolean,
): FetchQueriesInput<PluginListItem[]> {
  return {
    queryKey: pluginListQueryKey(serverId),
    queryFn: async () => {
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) throw new Error("Plugin host is offline");
      return client.listPlugins();
    },
    enabled,
    dataShape: "list",
    staleTimeMs: 1_000,
  };
}

/** Configured plugins across all connected hosts advertising `pluginManagement`, including server-only plugins. */
export function useConfiguredPluginsAcrossHosts(): readonly Pick<PluginListItem, "id" | "name">[] {
  const hosts = useHosts();
  const serverIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const featureMap = useHostFeatureMap(serverIds, "pluginManagement");
  const queries = useFetchQueries(
    hosts.map(({ serverId }) => {
      const connected = getHostRuntimeStore().getClient(serverId)?.isConnected === true;
      return pluginListQueryInput(serverId, connected && featureMap.get(serverId) === true);
    }),
  );
  return useMemo(
    () =>
      queries.flatMap((query) =>
        (query.data ?? []).map((plugin) => ({
          id: plugin.id,
          name: pluginDisplayName(plugin),
        })),
      ),
    [queries],
  );
}
