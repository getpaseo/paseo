import { useCallback, useMemo } from "react";
import { useFetchInfiniteQuery } from "@/data/query";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import { fetchArchivedAgentsPage, type ArchivedAgent } from "./fetch";

const SEARCH_DEBOUNCE_MS = 200;
const NO_AGENTS: ArchivedAgent[] = [];

export interface WorkspaceRef {
  serverId: string;
  workspaceId: string;
}

export function archivedAgentsQueryKey(serverId: string, workspaceId: string) {
  return ["archivedAgents", serverId, workspaceId] as const;
}

export interface ArchivedAgentList {
  /** Latest archive first. */
  agents: ArchivedAgent[];
  /** Still loading the current query, debounce included. */
  pending: boolean;
  /** The host answered for this exact query, typos forgiven; retained rows otherwise filter synchronously. */
  matchedByHost: boolean;
  /** Why the host did not answer. */
  error: string | null;
  /** The host holds more than the pages loaded so far. */
  hasMore: boolean;
  loadMore(): void;
}

/**
 * Whether the workspace's host can list only its archived agents. A host without the filter would
 * answer with its active agents too, so the feature is absent there.
 */
export function useCanListArchivedAgents(serverId: string | null): boolean {
  // COMPAT(archivedAgentsFilter): added in v0.21.0, remove gate after 2027-06-08.
  return useHostFeature(serverId, "archivedAgentsFilter");
}

/**
 * Changes whenever one of the workspace's agents this client knows about is archived, unarchived,
 * created or removed, so an open list asks the host again instead of going stale.
 */
function useWorkspaceArchiveVersion(workspace: WorkspaceRef | null, enabled: boolean): string {
  return useSessionStore((state) => {
    if (!workspace || !enabled) return "";
    const agents = state.sessions[workspace.serverId]?.agents;
    if (!agents) return "";
    const parts: string[] = [];
    for (const agent of agents.values()) {
      if (agent.workspaceId !== workspace.workspaceId) continue;
      parts.push(agent.archivedAt ? `${agent.id}:archived` : agent.id);
    }
    return parts.sort().join(",");
  });
}

/**
 * A workspace's archived agents, read from its host each time a list opens. `query` is matched on
 * the host against everything the workspace has archived.
 */
export function useArchivedAgents(input: {
  workspace: WorkspaceRef | null;
  query: string;
  pageSize: number;
  enabled: boolean;
}): ArchivedAgentList {
  const serverId = input.workspace?.serverId ?? "";
  const workspaceId = input.workspace?.workspaceId ?? "";
  const typed = input.query.trim();
  const search = useDebouncedValue(typed, SEARCH_DEBOUNCE_MS);
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useCanListArchivedAgents(input.workspace?.serverId ?? null);
  const enabled = input.enabled && supported && connected && client !== null;
  const version = useWorkspaceArchiveVersion(input.workspace, enabled);
  const query = useFetchInfiniteQuery({
    queryKey: [...archivedAgentsQueryKey(serverId, workspaceId), search, input.pageSize, version],
    queryFn: ({ pageParam }) => {
      if (!client) throw new Error("The host is not connected.");
      return fetchArchivedAgentsPage({
        client,
        serverId,
        workspaceId,
        search,
        limit: input.pageSize,
        cursor: pageParam,
      });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled,
    staleTimeMs: 0,
  });
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = query;
  const agents = useMemo(
    () => (enabled && query.data ? query.data.pages.flatMap((page) => page.agents) : NO_AGENTS),
    [enabled, query.data],
  );
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  const pending =
    enabled && (query.isLoading || (query.isPlaceholderData && search !== "") || search !== typed);
  const matchedByHost = enabled && search === typed && !query.isLoading && !query.isPlaceholderData;
  return {
    agents,
    pending,
    matchedByHost,
    error: enabled && query.error ? toErrorMessage(query.error) : null,
    hasMore: enabled && hasNextPage,
    loadMore,
  };
}
