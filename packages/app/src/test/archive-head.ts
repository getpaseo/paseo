import { ArchivedWorkspaceHead } from "@getpaseo/client";
import type { ArchivedWorkspacePayload, ArchiveHeadMeta } from "@getpaseo/protocol/messages";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

// For component tests whose hosts are fake clients: a host that keeps archive heads.

type HeadWorkspace = ArchivedWorkspacePayload & { background?: boolean };

/** A head as the host sent it, current. `send` delivers the host's next head. */
function sentHead<TItem>(items: readonly TItem[], meta: ArchiveHeadMeta) {
  const listeners = new Set<() => void>();
  const snapshotOf = (next: readonly TItem[]) => ({
    status: "ready" as const,
    data: { items: next, byId: new Map<string, TItem>(), meta },
    hasOlder: false,
    loadingOlder: false,
    error: null,
    pending: new Set<string>(),
  });
  let snapshot = snapshotOf(items);
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    retry: () => undefined,
    loadOlder: async () => undefined,
    read: async () => snapshot.data,
    send(next: readonly TItem[]) {
      snapshot = snapshotOf(next);
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

export interface KeptArchiveHead {
  /** The host sends a new head, as when another client archives or restores a workspace. */
  sends(workspaces: readonly HeadWorkspace[]): void;
}

function headItems(workspaces: readonly HeadWorkspace[]) {
  return workspaces.map((workspace) => Object.assign({ background: false }, workspace));
}

/**
 * The host keeps archive heads and has sent its latest archived workspaces. The head is cut, so a
 * search still asks the host for what is older. Call before mounting.
 */
export function keepArchiveHead(
  serverId: string,
  workspaces: readonly HeadWorkspace[],
): KeptArchiveHead {
  const client = getHostRuntimeStore().getClient(serverId);
  if (!client) throw new Error(`No client for ${serverId}`);
  const features = { workspaceArchiveList: true, archivedAgentsFilter: true, archiveHeads: true };
  const cut: ArchiveHeadMeta = { hasOlder: true, complete: false };
  let latest = headItems(workspaces);
  const workspaceHeads = new Set<ReturnType<typeof sentHead<(typeof latest)[number]>>>();
  Object.assign(client, {
    getLastServerInfoMessage: () => ({ serverId, features }),
    sync: (resource: unknown) => {
      if (resource !== ArchivedWorkspaceHead) return sentHead([], cut);
      const head = sentHead(latest, cut);
      workspaceHeads.add(head);
      return head;
    },
  });
  useSessionStore.getState().updateSessionServerInfo(serverId, {
    serverId,
    hostname: serverId,
    version: "0.21.3",
    features,
  });
  return {
    sends(next) {
      latest = headItems(next);
      for (const head of workspaceHeads) head.send(latest);
    },
  };
}
