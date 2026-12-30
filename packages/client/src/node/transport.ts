import { connect } from "node:net";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import type { Agent } from "node:http";
import { WebSocket } from "ws";
import {
  isLocalHostTarget,
  parseHostTarget,
  type HostTarget,
  type HostTransportSpec,
} from "@getpaseo/protocol/host-target";
import type { SecurityMode } from "@getpaseo/relay/e2ee";
import { createWebSocketTransportFactory } from "../daemon-client-websocket-transport.js";
import type {
  DaemonTransport,
  DaemonTransportFactory,
  WebSocketLike,
} from "../daemon-client-transport-types.js";
import { HostTransportBudget } from "./buffering.js";
import { createSshTunnel, type SshTunnel } from "./ssh-tunnel.js";

export interface HostTransportOptions {
  webSocketAgent?: (url: string) => Agent | undefined;
  /** Environment for the `ssh` child of ssh:// hosts; defaults to this process's environment. */
  sshEnv?: NodeJS.ProcessEnv;
  /** How long a routed spec's origin session may take to connect. */
  connectTimeoutMs?: number;
}

type DaemonTransportAttempt = Parameters<DaemonTransportFactory>[0];

interface AttemptScope {
  readonly closed: boolean;
  /** Runs `cleanup` when the attempt closes, most recent first; at once if it already closed. */
  defer(cleanup: () => void): void;
}

/** How long a closing connection waits for the peer's close frame before its cleanups run anyway. */
const PEER_CLOSE_GRACE_MS = 2000;

/**
 * A transport whose inner transport opens asynchronously. Handlers attach before
 * it exists; closing at any point runs the attempt's deferred cleanups once.
 *
 * With `drainOnClose`, closing an open connection keeps the cleanups until the peer answers the
 * close frame. The peer answers only after it read every message sent before the close. A hop
 * that buffers bytes outside the socket, such as an SSH process, would otherwise lose the
 * messages still in it.
 */
function deferredTransport(
  { local, drainOnClose = false }: { local: boolean; drainOnClose?: boolean },
  open: (
    scope: AttemptScope,
  ) => Promise<{ transport: DaemonTransport; describeError?: (error: unknown) => unknown } | null>,
): DaemonTransport {
  const opens = new Set<() => void>();
  const closes = new Set<(event?: unknown) => void>();
  const errors = new Set<(event?: unknown) => void>();
  const messages = new Set<(data: unknown, binary: boolean) => void>();
  const cleanups: (() => void)[] = [];
  let closed = false;
  let closeEvent: unknown;
  let transport: DaemonTransport | undefined;
  let connected = false;
  let peerClosed = false;
  const peerCloseWaiters = new Set<() => void>();
  const runCleanups = () => {
    for (const cleanup of cleanups.splice(0).toReversed()) cleanup();
  };
  const runCleanupsAfterPeerCloses = () => {
    const timer = setTimeout(runCleanups, PEER_CLOSE_GRACE_MS);
    peerCloseWaiters.add(() => {
      clearTimeout(timer);
      runCleanups();
    });
  };
  const close = (code?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    const awaitPeerClose = drainOnClose && connected && !peerClosed;
    try {
      transport?.close(code, reason);
    } finally {
      try {
        if (awaitPeerClose) runCleanupsAfterPeerCloses();
        else runCleanups();
      } finally {
        for (const handler of closes) handler(closeEvent);
      }
    }
  };
  const scope: AttemptScope = {
    get closed() {
      return closed;
    },
    defer(cleanup) {
      cleanups.push(cleanup);
      if (closed) runCleanups();
    },
  };
  // Open inside a microtask so the handlers below attach before Node runs its nextTick queue.
  // A connect that fails synchronously (EHOSTDOWN, EHOSTUNREACH) emits its socket error from
  // that queue. If a reconnect timer opens the socket, the error runs ahead of promise callbacks
  // and finds no `error` listener, and the daemon crashes.
  void Promise.resolve()
    .then(() => open(scope))
    .then((opened) => {
      if (!opened) return;
      const { describeError = (error: unknown) => error } = opened;
      transport = opened.transport;
      transport.onOpen(() => {
        connected = true;
        if (!closed) for (const handler of opens) handler();
      });
      transport.onClose((event) => {
        closeEvent = event;
        peerClosed = true;
        close();
        for (const waiter of peerCloseWaiters) waiter();
      });
      transport.onError((error) => {
        if (closed) return;
        const failure = describeError(error);
        for (const handler of errors) handler(failure);
        close();
      });
      transport.onMessage((data, binary) => {
        if (!closed) for (const handler of messages) handler(data, binary);
      });
      return undefined;
    })
    .catch((error: unknown) => {
      if (closed) return;
      const failure = error instanceof Error ? error : new Error("Host transport failed");
      for (const handler of errors) handler(failure);
      close();
    });
  return {
    get supportsDrain() {
      return transport?.supportsDrain;
    },
    get maxFrameBytes() {
      return transport?.maxFrameBytes;
    },
    get relayed() {
      return transport?.relayed;
    },
    local,
    send(data) {
      if (closed || !transport) throw new Error("Host transport is unavailable");
      return transport.send(data);
    },
    close,
    onOpen(handler) {
      opens.add(handler);
      return () => opens.delete(handler);
    },
    onClose(handler) {
      closes.add(handler);
      return () => closes.delete(handler);
    },
    onError(handler) {
      errors.add(handler);
      return () => errors.delete(handler);
    },
    onMessage(handler) {
      messages.add(handler);
      return () => messages.delete(handler);
    },
  };
}

