import type { SyncRequest, SyncResource } from "@getpaseo/protocol/sync/descriptor";
import type { SessionInboundMessage, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { SessionDelivery } from "../../session/owned-subscriptions/index.js";
import { handleSyncRequest, type SyncBackend, type SyncReadResult } from "../handler.js";

// A daemon reduced to what synced resources need: hello, ping, subscription release and sync
// routes, over an in-memory transport a real DaemonClientCore can connect to. Each connection is
// one session with its own SessionDelivery, exactly as a WebSocket connection is in the daemon.

/** One synced resource the host serves, with the session-specific policy around it. */
export interface SyncTestRoute<TSession> {
  readonly requestType: string;
  handle(context: {
    request: SessionInboundMessage;
    session: TSession;
    delivery: SessionDelivery;
    socket: object;
    respond: (message: SessionOutboundMessage) => void;
  }): Promise<void>;
}

export function syncRoute<TSession, TArgs, TSnapshot, TDelta, TLive, TPage>(options: {
  resource: SyncResource<string, TArgs, TSnapshot, TDelta, TLive, TPage>;
  backend: SyncBackend<TArgs, TSnapshot, TDelta, TLive, TPage>;
  authorize?: (args: TArgs, session: TSession) => void | Promise<void>;
  /** The live permission check; `revalidate()` on a connection ends what it no longer allows. */
  allow?: (args: TArgs, session: TSession) => boolean;
  project?: (session: TSession) => {
    projectResponse?: (
      result: SyncReadResult<TSnapshot, TDelta>,
    ) => SyncReadResult<TSnapshot, TDelta>;
    projectLive?: (event: TLive) => TLive | null;
  };
}): SyncTestRoute<TSession> {
  return {
    requestType: options.resource.requestType,
    handle: ({ request, session, delivery, socket, respond }) =>
      handleSyncRequest({
        resource: options.resource,
        backend: options.backend,
        delivery,
        emitForSource: (message) => respond(message),
        request: request as unknown as SyncRequest<TArgs, TPage>,
        sourceSocket: socket,
        authorize: (args) => options.authorize?.(args, session),
        ...(options.allow ? { allow: (args: TArgs) => options.allow!(args, session) } : {}),
        ...options.project?.(session),
      }),
  };
}

/** The transport contract of `@getpaseo/client`, restated so the server never imports it. */
export interface InMemoryTransport {
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (data: unknown, isBinary: boolean) => void | Promise<void>): () => void;
  onOpen(handler: () => void): () => void;
  onClose(handler: (event?: unknown) => void): () => void;
  onError(handler: (event?: unknown) => void): () => void;
}

type Rewrite = (message: SessionOutboundMessage) => SessionOutboundMessage | null;

export interface SyncTestConnection {
  /** Session messages the client sent, in order. */
  readonly received: SessionInboundMessage[];
  /** Session messages the host sent, in order, after any rewrite. */
  readonly sent: SessionOutboundMessage[];
  /** Rewrites the next outbound message `matches` accepts. Returning `null` drops it. */
  rewriteNext(matches: (message: SessionOutboundMessage) => boolean, rewrite: Rewrite): void;
  /** Resolves once every request received has been handled, so `sent` holds its answers. */
  handled(): Promise<void>;
  /** The session's permissions changed: ends the subscriptions it may no longer keep. */
  revalidate(): Promise<void>;
  /** The network drops: the session ends and the client sees the socket close. */
  drop(): Promise<void>;
  readonly closed: boolean;
}

export interface SyncTestHost<TSession> {
  /** A transport factory; every call is a new connection for `session`. */
  transportFactory(session: TSession): () => InMemoryTransport;
  readonly connections: readonly SyncTestConnection[];
  /** Session messages of `type` received across every connection. */
  received(type: string): SessionInboundMessage[];
  close(): Promise<void>;
}

