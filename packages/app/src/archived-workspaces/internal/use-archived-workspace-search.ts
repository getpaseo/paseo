import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { type AgentHistoryResult, useAgentHistory } from "@/hooks/use-agent-history";
import { useDebouncedSearchQuery } from "@/hooks/use-debounced-value";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { groupArchivedWorkspaces, type ActiveWorkspaceIdsByServer } from "./history";
import { latestArchiveFirst, mergeHostArchives, type ArchivedWorkspace } from "./hosts";
import { useArchiveHosts, useArchiveListingServerIds } from "./live-hosts";
import {
  type ArchiveSearchHost,
  useArchivedWorkspaces,
  useHostArchives,
  useStillArchived,
} from "./use-archived-workspaces";

const SEARCH_DEBOUNCE_MS = 200;
/** The most a host sends in one reply. */
export const ARCHIVED_WORKSPACES_LIST_LIMIT = 200;
const NO_WORKSPACES: Record<string, ReadonlyMap<string, WorkspaceDescriptor>> = {};
const NO_ARCHIVED_WORKSPACES: ArchivedWorkspace[] = [];
const NO_HOSTS: ArchiveSearchHost[] = [];

export interface ArchivedWorkspaceSearchSources {
  connectedHosts: readonly ArchiveSearchHost[];
  historyServerIds?: string[];
  history?: Pick<AgentHistoryResult, "agents" | "isLoading" | "isPreviousResults">;
}

export interface ArchivedWorkspaceSearch {
  /** Warm recent slice from connected hosts, ready synchronously once cached. */
  warmWorkspaces: ArchivedWorkspace[];
  /** Latest archive first. Empty without a debounced query. */
  workspaces: ArchivedWorkspace[];
  /**
   * The host matched `workspaces` for the current query. Its search forgives typos, so its
   * matches can include rows the caller cannot match itself. False while the previous query's
   * results stand in for the next one; those rows must still match the query on their own.
   */
  matchedByHost: boolean;
  /** Still searching on a host for the current query, debounce included. */
  pending: boolean;
  /** Why a host did not answer. Its workspaces are missing from the results. */
  error: string | null;
}

function useActiveWorkspaceIds(enabled: boolean): ActiveWorkspaceIdsByServer {
  // Each host's workspace map is replaced only when its workspaces change, so this does not
  // re-render on agent activity.
  const workspacesByServer = useSessionStore(
    useShallow((state) =>
      enabled
        ? Object.fromEntries(
            Object.entries(state.sessions).map(([serverId, session]) => [
              serverId,
              session.workspaces,
            ]),
          )
        : NO_WORKSPACES,
    ),
  );
  return useMemo(
    () =>
      new Map(
        Object.entries(workspacesByServer).map(([serverId, workspaces]) => [
          serverId,
          new Set(workspaces.keys()),
        ]),
      ),
    [workspacesByServer],
  );
}

// COMPAT(workspaceArchiveList): added in v0.21.0, remove after 2027-06-07.
function useArchivedWorkspacesFromHistory(
  query: string,
  options: { enabled: boolean; sources?: ArchivedWorkspaceSearchSources },
): Omit<ArchivedWorkspaceSearch, "warmWorkspaces"> & { hasHosts: boolean } {
  const trimmed = query.trim();
  const search = useDebouncedSearchQuery(trimmed, SEARCH_DEBOUNCE_MS);
  const hosts = useHosts();
  const listing = useArchiveListingServerIds();
  const runtimeServerIds = useMemo(
    () => hosts.map((host) => host.serverId).filter((id) => !listing.includes(id)),
    [hosts, listing],
  );
  const serverIds = options.sources?.historyServerIds ?? runtimeServerIds;
  const hasHosts = serverIds.length > 0;
  const enabled = options.enabled && trimmed.length > 0 && hasHosts;
  const activeIds = useActiveWorkspaceIds(enabled);
  const runtimeHistory = useAgentHistory({
    serverIds,
    search,
    enabled: !options.sources?.history && enabled && search.length > 0,
    searchableHostsOnly: true,
    keepPreviousResults: true,
  });
  const history = options.sources?.history ?? runtimeHistory;
  const workspaces = useMemo(
    () =>
      enabled
        ? groupArchivedWorkspaces({ agents: history.agents, activeIds })
        : NO_ARCHIVED_WORKSPACES,
    [activeIds, enabled, history.agents],
  );
  const matchedByHost = search === trimmed && !history.isLoading && !history.isPreviousResults;
  return {
    workspaces,
    matchedByHost,
    pending: enabled && !matchedByHost,
    error: null,
    hasHosts,
  };
}

/**
 * Archived workspaces whose name, project, branch, or agent titles match `query`, searched on
 * every host. Warms a recent-200 slice per connected host for instant near-band hits, then
 * searches the full archive on the host after debounce without flashing empty across queries.
 */
export function useArchivedWorkspaceSearch(
  query: string,
  options: { enabled: boolean; sources?: ArchivedWorkspaceSearchSources },
): ArchivedWorkspaceSearch {
  const typed = query.trim();
  const debouncedQuery = useDebouncedSearchQuery(typed, SEARCH_DEBOUNCE_MS);
  const runtimeConnected = useArchiveHosts();
  const connected = options.sources?.connectedHosts ?? runtimeConnected;
  const warm = useArchivedWorkspaces({
    limit: ARCHIVED_WORKSPACES_LIST_LIMIT,
    includeBackground: true,
    enabled: options.enabled,
    hosts: connected,
  });

  // Never fire a remote search RPC until the query has settled past debounce and is non-empty.
  const searchEnabled = options.enabled && typed.length > 0 && debouncedQuery.length > 0;
  const remote = useHostArchives(
    searchEnabled ? connected : NO_HOSTS,
    {
      limit: ARCHIVED_WORKSPACES_LIST_LIMIT,
      ...(debouncedQuery ? { query: debouncedQuery } : {}),
      includeBackground: true,
    },
    { retainPerHost: true },
  );
  const mergedRemote = useMemo(
    () =>
      searchEnabled
        ? mergeHostArchives({ hosts: remote.archives, limit: ARCHIVED_WORKSPACES_LIST_LIMIT })
        : { workspaces: NO_ARCHIVED_WORKSPACES, hasMore: false },
    [remote.archives, searchEnabled],
  );
  const listedWorkspaces = useStillArchived(mergedRemote.workspaces);

  const inferred = useArchivedWorkspacesFromHistory(query, options);
  const hasSearchableHosts = connected.length > 0 || inferred.hasHosts;
  const workspaces = useMemo(() => {
    if (!options.enabled || typed.length === 0) return NO_ARCHIVED_WORKSPACES;
    return [...listedWorkspaces, ...inferred.workspaces].sort(latestArchiveFirst);
  }, [inferred.workspaces, listedWorkspaces, options.enabled, typed.length]);

  const listingPending = connected.length > 0 && (typed !== debouncedQuery || remote.pending);
  const pending =
    options.enabled &&
    typed.length > 0 &&
    hasSearchableHosts &&
    (listingPending || inferred.pending);
  const matchedByHost =
    searchEnabled && typed === debouncedQuery && !remote.pending && !inferred.pending;

  return {
    warmWorkspaces: options.enabled ? warm.workspaces : NO_ARCHIVED_WORKSPACES,
    workspaces,
    matchedByHost,
    pending,
    error: remote.error,
  };
}
