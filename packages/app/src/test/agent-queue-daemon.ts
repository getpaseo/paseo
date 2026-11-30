import type { PaseoAgentQueueItem, PaseoAgentQueueState } from "@getpaseo/client";
import { DaemonClient, type DaemonTransport } from "@getpaseo/client/internal/daemon-client";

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
  return { held: false, items: ids.map((id) => queuedItem(id)) };
}

interface Request {
  type: string;
  requestId: string;
  agentId: string;
  messageId: string;
  activeTurnBehavior?: string;
  subscriptionId: string;
  subscribe?: object;
  sync?: { generation: string; afterSeq: number };
}

interface Connection {
  send(message: unknown): void;
  close(): void;
}

const GENERATION = "generation-1";

/**
 * A daemon that holds agent queues in memory, behind a real `DaemonClient`. It speaks the wire
 * protocol over an in-process transport, so tests exercise the client's own subscription
 * registry. Commands are only answered: `publish` is what changes a queue.
 */
export async function startAgentQueueDaemon(options: { features?: Record<string, boolean> } = {}) {
  const features = options.features ?? { ownedSubscriptions: true, agentMessageQueue: true };
  const queues = new Map<string, { seq: number; state: PaseoAgentQueueState }>();
  const subscriptions = new Map<string, string>();
  const requests: Request[] = [];
  const listAnswers: string[] = [];
  let connection: Connection | null = null;
  let nextSubscription = 0;
  let listFailure: string | null = null;
  let withdrawRefusal: "not_found" | "already_dispatching" | null = null;

  const queueFor = (agentId: string) => {
    const queue = queues.get(agentId) ?? { seq: 0, state: queueOf() };
    queues.set(agentId, queue);
    return queue;
  };

  const answerList = ({ requestId, agentId, subscribe, sync }: Request) => {
    const respond = (payload: object) =>
      connection?.send({
        type: "agent.queue.list.response",
        payload: { requestId, agentId, error: null, ...payload },
      });
    if (listFailure) {
      listAnswers.push("error");
      respond({ error: listFailure });
      listFailure = null;
      return;
    }
    const queue = queueFor(agentId);
    const unchanged = sync?.generation === GENERATION && sync.afterSeq === queue.seq;
    const mode = unchanged ? "unchanged" : "snapshot";
    listAnswers.push(mode);
    let subscriptionId: string | undefined;
    if (subscribe) {
      subscriptionId = `subscription-${++nextSubscription}`;
      subscriptions.set(subscriptionId, agentId);
    }
    respond({
      subscriptionId,
      sync: { mode, generation: GENERATION, seq: queue.seq },
      ...(unchanged ? {} : { data: queue.state }),
    });
  };

  const answer = (request: Request) => {
    const { type, requestId, agentId, messageId } = request;
    if (type === "agent.queue.list.request") {
      answerList(request);
    } else if (type === "subscription.release.request") {
      subscriptions.delete(request.subscriptionId);
      connection?.send({
        type: "subscription.release.response",
        payload: { requestId, subscriptionId: request.subscriptionId },
      });
    } else if (type === "agent.queue.withdraw.request") {
      const item = queueFor(agentId).state.items.find((entry) => entry.id === messageId);
      const reason = withdrawRefusal ?? (item ? null : "not_found");
      connection?.send({
        type: "agent.queue.withdraw.response",
        payload: {
          requestId,
          agentId,
          messageId,
          withdrawn: reason === null,
          item: reason === null ? item : null,
          reason,
          error: null,
        },
      });
    } else if (type === "agent.queue.promote.request") {
      connection?.send({
        type: "agent.queue.promote.response",
        payload: { requestId, agentId, messageId, promoted: true, reason: null, error: null },
      });
    }
  };

  const openTransport = (): DaemonTransport => {
    let deliver: (data: unknown) => void = () => {};
    let opened: () => void = () => {};
    let closed: (event?: unknown) => void = () => {};
    let open = true;
    const emit = (frame: unknown) => {
      if (open) deliver(JSON.stringify(frame));
    };
    const current: Connection = {
      send: (message) => emit({ type: "session", message }),
      close: () => {
        open = false;
        subscriptions.clear();
        closed();
      },
    };
    connection = current;
    queueMicrotask(() => {
      opened();
      current.send({
        type: "status",
        payload: {
          status: "server_info",
          serverId: "srv_agent_queue",
          hostname: null,
          version: null,
          features,
        },
      });
    });
    return {
      send: (data) => {
        if (typeof data !== "string") return;
        const frame = JSON.parse(data) as { type: string; message: Request };
        queueMicrotask(() => {
          if (frame.type === "ping") emit({ type: "pong" });
          if (frame.type !== "session") return;
          requests.push(frame.message);
          answer(frame.message);
        });
      },
      close: () => {
        open = false;
      },
      onMessage: (handler) => {
        deliver = (data) => handler(data, false);
        return () => {};
      },
      onOpen: (handler) => {
        opened = handler;
        return () => {};
      },
      onClose: (handler) => {
        closed = handler;
        return () => {};
      },
      onError: () => () => {},
    };
  };

  const client = new DaemonClient({
    url: "ws://agent-queue.test",
    clientId: "agent-queue-test",
    transportFactory: openTransport,
    reconnect: { enabled: false },
  });
  await client.connect();

  /** Lets requests, answers and releases already in flight finish. */
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const requestsOfType = (type: string) => requests.filter((request) => request.type === type);

  return {
    client,
    /** The host an app model takes, backed by the one client above. */
    host: {
      getClient: () => client,
      subscribe: (listener: () => void) => client.subscribeConnectionStatus(() => listener()),
    },
    settle,
    listRequests: () => requestsOfType("agent.queue.list.request"),
    /** How each list request was answered: `snapshot`, `unchanged` or `error`. */
    listAnswers,
    commands: () =>
      requests.filter(
        (request) =>
          request.type === "agent.queue.withdraw.request" ||
          request.type === "agent.queue.promote.request",
      ),
    requestCount: () => requests.length,
    liveSubscriptions: () => [...subscriptions.values()],
    publish(agentId: string, state: PaseoAgentQueueState) {
      const queue = queueFor(agentId);
      queue.seq += 1;
      queue.state = state;
      for (const [subscriptionId, subscribed] of subscriptions) {
        if (subscribed !== agentId) continue;
        connection?.send({
          type: "agent.queue.update",
          payload: { subscriptionId, agentId, generation: GENERATION, seq: queue.seq, data: state },
        });
      }
    },
    failNextList(message: string) {
      listFailure = message;
    },
    refuseWithdrawals(reason: "not_found" | "already_dispatching") {
      withdrawRefusal = reason;
    },
    disconnect: () => connection?.close(),
    reconnect: () => client.connect(),
    close: () => client.close(),
  };
}

export type AgentQueueDaemon = Awaited<ReturnType<typeof startAgentQueueDaemon>>;
