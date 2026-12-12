import { useCallback, useEffect, useMemo } from "react";
import { useFetchInfiniteQuery } from "@/data/query";
import { useDebouncedSearchQuery } from "@/hooks/use-debounced-value";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";
import { archivedAgentsQueryKey, watchArchivedAgents } from "./archive-changes";
import { fetchArchivedAgentsPage, type ArchivedAgent } from "./fetch";

const SEARCH_DEBOUNCE_MS = 200;
const NO_AGENTS: ArchivedAgent[] = [];

export interface WorkspaceRef {
  serverId: string;
  workspaceId: string;
}

export interface ArchivedAgentList {
  /** Latest archive first. */
  agents: ArchivedAgent[];
  /** The host has not answered for this workspace and query yet, debounce included. */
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

/** Two keys from `useArchivedAgents` list the same workspace's archive, searched alike or not. */
function sameArchive(previousKey: readonly unknown[], key: readonly unknown[]): boolean {
  return (
    previousKey.length === key.length &&
    key.slice(0, -1).every((part, index) => part === previousKey[index])
  );
}

/**
 * A workspace's archived agents, read from its host each time a list opens. `query` is matched on
 * the host against everything the workspace has archived. While a new query loads, the last
 * query's rows of the same workspace stand in; another workspace's never do.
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
  const search = useDebouncedSearchQuery(typed, SEARCH_DEBOUNCE_MS);
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useCanListArchivedAgents(input.workspace?.serverId ?? null);
  const enabled = input.enabled && supported && connected && client !== null;
  // Listens while the list is closed too, so it never reopens on an archive that has changed.
  useEffect(() => (client ? watchArchivedAgents(serverId, client) : undefined), [client, serverId]);
  const archive = [...archivedAgentsQueryKey(serverId, workspaceId), input.pageSize];
  const query = useFetchInfiniteQuery({
    queryKey: [...archive, search],
    keepPreviousWhen: (previousKey) => sameArchive(previousKey, [...archive, search]),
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
  const pending = enabled && (query.isLoading || query.isPlaceholderData || search !== typed);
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
