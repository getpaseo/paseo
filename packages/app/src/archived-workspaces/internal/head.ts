import { useMemo } from "react";
import { queryClient } from "@/data/query-client";
import { receivedOverCurrentConnection } from "@/runtime/host-runtime";
import { mergeHostArchives, type ArchivedWorkspace, type HostArchive } from "./hosts";
import { archivedWorkspacesQueryKey, useArchiveHosts, type ArchiveHostClient } from "./live-hosts";
import {
  useHostArchives,
  useStillArchived,
  type HostArchiveRequest,
} from "./use-archived-workspaces";

// Phase 1: the head is each host's cached reply to an unqueried list. A synced head replaces it.

/** The most a host sends in one reply. */
export const ARCHIVED_WORKSPACES_LIST_LIMIT = 200;

const NO_HOSTS: ArchiveHostClient[] = [];

function recentRequest(includeBackground: boolean): HostArchiveRequest {
  return { limit: ARCHIVED_WORKSPACES_LIST_LIMIT, includeBackground };
}

function recentQueryKey(serverId: string, includeBackground: boolean) {
  return [...archivedWorkspacesQueryKey(serverId), recentRequest(includeBackground)];
}

/** The host's latest archives, background ones included, if a reply is in memory. */
export function readRecentArchive(serverId: string): HostArchive | undefined {
  return queryClient.getQueryData<HostArchive>(recentQueryKey(serverId, true));
}

/**
 * The host's latest archives if its last reply still stands. An archive change on the host
 * invalidates the reply (see `./live-hosts`), so a reply that was not invalidated since the host
 * last connected is current. One from an earlier connection may miss changes made while away.
 */
export function readCurrentRecentArchive(
  serverId: string,
  includeBackground: boolean,
): HostArchive | undefined {
  const state = queryClient.getQueryState<HostArchive>(recentQueryKey(serverId, includeBackground));
  if (!state?.data || state.isInvalidated) return undefined;
  return receivedOverCurrentConnection(serverId, state.dataUpdatedAt) ? state.data : undefined;
}

/** Asks the host for its latest archives. Shares the request and the cache with the head. */
export function fetchRecentArchive(
  host: ArchiveHostClient,
  includeBackground: boolean,
): Promise<HostArchive> {
  return queryClient.fetchQuery({
    queryKey: recentQueryKey(host.serverId, includeBackground),
    queryFn: async ({ signal }): Promise<HostArchive> => {
      const response = await host.client.listArchivedWorkspaces({
        ...recentRequest(includeBackground),
        signal,
      });
      return { serverId: host.serverId, ...response };
    },
    staleTime: 0,
  });
}

export interface ArchivedWorkspaceHead {
  /** Latest archive first, across connected hosts, without workspaces now active. */
  workspaces: readonly ArchivedWorkspace[];
  /** A host holds archives beyond what is listed. */
  hasOlder: boolean;
  /** `loading` only before any host has answered once. */
  status: "loading" | "ready";
}

/**
 * The latest archived workspaces, background ones included, kept in memory while mounted so a
 * search can match them on the keystroke.
 */
export function useArchivedWorkspaceHead(options: { enabled: boolean }): ArchivedWorkspaceHead {
  const connected = useArchiveHosts();
  const { archives, pending } = useHostArchives(
    options.enabled ? connected : NO_HOSTS,
    recentRequest(true),
  );
  const merged = useMemo(
    () => mergeHostArchives({ hosts: archives, limit: ARCHIVED_WORKSPACES_LIST_LIMIT }),
    [archives],
  );
  const workspaces = useStillArchived(merged.workspaces);
  return {
    workspaces,
    hasOlder: merged.hasMore,
    status: pending && archives.length === 0 ? "loading" : "ready",
  };
}
