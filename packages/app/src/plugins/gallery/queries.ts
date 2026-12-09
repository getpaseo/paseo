import { useCallback, useEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PluginMediaAsset } from "@getpaseo/protocol/messages";
import { preloadMarkdownParser } from "@/components/markdown/parser-ready";
import { usePluginList } from "@/plugins/plugin-list";
import { fetchQueryOptions, useFetchQueries, useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { installedPluginMediaEntries } from "./listing";
import { pluginUpdatesQueryKey } from "./operations";

// The directory changes when a maintainer publishes, not while someone browses. These queries
// refetch on mount only once stale, so opening a plugin's page does not fetch them again.
const DIRECTORY_STALE_MS = 10 * 60_000;

function useHostReady(serverId: string) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  return { client, ready: Boolean(client && connected) };
}

/** The host's plugin directory. `supported` is false until the host proxies the registry. */
export function usePluginDirectory(serverId: string) {
  const { client, ready } = useHostReady(serverId);
  // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
  const supported = useHostFeature(serverId, "pluginRegistry");
  const query = useFetchQuery({
    queryKey: ["plugin-directory", serverId] as const,
    queryFn: () => {
      if (!client) throw new Error("Plugin host is offline");
      return client.listPluginRegistry();
    },
    enabled: ready && supported,
    dataShape: "value",
    staleTimeMs: DIRECTORY_STALE_MS,
    refetchOnMount: true,
  });
  return { supported, query };
}

function pluginListingQueryInput({
  client,
  serverId,
  listingId,
  enabled,
}: {
  client: ReturnType<typeof useHostRuntimeClient>;
  serverId: string;
  listingId: string | undefined;
  enabled: boolean;
}) {
  return {
    queryKey: ["plugin-listing", serverId, listingId] as const,
    queryFn: () => {
      if (!client || !listingId) throw new Error("Plugin host is offline");
      return client.getRegistryPlugin(listingId);
    },
    enabled,
    dataShape: "value" as const,
    staleTimeMs: DIRECTORY_STALE_MS,
    refetchOnMount: true,
  };
}

/** One listing with its overview. */
export function usePluginListing(serverId: string, listingId: string | undefined) {
  const { client, ready } = useHostReady(serverId);
  // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
  const supported = useHostFeature(serverId, "pluginRegistry");
  return useFetchQuery(
    pluginListingQueryInput({
      client,
      serverId,
      listingId,
      enabled: ready && supported && listingId !== undefined,
    }),
  );
}

/** Prefetches a listing's overview and warms the Markdown parser before navigation commits. */
export function usePrefetchPluginListing(serverId: string) {
  const queryClient = useQueryClient();
  const { client, ready } = useHostReady(serverId);
  // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
  const supported = useHostFeature(serverId, "pluginRegistry");
  return useCallback(
    (listingId: string | undefined) => {
      preloadMarkdownParser();
      if (!ready || !supported || !client || !listingId) return;
      void queryClient.prefetchQuery(
        fetchQueryOptions(pluginListingQueryInput({ client, serverId, listingId, enabled: true })),
      );
    },
    [client, queryClient, ready, serverId, supported],
  );
}

/** Installed plugins with a newer reviewed version, by plugin ID. */
export function usePluginUpdates(serverId: string) {
  const { client, ready } = useHostReady(serverId);
  // COMPAT(pluginSourceUpdates): added in v0.8.0, remove gate after 2027-03-16.
  const supported = useHostFeature(serverId, "pluginSourceUpdates");
  return useFetchQuery({
    queryKey: pluginUpdatesQueryKey(serverId),
    queryFn: () => {
      if (!client) throw new Error("Plugin host is offline");
      return client.previewPluginUpdates();
    },
    enabled: ready && supported,
    dataShape: "list",
    staleTimeMs: DIRECTORY_STALE_MS,
    refetchOnMount: true,
    select: (previews) => previews.filter((preview) => preview.outcome === "update"),
  });
}

