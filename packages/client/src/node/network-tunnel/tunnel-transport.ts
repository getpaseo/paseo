import type { DaemonTransport } from "../../daemon-client-transport-types.js";
import {
  WSTunnelHandshakeResponseSchema,
  type WSTunnelHandshakeResponse,
} from "@getpaseo/protocol/messages";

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

class TunnelHandshakeError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "TunnelHandshakeError";
    this.code = code;
  }
}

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
 * it on handshake failure, timeout, cancellation before ready, or `close()`.
 */
export function openTunnelOnTransport(
  transport: DaemonTransport,
  input: { ticket: string; timeoutMs: number; signal?: AbortSignal },
): Promise<TunnelWireConnection> {
  const { signal } = input;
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
      signal?.removeEventListener("abort", onAbort);
      for (const unsubscribe of subscriptions) unsubscribe();
      try {
        transport.close();
      } catch {
        // Already closed.
      }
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

    const onAbort = () => {
      const reason: unknown = signal?.reason;
      fail(
        reason instanceof Error
          ? reason
          : new DOMException("Tunnel handshake aborted", "AbortError"),
      );
    };

    const onHandshake = (response: WSTunnelHandshakeResponse) => {
      if (response.type === "tunnel_error") {
        fail(new TunnelHandshakeError(response.code, response.message));
        return;
      }
      handshake = "done";
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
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

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    subscriptions.push(
      transport.onOpen(() => {
        if (closed || handshake !== "opening") return;
        handshake = "awaiting_ready";
        armTimeout("Timed out waiting for tunnel_ready handshake");
        Promise.resolve()
          .then(() => {
            if (closed) return undefined;
            return transport.send(JSON.stringify({ type: "tunnel_hello", ticket: input.ticket }));
          })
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
