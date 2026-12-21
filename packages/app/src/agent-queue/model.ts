import { AgentQueueCollection, type PaseoAgentQueueItem, type SyncStatus } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { ActiveTurnBehavior } from "@getpaseo/protocol/messages";
import {
  createHostSyncStore,
  type HostSyncConnection,
  hostRuntimeSyncHost,
  type SyncClient,
} from "@/sync";
import { optimisticPromoteAgentQueueItem, optimisticRemoveAgentQueueItem } from "./overlays";

type AgentQueueClient = SyncClient &
  Pick<DaemonClient, "withdrawAgentQueueItem" | "promoteAgentQueueItem">;

export interface AgentQueueSnapshot {
  status: SyncStatus;
  /** The host waits for Send now or the next prompt before it sends these. */
  held: boolean;
  /** Admission order. The first row is sent next. */
  items: readonly PaseoAgentQueueItem[];
  /** Rows with a command or optimistic enqueue in flight. */
  busy: ReadonlySet<string>;
}

/**
 * One agent's queue as the host holds it, with optimistic overlays for in-flight queue commands.
 */
export function createAgentQueueModel({
  serverId,
  agentId,
  initialActive,
  host = hostRuntimeSyncHost(serverId),
}: {
  serverId: string;
  agentId: string;
  initialActive?: boolean;
  host?: HostSyncConnection<AgentQueueClient>;
}) {
  const store = createHostSyncStore({
    host,
    resource: AgentQueueCollection,
    args: { agentId },
    // COMPAT(agentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
    feature: "agentMessageQueue",
    active: initialActive,
  });
  let busy: ReadonlySet<string> = new Set();
  let view: { source: unknown; busy: ReadonlySet<string>; snapshot: AgentQueueSnapshot } | null =
    null;
  const listeners = new Set<() => void>();

  const getSnapshot = (): AgentQueueSnapshot => {
    const source = store.getSnapshot();
    if (view?.source !== source || view.busy !== busy) {
      view = {
        source,
        busy,
        snapshot: {
          status: source.status,
          held: source.data?.meta.held ?? false,
          items: source.data?.items ?? [],
          busy: mergeSets(busy, source.pending),
        },
      };
    }
    return view.snapshot;
  };
  const changed = () => {
    view = null;
    for (const listener of listeners) listener();
  };

  const connected = (): AgentQueueClient => {
    const client = host.getClient();
    if (!client?.getLastServerInfoMessage()) throw new Error("Host disconnected");
    return client;
  };

  /** Runs one command per row at a time. Returns null when the row cannot take one. */
  const command = async <T>(
    messageId: string,
    run: (client: AgentQueueClient) => Promise<T>,
  ): Promise<T | null> => {
    const snapshot = getSnapshot();
    const row = snapshot.items.find((entry) => entry.id === messageId);
    if (!row || row.state === "dispatching" || snapshot.busy.has(messageId)) return null;
    const client = connected();
    busy = new Set(busy).add(messageId);
    changed();
    try {
      return await run(client);
    } finally {
      const next = new Set(busy);
      next.delete(messageId);
      busy = next;
      changed();
    }
  };

  return {
    getSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      const unsubscribe = store.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsubscribe();
      };
    },
    setActive: store.setActive,
    retry: store.retry,
    withdraw: (messageId: string, options?: { optimistic?: boolean }) =>
      command(messageId, async (client) => {
        if (options?.optimistic) {
          const overlay = optimisticRemoveAgentQueueItem(client, agentId, messageId);
          try {
            const result = await client.withdrawAgentQueueItem(agentId, messageId);
            if (result.withdrawn) overlay.commit();
            else overlay.rollback();
            return result;
          } catch (error) {
            overlay.rollback();
            throw error;
          }
        }
        const result = await client.withdrawAgentQueueItem(agentId, messageId);
        // The host confirmed the removal. Hide the row now so it is not pressable again
        // between this answer and the next update.
        if (result.withdrawn) optimisticRemoveAgentQueueItem(client, agentId, messageId).commit();
        return result;
      }),
    promote: (messageId: string, activeTurnBehavior: ActiveTurnBehavior) =>
      command(messageId, async (client) => {
        const overlay = optimisticPromoteAgentQueueItem(client, agentId, messageId);
        try {
          const result = await client.promoteAgentQueueItem(agentId, messageId, activeTurnBehavior);
          // COMPAT(agentQueuePromoteDispatchedIds): added in v0.20.2, remove after 2027-06-01.
          // Older hosts answer `promote` without `dispatchedIds` before flushing the queue, so keep
          // the dispatching overlay until the follow-up queue update arrives.
          // COMPAT(agentQueuePromotePending): added in v0.22.1, remove after 2027-06-01.
          // A pending answer means the host accepted the promotion but has not dispatched
          // it yet, so the overlay likewise stays until the queue update reports it.
          if (result.promoted && (result.pending || result.dispatchedIds === undefined)) {
            overlay.commit();
          } else {
            overlay.rollback();
          }
          return result;
        } catch (error) {
          overlay.rollback();
          throw error;
        }
      }),
  };
}

function mergeSets(left: ReadonlySet<string>, right: ReadonlySet<string>): ReadonlySet<string> {
  if (left.size === 0) return right;
  if (right.size === 0) return left;
  const merged = new Set(left);
  for (const value of right) merged.add(value);
  return merged;
}

export type AgentQueueModel = ReturnType<typeof createAgentQueueModel>;
