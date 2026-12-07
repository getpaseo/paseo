import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { useFetchQueries } from "@/data/query";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { useSessionStore } from "@/stores/session-store";
import { mergeHostArchives, type ArchivedWorkspace, type HostArchive } from "./hosts";
import { archivedWorkspacesQueryKey, useArchiveHosts, type ArchiveHostClient } from "./live-hosts";

const SEARCH_DEBOUNCE_MS = 200;
const NO_HOSTS: ArchiveHostClient[] = [];

interface HostArchiveRequest {
  limit: number;
  query?: string;
  workspaceId?: string;
  includeBackground?: boolean;
}

function useStableItems<T>(items: T[]): T[] {
  return useShallow((next: T[]) => next)(items);
}

function useHostArchives(
  hosts: ArchiveHostClient[],
  request: HostArchiveRequest,
): { archives: HostArchive[]; pending: boolean } {
  const results = useFetchQueries(
    hosts.map(({ serverId, client }) => ({
      queryKey: [...archivedWorkspacesQueryKey(serverId), request],
      queryFn: async (): Promise<HostArchive> => ({
        serverId,
        ...(await client.listArchivedWorkspaces(request)),
      }),
      dataShape: "list" as const,
      staleTimeMs: 0,
    })),
  );
  const data = useStableItems(results.map((result) => result.data));
  const archives = useMemo(
    () => data.filter((archive): archive is HostArchive => archive !== undefined),
    [data],
  );
  return {
    archives,
    pending: results.some((result) => result.isLoading || result.isPlaceholderData),
  };
}

/**
 * Drops workspaces this client already lists as active, so a restored one leaves at once
 * instead of when its host's archive is next read.
 */
function useStillArchived(workspaces: ArchivedWorkspace[]): ArchivedWorkspace[] {
  return useSessionStore(
    useShallow((state) =>
      workspaces.filter(
        (workspace) => !state.sessions[workspace.serverId]?.workspaces.has(workspace.workspaceId),
      ),
    ),
  );
}

export interface ArchivedWorkspaceList {
  /** Latest archive first. */
  workspaces: ArchivedWorkspace[];
  /** The hosts hold more than `limit`. */
  hasMore: boolean;
  /** Still loading the current query, debounce included. */
  pending: boolean;
}

/**
 * The latest archived workspaces across every connected host that can list them, or those
 * matching `query`. A query is matched on the host, against everything it has archived.
 */
export function useArchivedWorkspaces(input: {
  limit: number;
  query?: string;
  includeBackground: boolean;
  enabled: boolean;
}): ArchivedWorkspaceList {
  const typed = input.query?.trim() ?? "";
  const query = useDebouncedValue(typed, SEARCH_DEBOUNCE_MS);
  const connected = useArchiveHosts();
  // Someone searching for a workspace wants it whether or not it ran in the background.
  const { archives, pending } = useHostArchives(input.enabled ? connected : NO_HOSTS, {
    limit: input.limit,
    ...(query ? { query } : {}),
    includeBackground: input.includeBackground || query.length > 0,
  });
  const merged = useMemo(
    () => mergeHostArchives({ hosts: archives, limit: input.limit }),
    [archives, input.limit],
  );
  const workspaces = useStillArchived(merged.workspaces);
  return {
    workspaces,
    hasMore: merged.hasMore,
    pending: input.enabled && (pending || query !== typed),
  };
}

/** The workspace `ref` names, when its host has it archived. */
export function useArchivedWorkspace(
  ref: { serverId: string; workspaceId: string } | null,
): ArchivedWorkspace | null {
  const serverId = ref?.serverId ?? null;
  const workspaceId = ref?.workspaceId ?? null;
  const active = useSessionStore((state) =>
    serverId && workspaceId
      ? state.sessions[serverId]?.workspaces.has(workspaceId) === true
      : false,
  );
  const connected = useArchiveHosts();
  const hosts = useMemo(
    () =>
      workspaceId && !active ? connected.filter((host) => host.serverId === serverId) : NO_HOSTS,
    [active, connected, serverId, workspaceId],
  );
  const { archives } = useHostArchives(hosts, {
    limit: 1,
    includeBackground: true,
    ...(workspaceId ? { workspaceId } : {}),
  });
  return useMemo(
    () =>
      mergeHostArchives({ hosts: archives, limit: 1 }).workspaces.find(
        (workspace) => workspace.workspaceId === workspaceId,
      ) ?? null,
    [archives, workspaceId],
  );
}
