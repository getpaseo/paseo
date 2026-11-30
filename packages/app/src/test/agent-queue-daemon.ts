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

/** Answers one command type. The host's queue only changes through `publish`. */
function commandRoute(
  type: "withdraw" | "promote",
  answer: (request: CommandRequest) => object,
): SyncTestRoute<undefined> {
  return {
    requestType: `agent.queue.${type}.request`,
    handle: async ({ request, respond }) => {
      const command = request as unknown as CommandRequest;
      const { requestId, agentId, messageId } = command;
      respond({
        type: `agent.queue.${type}.response`,
        payload: { requestId, agentId, messageId, error: null, ...answer(command) },
      } as unknown as Parameters<Respond>[0]);
    },
  };
}

/**
 * A daemon that holds agent queues in memory, behind a real `DaemonClient`. The queue resource
 * is the server's own collection backend and sync handler, so tests exercise cursor catch-up,
 * deltas and subscription lifetimes end to end. Commands are only answered: `publish` is what
 * changes a queue.
 */
export async function startAgentQueueDaemon(options: { features?: Record<string, boolean> } = {}) {
  const queues = new Map<string, PaseoAgentQueueState>();
  const subscribed = new Set<string>();
  let syncFailure: string | null = null;
  let withdrawRefusal: "not_found" | "already_dispatching" | null = null;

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
      commandRoute("withdraw", ({ agentId, messageId }) => {
        const item = queues.get(agentId)?.items.find((entry) => entry.id === messageId);
        const reason = withdrawRefusal ?? (item ? null : "not_found");
        return { withdrawn: reason === null, item: reason === null ? item : null, reason };
      }),
      commandRoute("promote", () => ({ promoted: true, reason: null })),
    ],
  });
  const client = await connectDaemonClient(host, undefined);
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
    disconnect: () => host.connections.at(-1)?.drop(),
    reconnect: () => client.connect(),
    async close() {
      await client.close();
      await host.close();
      backend.close();
    },
  };
}

export type AgentQueueDaemon = Awaited<ReturnType<typeof startAgentQueueDaemon>>;