export function createSyncTestHost<TSession = undefined>(options: {
  routes: SyncTestRoute<TSession>[];
  features?: Record<string, boolean>;
}): SyncTestHost<TSession> {
  const routes = new Map(options.routes.map((route) => [route.requestType, route]));
  const connections: Array<SyncTestConnection & { transport: InMemoryTransport }> = [];

  const connect = (session: TSession) => {
    const handlers = {
      message: new Set<(data: unknown, isBinary: boolean) => void | Promise<void>>(),
      open: new Set<() => void>(),
      close: new Set<(event?: unknown) => void>(),
    };
    const socket = {};
    const handling: Promise<unknown>[] = [];
    const rewrites: Array<{
      matches: (message: SessionOutboundMessage) => boolean;
      rewrite: Rewrite;
    }> = [];
    let closed = false;

    const toClient = (frame: object) => {
      const data = JSON.stringify(frame);
      queueMicrotask(() => {
        if (closed) return;
        for (const handler of handlers.message) void handler(data, false);
      });
    };
    const deliver = (message: SessionOutboundMessage) => {
      if (closed) return;
      const index = rewrites.findIndex((candidate) => candidate.matches(message));
      let outbound: SessionOutboundMessage | null = message;
      if (index >= 0) outbound = rewrites.splice(index, 1)[0]!.rewrite(message);
      if (!outbound) return;
      connection.sent.push(outbound);
      toClient({ type: "session", message: outbound });
    };
    const delivery = new SessionDelivery((_source, message) => deliver(message));
    delivery.attach(socket, true);

    const end = async (notifyClient: boolean) => {
      if (closed) return;
      await delivery.close();
      closed = true;
      if (notifyClient) {
        queueMicrotask(() => {
          for (const handler of handlers.close) handler({ code: 1006, reason: "dropped" });
        });
      }
    };

    const receive = (message: SessionInboundMessage) => {
      connection.received.push(message);
      if (message.type === "subscription.release.request") {
        void delivery.request(socket, message, async () => {
          await delivery.release(message.subscriptionId);
          deliver({
            type: "subscription.release.response",
            payload: { requestId: message.requestId, subscriptionId: message.subscriptionId },
          });
        });
        return;
      }
      const route = routes.get(message.type);
      if (!route) return;
      handling.push(
        delivery.request(socket, message, () =>
          route.handle({ request: message, session, delivery, socket, respond: deliver }),
        ),
      );
    };

    const transport: InMemoryTransport = {
      send(data) {
        if (closed || typeof data !== "string") return;
        const frame = JSON.parse(data) as { type: string; message?: SessionInboundMessage };
        if (frame.type === "hello") {
          deliver({
            type: "status",
            payload: {
              status: "server_info",
              serverId: "sync-test-host",
              hostname: null,
              version: null,
              features: { ownedSubscriptions: true, syncErrorCodes: true, ...options.features },
            },
          } as SessionOutboundMessage);
        } else if (frame.type === "ping") {
          toClient({ type: "pong" });
        } else if (frame.type === "session" && frame.message) {
          receive(frame.message);
        }
      },
      close() {
        void end(true);
      },
      onMessage(handler) {
        handlers.message.add(handler);
        return () => handlers.message.delete(handler);
      },
      onOpen(handler) {
        handlers.open.add(handler);
        return () => handlers.open.delete(handler);
      },
      onClose(handler) {
        handlers.close.add(handler);
        return () => handlers.close.delete(handler);
      },
      onError() {
        return () => {};
      },
    };

    const connection = {
      transport,
      received: [] as SessionInboundMessage[],
      sent: [] as SessionOutboundMessage[],
      rewriteNext(matches: (message: SessionOutboundMessage) => boolean, rewrite: Rewrite) {
        rewrites.push({ matches, rewrite });
      },
      handled: async () => {
        await Promise.all(handling);
      },
      revalidate: () => delivery.releaseDisallowed(),
      drop: () => end(true),
      get closed() {
        return closed;
      },
    };
    connections.push(connection);
    setTimeout(() => {
      if (closed) return;
      for (const handler of handlers.open) handler();
    }, 0);
    return transport;
  };

  return {
    transportFactory: (session) => () => connect(session),
    connections,
    received: (type) =>
      connections.flatMap((connection) =>
        connection.received.filter((message) => message.type === type),
      ),
    close: async () => {
      await Promise.all(connections.map((connection) => connection.drop()));
    },
  };
}
