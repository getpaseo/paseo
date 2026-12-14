import { useFetchQuery } from "@/data/query";
import { useHostFeature } from "@/runtime/host-features";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { fromPayload, type ArchivedWorkspace } from "./hosts";

export interface ArchivedWorkspaceLookup {
  /** Null when the host does not hold it archived, or has not answered yet. */
  workspace: ArchivedWorkspace | null;
  /** The host has not answered yet. */
  pending: boolean;
  /** The host could not say. The workspace may or may not be archived. */
  failed: boolean;
}

/** The workspace `ref` names, when its host has it archived, however old the archive. */
export function useArchivedWorkspace(
  ref: { serverId: string; workspaceId: string } | null,
): ArchivedWorkspaceLookup {
  const serverId = ref?.serverId ?? "";
  const workspaceId = ref?.workspaceId ?? "";
  const active = useSessionStore(
    (state) => state.sessions[serverId]?.workspaces.has(workspaceId) === true,
  );
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  // COMPAT(workspaceArchiveList): added in v0.21.0, remove gate after 2027-06-07.
  const listing = useHostFeature(serverId, "workspaceArchiveList");
  const enabled = ref !== null && !active && connected && listing && client !== null;
  const query = useFetchQuery({
    queryKey: ["archivedWorkspace", serverId, workspaceId],
    queryFn: async ({ signal }): Promise<ArchivedWorkspace | null> => {
      if (!client) throw new Error("The host is not connected.");
      const reply = await client.listArchivedWorkspaces({
        limit: 1,
        workspaceId,
        includeBackground: true,
        signal,
      });
      const payload = reply.workspaces.find((entry) => entry.workspaceId === workspaceId);
      return payload ? fromPayload(serverId, payload) : null;
    },
    dataShape: "value",
    staleTimeMs: 0,
    enabled,
  });
  return {
    workspace: enabled ? (query.data ?? null) : null,
    pending: enabled && query.isLoading,
    failed: enabled && query.data === undefined && query.errorUpdatedAt > 0,
  };
}
