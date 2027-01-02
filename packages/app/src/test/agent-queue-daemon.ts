import {
  AgentQueueCollection,
  type PaseoAgentQueueItem,
  type PaseoAgentQueueState,
} from "@getpaseo/client";
import {
  connectDaemonClient,
  createMemoryCollectionBackend,
  createSyncTestHost,
  settle,
  syncAnswers,
  syncRequests,
  syncRoute,
  type SyncTestRoute,
} from "./sync-host";

export function queuedItem(
  id: string,
  patch: Partial<PaseoAgentQueueItem> = {},
): PaseoAgentQueueItem {
  return {
    id,
    seq: 1,
    enqueuedAt: "2026-11-30T00:00:00.000Z",
    text: `message ${id}`,
    sender: { kind: "user" },
    held: false,
    state: "queued",
    ...patch,
  };
}

export function queueOf(...ids: string[]): PaseoAgentQueueState {
  return { held: false, items: ids.map((id, index) => queuedItem(id, { seq: index + 1 })) };
}

type Respond = Parameters<SyncTestRoute<undefined>["handle"]>[0]["respond"];
interface CommandRequest {
  requestId: string;
  agentId: string;
  messageId: string;
}

/** Answers one command type, optionally waiting on a gate so tests can observe in-flight state. */
function commandRoute(
  type: "withdraw" | "promote",
  answer: (request: CommandRequest) => Promise<object> | object,
): SyncTestRoute<undefined> {
  return {
    requestType: `agent.queue.${type}.request`,
    handle: async ({ request, respond }) => {
      const command = request as unknown as CommandRequest;
      const { requestId, agentId, messageId } = command;
      respond({
        type: `agent.queue.${type}.response`,
        payload: { requestId, agentId, messageId, error: null, ...(await answer(command)) },
      } as unknown as Parameters<Respond>[0]);
    },
  };
}

/**
 * A daemon that holds agent queues in memory, behind a real `DaemonClient`. The queue resource
 * is the server's own collection backend and sync handler, so tests exercise cursor catch-up,
 * deltas and subscription lifetimes end to end.
 */
