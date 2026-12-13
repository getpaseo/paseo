import { ArchivedWorkspaceHead } from "@getpaseo/client";
import type { ArchivedWorkspacePayload, ArchiveHeadMeta } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

// For component tests whose hosts are fake clients: a host that keeps archive heads.

/** A head as the host sent it, current. */
function sentHead<TItem>(items: readonly TItem[], meta: ArchiveHeadMeta) {
  const snapshot = {
    status: "ready" as const,
    data: { items, byId: new Map<string, TItem>(), meta },
    hasOlder: false,
    loadingOlder: false,
    error: null,
    pending: new Set<string>(),
  };
  return {
    getSnapshot: () => snapshot,
    subscribe: () => () => undefined,
    retry: () => undefined,
    loadOlder: async () => undefined,
    read: async () => snapshot.data,
  };
}

/**
 * The host keeps archive heads and has sent its latest archived workspaces. The head is cut, so a
 * search still asks the host for what is older. Call before mounting.
 */
export function keepArchiveHead(serverId: string, workspaces: readonly ArchivedWorkspacePayload[]) {
  const client = getHostRuntimeStore().getClient(serverId);
  if (!client) throw new Error(`No client for ${serverId}`);
  const features = { workspaceArchiveList: true, archivedAgentsFilter: true, archiveHeads: true };
  const cut: ArchiveHeadMeta = { hasOlder: true, complete: false };
  Object.assign(client, {
    getLastServerInfoMessage: () => ({ serverId, features }),
    sync: (resource: unknown) =>
      sentHead(
        resource === ArchivedWorkspaceHead
          ? workspaces.map((workspace) => Object.assign({ background: false }, workspace))
          : [],
        cut,
      ),
  });
  useSessionStore.getState().updateSessionServerInfo(serverId, {
    serverId,
    hostname: serverId,
    version: "0.21.3",
    features,
  });
}
