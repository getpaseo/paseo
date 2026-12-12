import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { useFetchQueries } from "@/data/query";
import { useDebouncedSearchQuery } from "@/hooks/use-debounced-value";
import { useSessionStore } from "@/stores/session-store";
import { toArchiveErrorMessage } from "./errors";
import { mergeHostArchives, type ArchivedWorkspace, type HostArchive } from "./hosts";
import { archivedWorkspacesQueryKey, useArchiveHosts } from "./live-hosts";

const SEARCH_DEBOUNCE_MS = 200;

export interface ArchiveSearchHost {
  serverId: string;
  client: Pick<DaemonClient, "listArchivedWorkspaces">;
}

const NO_HOSTS: ArchiveSearchHost[] = [];

export interface HostArchiveRequest {
  limit: number;
  query?: string;
  workspaceId?: string;
  includeBackground?: boolean;
}

function useStableItems<T>(items: T[]): T[] {
  return useShallow((next: T[]) => next)(items);
}

export function useHostArchives(
  hosts: readonly ArchiveSearchHost[],
  request: HostArchiveRequest,
  options: { retainPerHost?: boolean } = {},
): {
  archives: HostArchive[];
  pending: boolean;
  isPlaceholderData: boolean;
  error: string | null;
  failed: boolean;
} {
  const results = useFetchQueries(
    hosts.map(({ serverId, client }) => ({
      ...(options.retainPerHost ? { retainKey: serverId } : {}),
      queryKey: [...archivedWorkspacesQueryKey(serverId), request],
      queryFn: async ({ signal }): Promise<HostArchive> => {
        const response = await client.listArchivedWorkspaces({ ...request, signal });
        return { serverId, ...response };
      },
      dataShape: "list" as const,
      staleTimeMs: 0,
    })),
  );
  const data = useStableItems(results.map((result) => result.data));
  const archives = useMemo(
    () => data.filter((archive): archive is HostArchive => archive !== undefined),
    [data],
  );
  const failure = results.find((result) => result.error)?.error;
  return {
    archives,
    pending: results.some((result) => result.isLoading || result.isPlaceholderData),
    isPlaceholderData: results.some((result) => result.isPlaceholderData),
    error: failure ? toArchiveErrorMessage(failure) : null,
    // `error` clears while a host is asked again; this holds until it answers.
    failed: results.some((result) => result.data === undefined && result.errorUpdatedAt > 0),
  };
}

/**
 * Drops workspaces this client already lists as active, so an unarchived one leaves at once
 * instead of when its host's archive is next read.
 */
export function useStillArchived(workspaces: ArchivedWorkspace[]): ArchivedWorkspace[] {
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
  /** The hosts answered for `query` (or `query` is empty and the unqueried list settled). */
  matchedByHost: boolean;
  /** Why a host did not answer. Its workspaces are missing from the list. */
  error: string | null;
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
  hosts?: readonly ArchiveSearchHost[];
}): ArchivedWorkspaceList {
  const typed = input.query?.trim() ?? "";
  const query = useDebouncedSearchQuery(typed, SEARCH_DEBOUNCE_MS);
  const runtimeConnected = useArchiveHosts();
  const connected = input.hosts ?? runtimeConnected;
  // Someone searching for a workspace wants it whether or not it ran in the background.
  const { archives, pending, isPlaceholderData, error } = useHostArchives(
    input.enabled ? connected : NO_HOSTS,
    {
      limit: input.limit,
      ...(query ? { query } : {}),
      includeBackground: input.includeBackground || query.length > 0,
    },
    { retainPerHost: input.query !== undefined },
  );
  const merged = useMemo(
    () => mergeHostArchives({ hosts: archives, limit: input.limit }),
    [archives, input.limit],
  );
  const workspaces = useStillArchived(merged.workspaces);
  const listPending = input.enabled && connected.length > 0 && (pending || query !== typed);
  const matchedByHost =
    input.enabled &&
    (connected.length === 0 || (query === typed && !pending && !isPlaceholderData));
  return {
    workspaces,
    hasMore: merged.hasMore,
    pending: listPending,
    matchedByHost,
    error,
  };
}

export interface ArchivedWorkspaceLookup {
  /** Null when the host does not hold it archived, or has not answered yet. */
  workspace: ArchivedWorkspace | null;
  /** The host has not answered yet. */
  pending: boolean;
  /** The host could not say. The workspace may or may not be archived. */
  failed: boolean;
}

/** The workspace `ref` names, when its host has it archived. */
export function useArchivedWorkspace(
  ref: { serverId: string; workspaceId: string } | null,
): ArchivedWorkspaceLookup {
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
  const { archives, pending, failed } = useHostArchives(hosts, {
    limit: 1,
    includeBackground: true,
    ...(workspaceId ? { workspaceId } : {}),
  });
  const workspace = useMemo(
    () =>
      mergeHostArchives({ hosts: archives, limit: 1 }).workspaces.find(
        (candidate) => candidate.workspaceId === workspaceId,
      ) ?? null,
    [archives, workspaceId],
  );
  return { workspace, pending, failed };
}
