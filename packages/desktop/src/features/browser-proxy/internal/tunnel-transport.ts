import { randomUUID } from "node:crypto";
import type { DaemonTransport } from "@getpaseo/client/internal/daemon-client-transport-types";
import { createHostTransportFactory } from "@getpaseo/client/node/lean";
import {
  WSTunnelHandshakeResponseSchema,
  type WSTunnelHandshakeResponse,
} from "@getpaseo/protocol/messages";
import { buildSshSpawnEnv } from "../../../daemon/ssh-proxy.js";
import {
  hostConnectionOf,
  localListenOf,
  type BrowserProxyDaemonTarget,
  type BrowserProxyTarget,
} from "./target.js";

export type { BrowserProxyTarget } from "./target.js";

export interface TunnelReadyLimits {
  maxFramePayloadBytes: number;
  initialStreamWindowBytes: number;
  initialConnectionWindowBytes: number;
}

export interface TunnelWireConnection {
  readonly ready: TunnelReadyLimits;
  sendBinary(bytes: Uint8Array): Promise<void>;
  onBinary(handler: (bytes: Uint8Array) => void): () => void;
  onClose(handler: (error?: Error) => void): () => void;
  close(): void;
}

export class TunnelHandshakeError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "TunnelHandshakeError";
    this.code = code;
  }
}

/** Returns the desktop-managed daemon's local credential when `listen` is that daemon. */
export type LocalCredentialReader = (listen: string) => string | null | Promise<string | null>;

export interface OpenTunnelWireInput {
  target: BrowserProxyTarget;
  ticket: string;
  timeoutMs?: number;
  localCredential?: LocalCredentialReader;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const TRANSPORT_URL = "ws://host-connector/ws";

function toError(event: unknown, fallback: string): Error {
  if (event instanceof Error) return event;
  const record = event as { code?: unknown; reason?: unknown } | undefined;
  if (typeof record?.code === "number") {
    const reason = typeof record.reason === "string" && record.reason ? `: ${record.reason}` : "";
    return new Error(`${fallback} (${record.code}${reason})`);
  }
  return new Error(fallback);
}

function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return null;
}

function toText(data: unknown): string {
  if (typeof data === "string") return data;
  const bytes = toBytes(data);
  return bytes ? Buffer.from(bytes).toString("utf8") : String(data);
}

/**
 * Runs the `tunnel_hello` → `tunnel_ready` handshake on an unopened transport and
 * switches it to binary tunnel frames. Owns the transport from here on: it closes
 * it on handshake failure, timeout, or `close()`, and runs `onClosed` once after.
 */