export async function startAgentQueueDaemon(options: { features?: Record<string, boolean> } = {}) {
  const queues = new Map<string, PaseoAgentQueueState>();
  const subscribed = new Set<string>();
  let syncFailure: string | null = null;
  let withdrawRefusal: "not_found" | "already_dispatching" | null = null;
  let promoteRefusal: "not_found" | "already_dispatching" | null = null;
  let promoteDispatchedIds: string[] | null = null;
  let promotePending = false;
  let commandGate: Promise<void> | null = null;
  let releaseCommandGate: (() => void) | null = null;

  const waitCommandGate = async () => {
    if (commandGate) await commandGate;
  };

  const backend = createMemoryCollectionBackend({
    resource: AgentQueueCollection,
    read: async ({ agentId }) => {
      const { held, items } = queues.get(agentId) ?? queueOf();
      return { items, meta: { held } };
    },
    onActiveChange: ({ agentId }, active) => {
      if (active) subscribed.add(agentId);
      else subscribed.delete(agentId);
    },
  });
  const host = createSyncTestHost({
    features: options.features ?? { agentMessageQueue: true },
    routes: [
      syncRoute({
        resource: AgentQueueCollection,
        backend: {
          ...backend,
          read: (...input) => {
            const failure = syncFailure;
            syncFailure = null;
            return failure ? Promise.reject(new Error(failure)) : backend.read(...input);
          },
        },
      }),
      commandRoute("withdraw", async ({ agentId, messageId }) => {
        await waitCommandGate();
        const current = queues.get(agentId);
        const item = current?.items.find((entry) => entry.id === messageId);
        const reason = withdrawRefusal ?? (item ? null : "not_found");
        if (reason === null && current) {
          queues.set(agentId, {
            ...current,
            items: current.items.filter((entry) => entry.id !== messageId),
          });
          // Notify asynchronously (like an un-flushed daemon) so tests exercise hiding ahead of the update.
          void backend.notifyChanged({ agentId });
        }
        return { withdrawn: reason === null, item: reason === null ? item : null, reason };
      }),
      commandRoute("promote", async ({ agentId, messageId }) => {
        await waitCommandGate();
        const current = queues.get(agentId);
        const item = current?.items.find((entry) => entry.id === messageId);
        const reason = promoteRefusal ?? (item ? null : "not_found");
        if (reason === null && current) {
          if (promotePending) {
            // Accepted but not dispatched: the row stays queued, marked dispatching,
            // until a later publish reports the landing.
            queues.set(agentId, {
              held: false,
              items: current.items.map((entry) =>
                entry.id === messageId
                  ? Object.assign({}, entry, { state: "dispatching" as const, held: false })
                  : entry,
              ),
            });
            void backend.notifyChanged({ agentId });
          } else if (promoteDispatchedIds !== null) {
            const removed = new Set(promoteDispatchedIds);
            queues.set(agentId, {
              held: promoteDispatchedIds.length === 0 ? current.held : false,
              items: current.items.filter((entry) => !removed.has(entry.id)),
            });
            await backend.notifyChanged({ agentId });
          } else {
            queues.set(agentId, {
              held: false,
              items: current.items.map((entry) =>
                entry.id === messageId
                  ? Object.assign({}, entry, { state: "dispatching" as const, held: false })
                  : entry,
              ),
            });
            void backend.notifyChanged({ agentId });
          }
        }
        return {
          promoted: reason === null,
          ...(reason === null && promotePending ? { pending: true } : {}),
          ...(reason === null && promoteDispatchedIds !== null
            ? { dispatchedIds: promoteDispatchedIds }
            : {}),
          reason,
        };
      }),
    ],
  });
  // Longer than any test, so a sync request after a failure is one the test itself caused.
  const client = await connectDaemonClient(host, undefined, {
    syncBackoff: { initialMs: 60_000, maxMs: 60_000 },
  });
  const commandTypes = new Set(["agent.queue.withdraw.request", "agent.queue.promote.request"]);
  const received = () => host.connections.flatMap((connection) => connection.received);

  return {
    client,
    /** The host an app model takes, backed by the one client above. */
    host: {
      getClient: () => client,
      subscribe: (listener: () => void) => client.subscribeConnectionStatus(() => listener()),
    },
    settle,
    syncRequests: () => syncRequests(host, AgentQueueCollection.prefix),
    /** How each sync request was answered: `snapshot`, `changes` or `error`. */
    syncAnswers: () => syncAnswers(host, AgentQueueCollection.prefix),
    /** The events of every live update the host sent, in order. */
    updates: () =>
      host.connections.flatMap((connection) =>
        connection.sent
          .filter((message) => message.type === AgentQueueCollection.updateType)
          .map((message) => (message as unknown as { payload: { event: unknown } }).payload.event),
      ),
    commands: () =>
      received().filter((message) => commandTypes.has(message.type)) as unknown as Array<
        CommandRequest & { type: string; activeTurnBehavior?: string }
      >,
    requestCount: () => received().length,
    /** Agents whose queue some client holds a live subscription to. */
    liveSubscriptions: () => [...subscribed],
    /** Replaces an agent's queue. Subscribers get only what changed. */
    async publish(agentId: string, state: PaseoAgentQueueState) {
      queues.set(agentId, state);
      await backend.notifyChanged({ agentId });
    },
    failNextSync(message: string) {
      syncFailure = message;
    },
    refuseWithdrawals(reason: "not_found" | "already_dispatching") {
      withdrawRefusal = reason;
    },
    refusePromotions(reason: "not_found" | "already_dispatching") {
      promoteRefusal = reason;
    },
    setPromoteDispatchedIds(ids: string[] | null) {
      promoteDispatchedIds = ids;
    },
    setPromotePending(pending: boolean) {
      promotePending = pending;
    },
    /** Holds command replies until `releaseCommands()` is called, to inspect optimistic UI. */
    holdCommands() {
      commandGate = new Promise<void>((resolve) => {
        releaseCommandGate = () => {
          commandGate = null;
          releaseCommandGate = null;
          resolve();
        };
      });
    },
    releaseCommands() {
      releaseCommandGate?.();
    },
    disconnect: () => host.connections.at(-1)?.drop(),
    reconnect: () => client.connect(),
    async close() {
      releaseCommandGate?.();
      await client.close();
      await host.close();
      backend.close();
    },
  };
}

export type AgentQueueDaemon = Awaited<ReturnType<typeof startAgentQueueDaemon>>;