/** Refetches the plugin list when another client or the CLI changes it. */
function usePluginCatalogFeed(serverId: string, refetch: () => unknown) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useHostFeature(serverId, "pluginManagement");
  useEffect(() => {
    if (!client || !connected || !supported) return;
    const observation = client.observeEvents(["status.plugin_catalog_changed"]);
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type === "status" && message.payload.status === "plugin_catalog_changed")
          void refetch();
      },
    });
    return () => {
      void observation
        .release()
        .catch((error) => console.warn("[Plugins] Failed to release settings feed", error));
    };
  }, [client, connected, supported, refetch]);
}

export function pluginMediaQueryKey(serverId: string, pluginId?: string, path?: string) {
  if (pluginId === undefined) return ["plugin-media", serverId] as const;
  if (path === undefined) return ["plugin-media", serverId, pluginId] as const;
  return ["plugin-media", serverId, pluginId, path] as const;
}

export type ResolvedMediaItem =
  | { key: string; status: "ready"; url: string }
  | { key: string; status: "loading" };

/** Resolves declared manifest `media` image entries for an unlisted installed plugin. */
export function usePluginLocalMedia(
  serverId: string,
  pluginId: string | undefined,
  media: readonly string[] | undefined,
): ResolvedMediaItem[] {
  const { client, ready } = useHostReady(serverId);
  // COMPAT(pluginLocalMedia): added in v0.21.0, remove gate after 2027-06-09.
  const supported = useHostFeature(serverId, "pluginLocalMedia");
  const entries = useMemo(() => installedPluginMediaEntries(media), [media]);
  const localPaths = useMemo(
    () => entries.flatMap((entry) => (entry.kind === "local" ? [entry.path] : [])),
    [entries],
  );
  const queries = useFetchQueries<PluginMediaAsset | null>(
    useMemo(
      () =>
        localPaths.map((mediaPath) => ({
          queryKey: pluginMediaQueryKey(serverId, pluginId, mediaPath),
          queryFn: () => {
            if (!client || !pluginId) throw new Error("Plugin host is offline");
            return client.getPluginMedia(pluginId, mediaPath);
          },
          enabled: ready && supported && pluginId !== undefined,
          dataShape: "value" as const,
          staleTimeMs: DIRECTORY_STALE_MS,
          refetchOnMount: true,
        })),
      [client, localPaths, pluginId, ready, serverId, supported],
    ),
  );
  return useMemo(() => {
    const localIndexByPath = new Map(localPaths.map((mediaPath, index) => [mediaPath, index]));
    const items: ResolvedMediaItem[] = [];
    for (const entry of entries) {
      if (entry.kind === "remote") {
        items.push({ key: entry.key, status: "ready", url: entry.url });
        continue;
      }
      if (!supported) continue;
      const index = localIndexByPath.get(entry.path);
      const query = index === undefined ? undefined : queries[index];
      if (!query) continue;
      if (query.data) {
        items.push({
          key: entry.key,
          status: "ready",
          url: `data:${query.data.mimeType};base64,${query.data.data}`,
        });
      } else if (query.isPending && ready) {
        items.push({ key: entry.key, status: "loading" });
      }
    }
    return items;
  }, [entries, localPaths, queries, ready, supported]);
}

/**
 * The host's plugins, refetched whenever another client or the CLI changes them. A change also
 * re-checks updates, whose proposals name the revision each plugin had when checked.
 */
export function useLivePluginList(serverId: string) {
  const plugins = usePluginList(serverId);
  const queryClient = useQueryClient();
  const { refetch } = plugins;
  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: pluginUpdatesQueryKey(serverId) });
    void queryClient.invalidateQueries({ queryKey: pluginMediaQueryKey(serverId) });
    return refetch();
  }, [queryClient, refetch, serverId]);
  usePluginCatalogFeed(serverId, refresh);
  return plugins;
}
