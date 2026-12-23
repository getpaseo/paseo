import { useCallback } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { preloadMarkdownParser } from "@/components/markdown/parser-ready";
import type { PluginUpdatePreview } from "@getpaseo/protocol/messages";
import { pluginUpdatesQueryKey } from "@/plugins/plugin-list";
import {
  fetchQueryOptions,
  useFetchQueries,
  useFetchQuery,
  type FetchQueriesInput,
} from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";
import type { ListingAnswer } from "./install-target";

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

/**
 * What each host's own directory has for a listing right now. A copy cached while browsing does not
 * count as an answer, because the host installs what its directory has at that moment.
 */
export function useFreshListings(
  lookups: readonly { serverId: string; listingId: string }[],
): ListingAnswer[] {
  const queries = useFetchQueries(
    lookups.map(({ serverId, listingId }) => ({
      ...pluginListingQueryInput({
        client: getHostRuntimeStore().getClient(serverId),
        serverId,
        listingId,
        enabled: true,
      }),
      staleTimeMs: 0,
      retry: 1,
    })),
  );
  return lookups.map((lookup, index) => {
    const query = queries[index]!;
    return {
      ...lookup,
      pending: !query.isFetchedAfterMount,
      listing: query.isError ? undefined : query.data,
    };
  });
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
