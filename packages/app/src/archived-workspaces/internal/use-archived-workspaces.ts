import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useMemo } from "react";
import { useShallow } from "zustand/shallow";
import { useFetchQueries } from "@/data/query";
import { useSessionStore } from "@/stores/session-store";
import { toArchiveErrorMessage } from "./errors";
import { mergeHostArchives, type ArchivedWorkspace, type HostArchive } from "./hosts";
import { archivedWorkspacesQueryKey, useArchiveHosts } from "./live-hosts";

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
): {
  archives: HostArchive[];
  pending: boolean;
  error: string | null;
  failed: boolean;
} {
  const results = useFetchQueries(
    hosts.map(({ serverId, client }) => ({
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