/**
 * A factory owns one attempt, including a fresh SSH process — or, for a routed
 * spec, a fresh origin session — and its teardown.
 */
export function createHostTransportFactory(
  connection: HostTransportSpec,
  budget = new HostTransportBudget(),
  options: HostTransportOptions = {},
): DaemonTransportFactory {
  if (typeof connection !== "string")
    return createRoutedTransportFactory(connection, budget, options);
  const target = parseHostTarget(connection);
  // Rises to "protected" once the daemon negotiates it, so a later attempt
  // cannot be downgraded to legacy endpoint security.
  let securityFloor: SecurityMode | undefined =
    target.kind === "socket" ? target.offer?.minimumSecurityMode : undefined;
  const local = isLocalHostTarget(target);
  return (attemptOptions) =>
    deferredTransport({ local, drainOnClose: target.kind === "ssh" }, async (scope) => {
      let sshTunnel: SshTunnel | null = null;
      let socketTarget: Extract<HostTarget, { kind: "socket" }>;
      if (target.kind === "ssh") {
        const tunnel = await createSshTunnel(target.ssh, { env: options.sshEnv });
        sshTunnel = tunnel;
        scope.defer(() => tunnel.close());
        socketTarget = parseHostTarget(tunnel.endpoint) as Extract<HostTarget, { kind: "socket" }>;
      } else socketTarget = target;
      if (scope.closed) return null;
      const directDaemonPublicKeyB64 = socketTarget.directDaemonPublicKeyB64;
      const daemonPublicKeyB64 = socketTarget.offer?.daemonPublicKeyB64 ?? directDaemonPublicKeyB64;
      const minimumMode = directDaemonPublicKeyB64 ? "protected" : securityFloor;
      let socketUrl = socketTarget.url;
      if (directDaemonPublicKeyB64) {
        const secureUrl = new URL(socketUrl);
        secureUrl.searchParams.set("secure", "1");
        socketUrl = secureUrl.toString();
      }
      const socketPath = socketTarget.socketPath?.replace(/^~(?=\/)/, homedir());
      let assertOutboundCapacity = (bytes: number) => budget.assertCapacity(bytes);
      let factory = createWebSocketTransportFactory((url, socketOptions) => {
        const socket = new WebSocket(
          socketPath ? "ws://localhost/ws" : url,
          socketOptions?.protocols,
          {
            headers: socketOptions?.headers,
            agent: socketPath ? undefined : options.webSocketAgent?.(url),
            ...(socketPath ? { createConnection: () => connect(socketPath) } : {}),
            maxPayload: 100 * 1024 * 1024,
          },
        );
        scope.defer(() => socket.terminate());
        assertOutboundCapacity = (bytes) => {
          if (socket.bufferedAmount + bytes > 128 * 1024 * 1024) {
            throw Object.assign(new Error("Host socket buffer limit reached"), {
              code: "resource_limit",
            });
          }
          budget.assertCapacity(bytes);
        };
        const pending = new Set<() => void>();
        const send = socket.send.bind(socket);
        socket.send = (data, ...args: unknown[]) => {
          const bytes =
            typeof data === "string"
              ? Buffer.byteLength(data)
              : Buffer.byteLength(data as Uint8Array);
          assertOutboundCapacity(bytes);
          const release = budget.reserve(bytes);
          pending.add(release);
          const callback = args.find(
            (value): value is (error?: Error) => void => typeof value === "function",
          );
          const sendOptions = args.find((value) => value !== null && typeof value === "object") as
            | { binary?: boolean }
            | undefined;
          try {
            send(data, sendOptions ?? {}, (error) => {
              release();
              pending.delete(release);
              callback?.(error);
            });
          } catch (error) {
            release();
            pending.delete(release);
            throw error;
          }
        };
        socket.once("close", () => {
          for (const release of pending) release();
          pending.clear();
        });
        return socket as unknown as WebSocketLike;
      });
      if (daemonPublicKeyB64) {
        // Load endpoint security only for connections with a pinned daemon key.
        const { createRelayE2eeTransportFactory } =
          await import("../daemon-client-relay-e2ee-transport.js");
        if (scope.closed) return null;
        factory = createRelayE2eeTransportFactory({
          baseFactory: factory,
          daemonPublicKeyB64,
          ...(minimumMode ? { minimumMode } : {}),
          onSecurityMode: (mode) => {
            if (mode === "protected") securityFloor = "protected";
          },
          logger: { warn() {} },
          assertOutboundCapacity: (bytes) => assertOutboundCapacity(bytes),
        });
      }
      return {
        transport: factory({ ...attemptOptions, url: socketUrl }),
        describeError: (error) => {
          const detail = sshTunnel?.failureDetail() ?? "";
          let reason: string;
          if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(detail)) {
            reason = "SSH host key verification failed";
          } else if (/permission denied|authentication failed/i.test(detail)) {
            reason = "SSH authentication failed";
          } else {
            return error;
          }
          return Object.assign(
            new Error(`${reason}. Check the SSH configuration on this daemon.`),
            {
              code: "ssh_authentication_failed",
            },
          );
        },
      };
    });
}

