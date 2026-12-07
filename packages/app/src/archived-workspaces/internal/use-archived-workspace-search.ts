import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { useAgentHistory } from "@/hooks/use-agent-history";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useHosts } from "@/runtime/host-runtime";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { groupArchivedWorkspaces, type ActiveWorkspaceIdsByServer } from "./history";
import { latestArchiveFirst, type ArchivedWorkspace } from "./hosts";
import { useArchiveListingServerIds } from "./live-hosts";
import { useArchivedWorkspaces } from "./use-archived-workspaces";

const SEARCH_DEBOUNCE_MS = 200;
/** The most a host sends in one reply. */
export const ARCHIVED_WORKSPACES_LIST_LIMIT = 200;
const NO_WORKSPACES: Record<string, ReadonlyMap<string, WorkspaceDescriptor>> = {};
const NO_ARCHIVED_WORKSPACES: ArchivedWorkspace[] = [];

export interface ArchivedWorkspaceSearch {
  /** Latest archive first. Empty without a query. */
  workspaces: ArchivedWorkspace[];
  /**
   * The host matched these for the current query. Its search forgives typos, so its matches
   * can include rows the caller cannot match itself. False while the previous query's
   * results stand in for the next one; those rows must still match the query on their own.
   */
  matchedByHost: boolean;
  /** Still searching for the current query, debounce included. */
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
  options: { enabled: boolean },
): ArchivedWorkspaceSearch {
  const trimmed = query.trim();
  const search = useDebouncedValue(trimmed, SEARCH_DEBOUNCE_MS);
  const hosts = useHosts();
  const listing = useArchiveListingServerIds();
  const serverIds = useMemo(
    () => hosts.map((host) => host.serverId).filter((id) => !listing.includes(id)),
    [hosts, listing],
  );
  const enabled = options.enabled && trimmed.length > 0 && serverIds.length > 0;
  const activeIds = useActiveWorkspaceIds(enabled);
  const history = useAgentHistory({
    serverIds,
    search,
    enabled: enabled && search.length > 0,
    searchableHostsOnly: true,
    keepPreviousResults: true,
  });
  const workspaces = useMemo(
    () =>
      enabled
        ? groupArchivedWorkspaces({ agents: history.agents, activeIds })
        : NO_ARCHIVED_WORKSPACES,
    [activeIds, enabled, history.agents],
  );
  const matchedByHost = search === trimmed && !history.isLoading && !history.isPreviousResults;
  return { workspaces, matchedByHost, pending: enabled && !matchedByHost, error: null };
}

/**
 * Archived workspaces whose name, project, branch, or agent titles match `query`, searched on
 * every host.
 */
export function useArchivedWorkspaceSearch(
  query: string,
  options: { enabled: boolean },
): ArchivedWorkspaceSearch {
  const enabled = options.enabled && query.trim().length > 0;
  const listed = useArchivedWorkspaces({
    limit: ARCHIVED_WORKSPACES_LIST_LIMIT,
    query,
    includeBackground: false,
    enabled,
  });
  const inferred = useArchivedWorkspacesFromHistory(query, options);
  const workspaces = useMemo(
    () =>
      enabled
        ? [...listed.workspaces, ...inferred.workspaces].sort(latestArchiveFirst)
        : NO_ARCHIVED_WORKSPACES,
    [enabled, inferred.workspaces, listed.workspaces],
  );
  const pending = enabled && (listed.pending || inferred.pending);
  return { workspaces, matchedByHost: !pending, pending, error: listed.error };
}
