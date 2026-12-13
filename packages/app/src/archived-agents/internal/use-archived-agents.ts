import { useEffect } from "react";
import { useFetchInfiniteQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { toErrorMessage } from "@/utils/error-messages";
import { watchArchivedAgents } from "./archive-changes";
import { fetchArchivedAgentsPage, type ArchivedAgent } from "./fetch";
import { latestArchivedAgentsQueryKey } from "./latest";

const NO_AGENTS: ArchivedAgent[] = [];

export interface WorkspaceRef {
  serverId: string;
  workspaceId: string;
}

export interface ArchivedAgentList {
  /** Latest archive first. */
  agents: ArchivedAgent[];
  /** The host has not answered for this workspace yet. */
  pending: boolean;
  /** Why the host did not answer. */
  error: string | null;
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
 * Keeps the cached archived agents of the workspace's host current while mounted, whether or not
 * a list is open, so a list never reopens on an archive that has changed.
 */
export function useArchivedAgentChanges(workspace: WorkspaceRef | null): void {
  const serverId = workspace?.serverId ?? null;
  const client = useHostRuntimeClient(serverId ?? "");
  useEffect(
    () => (serverId && client ? watchArchivedAgents(serverId, client) : undefined),
    [client, serverId],
  );
}

/** A workspace's latest archived agents, read from its host each time a list opens. */
export function useArchivedAgents(input: {
  workspace: WorkspaceRef | null;
  pageSize: number;
  enabled: boolean;
}): ArchivedAgentList {
  const serverId = input.workspace?.serverId ?? "";
  const workspaceId = input.workspace?.workspaceId ?? "";
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const supported = useCanListArchivedAgents(input.workspace?.serverId ?? null);
  const enabled = input.enabled && supported && connected && client !== null;
  useArchivedAgentChanges(input.workspace);
  // Pages, as the archive watcher reads every cached list of this host.
  const query = useFetchInfiniteQuery({
    queryKey: latestArchivedAgentsQueryKey({ serverId, workspaceId }, input.pageSize),
    queryFn: ({ pageParam }) => {
      if (!client) throw new Error("The host is not connected.");
      return fetchArchivedAgentsPage({
        client,
        serverId,
        workspaceId,
        search: "",
        limit: input.pageSize,
        cursor: pageParam,
      });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled,
    staleTimeMs: 0,
  });
  return {
    agents: enabled && query.data ? (query.data.pages[0]?.agents ?? NO_AGENTS) : NO_AGENTS,
    pending: enabled && query.isLoading,
    error: enabled && query.error ? toErrorMessage(query.error) : null,
  };
}