/**
 * A routed host has no address of its own: each attempt opens a client session
 * to the origin daemon at `via`, then a host channel from the origin to `serverId`.
 */
function createRoutedTransportFactory(
  spec: Exclude<HostTransportSpec, string>,
  budget: HostTransportBudget,
  options: HostTransportOptions,
): DaemonTransportFactory {
  return (attemptOptions: DaemonTransportAttempt) =>
    deferredTransport({ local: false }, async (scope) => {
      // The full client loads the AOT protocol validator, so only routed specs import it.
      const { createHostChannelTransport, createHostClient } = await import("./index.js");
      if (scope.closed) return null;
      const origin = createHostClient(
        spec.via,
        {
          clientId: `host-route-${randomUUID()}`,
          reconnect: { enabled: false },
          ...(options.connectTimeoutMs !== undefined
            ? { connectTimeoutMs: options.connectTimeoutMs }
            : {}),
          ...(options.webSocketAgent ? { webSocketAgent: options.webSocketAgent } : {}),
          ...(options.sshEnv ? { sshEnv: options.sshEnv } : {}),
          ...(spec.originPassword ? { password: spec.originPassword } : {}),
        },
        budget,
      );
      scope.defer(() => void origin.close().catch(() => undefined));
      await origin.connect();
      if (scope.closed) return null;
      return {
        transport: createHostChannelTransport(
          origin,
          spec.serverId,
          randomUUID(),
          null,
        )(attemptOptions),
      };
    });
}
