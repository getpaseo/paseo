import type { InfiniteData } from "@tanstack/react-query";
import { queryClient } from "@/data/query-client";
import { receivedOverCurrentConnection } from "@/runtime/host-runtime";
import { archivedAgentsQueryKey } from "./archive-changes";
import {
  fetchArchivedAgentsPage,
  type ArchivedAgentsClient,
  type ArchivedAgentsPage,
} from "./fetch";
import type { WorkspaceRef } from "./use-archived-agents";

/**
 * A workspace's latest archived agents, with nothing searched, as pages of `pageSize`. Every list
 * shares them through the query cache, where the archive watcher (`./archive-changes`) drops or
 * refetches them when the host's archived agents change.
 */
export function latestArchivedAgentsQueryKey(workspace: WorkspaceRef, pageSize: number) {
  return [...archivedAgentsQueryKey(workspace.serverId, workspace.workspaceId), pageSize] as const;
}

/**
 * The first page of the workspace's latest archived agents, if the cached one still stands: not
 * invalidated, and received since the host last connected.
 */
export function readCurrentLatestArchivedAgents(
  workspace: WorkspaceRef,
  pageSize: number,
): ArchivedAgentsPage | undefined {
  const state = queryClient.getQueryState<InfiniteData<ArchivedAgentsPage>>(
    latestArchivedAgentsQueryKey(workspace, pageSize),
  );
  if (!state?.data || state.isInvalidated) return undefined;
  const current = receivedOverCurrentConnection(workspace.serverId, state.dataUpdatedAt);
  return current ? state.data.pages[0] : undefined;
}

/** Asks the host for the first page and caches it for the next list to open. */
export async function fetchLatestArchivedAgents(input: {
  client: ArchivedAgentsClient;
  workspace: WorkspaceRef;
  pageSize: number;
}): Promise<ArchivedAgentsPage> {
  const { client, workspace, pageSize } = input;
  const data = await queryClient.fetchInfiniteQuery({
    queryKey: latestArchivedAgentsQueryKey(workspace, pageSize),
    queryFn: ({ pageParam }) =>
      fetchArchivedAgentsPage({
        client,
        serverId: workspace.serverId,
        workspaceId: workspace.workspaceId,
        search: "",
        limit: pageSize,
        cursor: pageParam,
      }),
    initialPageParam: null as string | null,
    staleTime: 0,
  });
  return data.pages[0];
}
