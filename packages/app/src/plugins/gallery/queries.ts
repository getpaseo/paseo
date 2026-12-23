import { useCallback, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { preloadMarkdownParser } from "@/components/markdown/parser-ready";
import type { PluginUpdatePreview } from "@getpaseo/protocol/messages";
import { pluginListQueryKey } from "@/plugins/plugin-list";
import { fetchQueryOptions, useFetchQuery, type FetchQueriesInput } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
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

/** One host's plugins checked for a newer reviewed version. */
export function pluginUpdatesQueryInput(
  serverId: string,
  enabled: boolean,
): FetchQueriesInput<PluginUpdatePreview[]> {
  return {
    queryKey: pluginUpdatesQueryKey(serverId),
    queryFn: async () => {
      const client = getHostRuntimeStore().getClient(serverId);
      if (!client) throw new Error("Plugin host is offline");
      return client.previewPluginUpdates();
    },
    enabled,
    dataShape: "list",
    staleTimeMs: DIRECTORY_STALE_MS,
    refetchOnMount: true,
  };
}

/**
 * Refetches a host's plugins when another client or the CLI changes them. A change also re-checks
 * updates, whose proposals name the revision each plugin had when checked.
 */
export function PluginCatalogFeed({ serverId }: { serverId: string }) {
  const queryClient = useQueryClient();
  const { client, ready } = useHostReady(serverId);
  const supported = useHostFeature(serverId, "pluginManagement");
  useEffect(() => {
    if (!client || !ready || !supported) return;
    const observation = client.observeEvents(["status.plugin_catalog_changed"]);
    observation.subscribe({
      snapshot: () => {},
      update: (message) => {
        if (message.type !== "status" || message.payload.status !== "plugin_catalog_changed")
          return;
        void queryClient.invalidateQueries({ queryKey: pluginUpdatesQueryKey(serverId) });
        void queryClient.invalidateQueries({ queryKey: pluginListQueryKey(serverId) });
      },
    });
    return () => {
      void observation
        .release()
        .catch((error) => console.warn("[Plugins] Failed to release settings feed", error));
    };
  }, [client, queryClient, ready, serverId, supported]);
  return null;
}
