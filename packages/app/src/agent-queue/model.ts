import type { PaseoAgentQueueItem } from "@getpaseo/client";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { AgentQueueResource, type ActiveTurnBehavior } from "@getpaseo/protocol/messages";
import {
  createHostSyncedResourceModel,
  hostRuntimeSyncedResourceHost,
  type SyncedResourceClient,
  type SyncedResourceHost,
} from "@/synced-resource";

type AgentQueueClient = SyncedResourceClient &
  Pick<DaemonClient, "withdrawAgentQueueItem" | "promoteAgentQueueItem">;

export interface AgentQueueSnapshot {
  status: "loading" | "stale" | "ready" | "error";
  /** The host waits for Send now or the next prompt before it sends these. */
  held: boolean;
  /** Admission order. The first row is sent next. */
  items: PaseoAgentQueueItem[];
  /** Rows with a command in flight. */
  busy: ReadonlySet<string>;
}

/**
 * One agent's queue as the host holds it. The host is the only writer: every update replaces
 * the rows, and a command changes nothing here until the host answers it.
 */
export function createAgentQueueModel({
  serverId,
  agentId,
  initialActive,
  host = hostRuntimeSyncedResourceHost(serverId),
}: {
  serverId: string;
  agentId: string;
  initialActive?: boolean;
  host?: SyncedResourceHost<AgentQueueClient>;
}) {
  const resource = createHostSyncedResourceModel({
    serverId,
    resource: AgentQueueResource,
    scope: { agentId },
    // COMPAT(agentMessageQueue): added in v0.18.2, remove gate after 2027-06-01.
    feature: "agentMessageQueue",
    initialActive,
    host,
  });
  let busy: ReadonlySet<string> = new Set();
  // Rows the host confirmed it removed. The next queue it sends holds new row objects.
  const withdrawn = new WeakSet<PaseoAgentQueueItem>();
  let view: { source: unknown; snapshot: AgentQueueSnapshot } | null = null;
  const listeners = new Set<() => void>();

  const getSnapshot = (): AgentQueueSnapshot => {
    const source = resource.getSnapshot();
    if (view?.source !== source) {
      view = {
        source,
        snapshot: {
          status: source.status,
          held: source.data?.held ?? false,
          items: source.data?.items.filter((item) => !withdrawn.has(item)) ?? [],
          busy,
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

  // The row as the host last sent it, which an update during a command may have replaced.
  const hide = (messageId: string) => {
    const row = resource.getSnapshot().data?.items.find((entry) => entry.id === messageId);
    if (row) withdrawn.add(row);
  };

  /** Runs one command per row at a time. Returns null when the row cannot take one. */
  const command = async <T>(messageId: string, run: () => Promise<T>): Promise<T | null> => {
    const row = getSnapshot().items.find((entry) => entry.id === messageId);
    if (!row || row.state === "dispatching" || busy.has(messageId)) return null;
    busy = new Set(busy).add(messageId);
    changed();
    try {
      return await run();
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
      const unsubscribe = resource.subscribe(listener);
      return () => {
        listeners.delete(listener);
        unsubscribe();
      };
    },
    setActive: resource.setActive,
    retry: resource.retry,
    withdraw: (messageId: string) =>
      command(messageId, async () => {
        const result = await connected().withdrawAgentQueueItem(agentId, messageId);
        // The host confirmed the removal. Hide the row now so it is not pressable again
        // between this answer and the next update.
        if (result.withdrawn) hide(messageId);
        return result;
      }),
    promote: (messageId: string, activeTurnBehavior: ActiveTurnBehavior) =>
      command(messageId, async () =>
        connected().promoteAgentQueueItem(agentId, messageId, activeTurnBehavior),
      ),
  };
}

export type AgentQueueModel = ReturnType<typeof createAgentQueueModel>;
