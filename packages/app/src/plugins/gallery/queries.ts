import { router } from "expo-router";
import { useMemo } from "react";
import { skipToken, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useShallow } from "zustand/shallow";
import { preloadMarkdownParser } from "@/components/markdown/parser-ready";
import { DaemonRpcError } from "@getpaseo/client";
import type { PluginUpdatePreview } from "@getpaseo/protocol/messages";
import type { PluginListingDetail, PluginListingIndex } from "@getpaseo/protocol/plugin-registry";
import { pluginUpdatesQueryKey } from "@/plugins/plugin-list";
import {
  hostQueryOptions,
  useHostQueries,
  useHostQuery,
  type HostQueriesInput,
  type HostQueryInput,
} from "@/data/host-query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeStore, type HostRuntimeStore } from "@/runtime/host-runtime";
import {
  directoryAvailability,
  directoryFailures,
  directoryReader,
  knownIndexes,
  mergeDirectories,
} from "./directory";
import type { ListingAnswer } from "./install-target";
import { directoryHosts, readyHosts, type PluginHost } from "./plugin-hosts";
import { buildPluginListingRoute } from "./routes";
import { toErrorMessage } from "@/utils/error-messages";

// The directory changes when a maintainer publishes, not while someone browses. These queries
// refetch on mount only once stale, so opening a plugin's page does not fetch them again.
const DIRECTORY_STALE_MS = 10 * 60_000;

function isAccessDeniedError(error: unknown): boolean {
  return error instanceof DaemonRpcError && error.code === "access_denied";
}

function retryUnlessAccessDenied(maxRetries: number) {
  return (failureCount: number, error: Error) =>
    !isAccessDeniedError(error) && failureCount < maxRetries;
}

function pluginDirectoryQueryInput(serverId: string): HostQueryInput<PluginListingIndex> {
  return {
    serverId,
    queryKey: ["plugin-directory", serverId],
    read: (client) => client.listPluginRegistry(),
    dataShape: "value",
    staleTimeMs: DIRECTORY_STALE_MS,
    refetchOnMount: true,
    retry: retryUnlessAccessDenied(3),
  };
}

function pluginListingQueryInput(serverId: string, listingId: string | undefined) {
  return {
    serverId,
    queryKey: ["plugin-listing", serverId, listingId],
    read: listingId === undefined ? skipToken : (client) => client.getRegistryPlugin(listingId),
    dataShape: "value",
    staleTimeMs: DIRECTORY_STALE_MS,
    refetchOnMount: true,
    retry: retryUnlessAccessDenied(3),
  } satisfies HostQueryInput<PluginListingDetail>;
}

/** These hosts' directories as one. Where two list the same plugin, the first host's stands for it. */
export function useMergedPluginDirectory(hosts: readonly PluginHost[]) {
  const queryClient = useQueryClient();
  const readers = directoryHosts(hosts);
  const runtime = useHostRuntimeStore();
  const queries = useHostQueries(
    readers.map(({ serverId }) => pluginDirectoryQueryInput(serverId)),
  );
  const directories = readers.flatMap(({ serverId, state, canManage }, position) => {
    const { data, error, isPending } = queries[position]!;
    // A host that is away only has what was read from it before.
    if (state !== "ready" && data === undefined) return [];
    return [
      {
        serverId,
        canManage,
        pending: isPending,
        index: data,
        error: error ? toErrorMessage(error) : undefined,
        accessDenied: error ? isAccessDeniedError(error) : false,
      },
    ];
  });
  const indexes = useShallow(knownIndexes)(directories);
  const index = useMemo(() => mergeDirectories(indexes), [indexes]);
  const availability = directoryAvailability(hosts, directories);
  const readerOf = (listingId: string, preferredHost?: string) =>
    directoryReader(directories, listingId, preferredHost);
  return {
    /** False when no host directory is currently available (loaded, pending, or retryably failed). */
    supported: availability.kind === "available",
    availability,
    /** The plugins whose reader is known so far. */
    index,
    pending: directories.some((directory) => directory.pending),
    failures: directoryFailures(directories),
    retry() {
      for (const query of queries) {
        if (query.isError && !isAccessDeniedError(query.error)) void query.refetch();
      }
    },
    /**
     * The host to read a listing from: the preferred one when its directory has the listing.
     * Undefined while that is not known.
     */
    readerOf,
    /** Opens a listing in the directory it is shown from, which its link names. */
    open(listingId: string) {
      router.push(buildPluginListingRoute(listingId, readerOf(listingId)?.serverId));
    },
    prefetch(listingId: string, preferredHost?: string) {
      const serverId = readerOf(listingId, preferredHost)?.serverId;
      // A prefetch ignores `enabled`, so a host that is away must not be asked here.
      const host = readyHosts(readers).find((ready) => ready.serverId === serverId);
      if (host) {
        prefetchListing(queryClient, runtime, pluginListingQueryInput(host.serverId, listingId));
      }
    },
  };
}

export type MergedPluginDirectory = ReturnType<typeof useMergedPluginDirectory>;

/** One listing with its overview. */
export function usePluginListing(serverId: string, listingId: string | undefined) {
  // COMPAT(pluginRegistry): added in v0.16.0, remove gate after 2027-05-15.
  const supported = useHostFeature(serverId, "pluginRegistry");
  return useHostQuery({ ...pluginListingQueryInput(serverId, listingId), enabled: supported });
}

/**
 * What each host's own directory has for a listing right now. A copy cached while browsing does not
 * count as an answer, because the host installs what its directory has at that moment.
 */
export function useFreshListings(
  lookups: readonly { serverId: string; listingId: string }[],
): ListingAnswer[] {
  const queries = useHostQueries(
    lookups.map(({ serverId, listingId }) => ({
      ...pluginListingQueryInput(serverId, listingId),
      staleTimeMs: 0,
      retry: retryUnlessAccessDenied(1),
    })),
  );
  return lookups.map((lookup, index) => {
    const query = queries[index]!;
    // A host that is away is not asked, so nothing is on its way from it.
    const pending = !query.isFetchedAfterMount && query.isFetching;
    const answered = pending || query.isFetchedAfterMount;
    return {
      ...lookup,
      pending,
      listing: answered && !query.isError ? query.data : undefined,
    };
  });
}

/** Prefetches a listing's overview and warms the Markdown parser before navigation commits. */
function prefetchListing(
  queryClient: QueryClient,
  runtime: HostRuntimeStore,
  listing: HostQueryInput<PluginListingDetail>,
) {
  preloadMarkdownParser();
  void queryClient.prefetchQuery(hostQueryOptions(listing, runtime));
}

/** One host's plugins checked for a newer reviewed version. */
export function pluginUpdatesQueryInput(
  serverId: string,
  enabled: boolean,
): HostQueriesInput<PluginUpdatePreview[]> {
  return {
    serverId,
    queryKey: pluginUpdatesQueryKey(serverId),
    read: (client) => client.previewPluginUpdates(),
    enabled,
    dataShape: "list",
    staleTimeMs: DIRECTORY_STALE_MS,
    refetchOnMount: true,
  };
}
