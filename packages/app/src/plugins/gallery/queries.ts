import { router } from "expo-router";
import { useMemo } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useShallow } from "zustand/shallow";
import { preloadMarkdownParser } from "@/components/markdown/parser-ready";
import type { PluginUpdatePreview } from "@getpaseo/protocol/messages";
import type { PluginListingIndex } from "@getpaseo/protocol/plugin-registry";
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
import { directoryReader, mergeDirectories } from "./directory";
import type { ListingAnswer } from "./install-target";
import { directoryHosts, type PluginHost } from "./plugin-hosts";
import { buildPluginListingRoute } from "./routes";

// The directory changes when a maintainer publishes, not while someone browses. These queries
// refetch on mount only once stale, so opening a plugin's page does not fetch them again.
const DIRECTORY_STALE_MS = 10 * 60_000;

function useHostReady(serverId: string) {
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  return { client, ready: Boolean(client && connected) };
}

function pluginDirectoryQueryInput({
  client,
  serverId,
  enabled,
}: {
  client: ReturnType<typeof useHostRuntimeClient>;
  serverId: string;
  enabled: boolean;
}): FetchQueriesInput<PluginListingIndex> {
  return {
    queryKey: ["plugin-directory", serverId],
    queryFn: () => {
      if (!client) throw new Error("Plugin host is offline");
      return client.listPluginRegistry();
    },
    enabled,
    dataShape: "value",
    staleTimeMs: DIRECTORY_STALE_MS,
    refetchOnMount: true,
  };
}

/** The host's plugin directory. `supported` is false until the host proxies the registry. */
export function usePluginDirectory(serverId: string) {
  const { client, ready } = useHostReady(serverId);
  // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
  const supported = useHostFeature(serverId, "pluginRegistry");
  const query = useFetchQuery(
    pluginDirectoryQueryInput({ client, serverId, enabled: ready && supported }),
  );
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

const selectIndexes = (queries: readonly { data?: PluginListingIndex }[]) =>
  queries.flatMap(({ data }) => data ?? []);

/** These hosts' directories as one. Where two list the same plugin, the first host's stands for it. */
export function useMergedPluginDirectory(hosts: readonly PluginHost[]) {
  const queryClient = useQueryClient();
  const readers = directoryHosts(hosts);
  const clientOf = (serverId: string) => getHostRuntimeStore().getClient(serverId);
  const queries = useFetchQueries(
    readers.map(({ serverId }) =>
      pluginDirectoryQueryInput({ client: clientOf(serverId), serverId, enabled: true }),
    ),
  );
  const indexes = useShallow(selectIndexes)(queries);
  const index = useMemo(() => mergeDirectories(indexes), [indexes]);
  const directories = readers.map(({ serverId }, position) => {
    const { data, isPending } = queries[position]!;
    return { serverId, pending: isPending, index: data };
  });
  return {
    /** The plugins of the hosts that answered so far. */
    index,
    pending: queries.some((query) => query.isPending),
    /** The host's directory to read a listing from. Undefined while that is not known. */
    readerOf: (listingId: string) => directoryReader(directories, listingId),
    prefetch(listingId: string) {
      const serverId = directoryReader(directories, listingId)?.serverId;
      if (serverId)
        prefetchListing(queryClient, { client: clientOf(serverId), serverId, listingId });
    },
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
function prefetchListing(
  queryClient: QueryClient,
  listing: Omit<Parameters<typeof pluginListingQueryInput>[0], "enabled">,
) {
  preloadMarkdownParser();
  void queryClient.prefetchQuery(
    fetchQueryOptions(pluginListingQueryInput({ ...listing, enabled: true })),
  );
}

/** Opening what one host's directory lists. */
export interface ListingLinks {
  /** Prefetches the listing. Without one, only the Markdown parser is warmed. */
  prepare(listingId: string | undefined): void;
  open(listingId: string): void;
}

export function usePluginListingLinks(serverId: string): ListingLinks {
  const queryClient = useQueryClient();
  const { client, ready } = useHostReady(serverId);
  // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
  const supported = useHostFeature(serverId, "pluginRegistry");
  return useMemo(
    () => ({
      prepare(listingId) {
        preloadMarkdownParser();
        if (!ready || !supported || !client || !listingId) return;
        prefetchListing(queryClient, { client, serverId, listingId });
      },
      open: (listingId) => router.push(buildPluginListingRoute(listingId, serverId)),
    }),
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