export function openTunnelOnTransport(
  transport: DaemonTransport,
  input: { ticket: string; timeoutMs: number; onClosed?: () => void },
): Promise<TunnelWireConnection> {
  const binaryListeners = new Set<(bytes: Uint8Array) => void>();
  const closeListeners = new Set<(error?: Error) => void>();
  let closed = false;
  let handshake: "opening" | "awaiting_ready" | "done" = "opening";

  return new Promise<TunnelWireConnection>((resolve, reject) => {
    const subscriptions: (() => void)[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimeout = (message: string) => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error(message)), input.timeoutMs);
      timer.unref?.();
    };

    const finish = (error?: Error) => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      for (const unsubscribe of subscriptions) unsubscribe();
      try {
        transport.close();
      } catch {
        // Already closed.
      }
      input.onClosed?.();
      for (const listener of closeListeners) listener(error);
      closeListeners.clear();
      binaryListeners.clear();
    };

    const fail = (error: Error) => {
      const pending = handshake !== "done";
      handshake = "done";
      finish(error);
      if (pending) reject(error);
    };

    const onHandshake = (response: WSTunnelHandshakeResponse) => {
      if (response.type === "tunnel_error") {
        fail(new TunnelHandshakeError(response.code, response.message));
        return;
      }
      handshake = "done";
      clearTimeout(timer);
      resolve(wire(response));
    };

    const wire = (
      ready: Extract<WSTunnelHandshakeResponse, { type: "tunnel_ready" }>,
    ): TunnelWireConnection => ({
      ready: {
        maxFramePayloadBytes: ready.maxFramePayloadBytes,
        initialStreamWindowBytes: ready.initialStreamWindowBytes,
        initialConnectionWindowBytes: ready.initialConnectionWindowBytes,
      },
      sendBinary: async (bytes) => {
        if (closed) throw new Error("Tunnel transport is closed");
        await transport.send(bytes);
      },
      onBinary: (handler) => {
        binaryListeners.add(handler);
        return () => {
          binaryListeners.delete(handler);
        };
      },
      onClose: (handler) => {
        if (closed) {
          handler();
          return () => {};
        }
        closeListeners.add(handler);
        return () => {
          closeListeners.delete(handler);
        };
      },
      close: () => finish(),
    });

    subscriptions.push(
      transport.onOpen(() => {
        if (closed || handshake !== "opening") return;
        handshake = "awaiting_ready";
        armTimeout("Timed out waiting for tunnel_ready handshake");
        Promise.resolve()
          .then(() =>
            transport.send(JSON.stringify({ type: "tunnel_hello", ticket: input.ticket })),
          )
          .catch((error: unknown) => fail(toError(error, "Failed to send tunnel_hello")));
      }),
      transport.onMessage((data, isBinary) => {
        if (closed) return;
        if (handshake === "done") {
          // Text after entering binary mode is not part of the tunnel protocol.
          const bytes = isBinary ? toBytes(data) : null;
          if (bytes) for (const listener of binaryListeners) listener(bytes);
          return;
        }
        if (isBinary) {
          fail(new Error("Received binary frame before tunnel_ready handshake"));
          return;
        }
        let response: WSTunnelHandshakeResponse;
        try {
          response = WSTunnelHandshakeResponseSchema.parse(JSON.parse(toText(data)));
        } catch (error) {
          fail(toError(error, "Invalid tunnel handshake response"));
          return;
        }
        onHandshake(response);
      }),
      transport.onError((event) => fail(toError(event, "Tunnel transport failed"))),
      transport.onClose((event) => fail(toError(event, "Tunnel closed"))),
    );
    armTimeout("Timed out connecting tunnel transport");
  });
}

function openDaemonTransport(target: BrowserProxyDaemonTarget): DaemonTransport {
  return createHostTransportFactory(hostConnectionOf(target), undefined, {
    sshEnv: buildSshSpawnEnv(),
  })({ url: TRANSPORT_URL });
}

/**
 * A routed host has no address of its own: open a client session to its origin
 * daemon, then a host channel from the origin to the routed host.
 */
async function openRoutedTunnel(
  target: Extract<BrowserProxyTarget, { type: "routed" }>,
  input: { ticket: string; timeoutMs: number; localCredential?: LocalCredentialReader },
): Promise<TunnelWireConnection> {
  // The full client loads the AOT protocol validator; only routed tunnels need it.
  const { createHostChannelTransport, createHostClient } = await import("@getpaseo/client/node");
  const { origin } = target;
  const listen = localListenOf(origin);
  const readLocalCredential = input.localCredential;
  const originClient = createHostClient(hostConnectionOf(origin), {
    clientId: `browser-proxy-${randomUUID()}`,
    reconnect: { enabled: false },
    connectTimeoutMs: input.timeoutMs,
    sshEnv: buildSshSpawnEnv(),
    ...(origin.password ? { password: origin.password } : {}),
    ...(listen && readLocalCredential
      ? { localCredential: async () => (await readLocalCredential(listen)) ?? undefined }
      : {}),
  });
  const closeOrigin = () => {
    void originClient.close().catch(() => undefined);
  };
  try {
    await originClient.connect();
  } catch (error) {
    closeOrigin();
    throw error;
  }
  const transport = createHostChannelTransport(
    originClient,
    target.serverId,
    randomUUID(),
    null,
  )({ url: TRANSPORT_URL });
  return await openTunnelOnTransport(transport, { ...input, onClosed: closeOrigin });
}

export async function openTunnelWireConnection(
  input: OpenTunnelWireInput,
): Promise<TunnelWireConnection> {
  const timeoutMs = input.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const { target, ticket } = input;
  if (target.type === "routed") {
    return await openRoutedTunnel(target, {
      ticket,
      timeoutMs,
      ...(input.localCredential ? { localCredential: input.localCredential } : {}),
    });
  }
  return await openTunnelOnTransport(openDaemonTransport(target), { ticket, timeoutMs });
}
