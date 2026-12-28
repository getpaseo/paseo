import type { createToolHosts } from "../host-operations/index.js";

type OpenRoute = Parameters<typeof createToolHosts>[0]["openRoute"];

/** Handles one request on a route. `reply` and `disconnect` belong to that request's connection. */
export type RemoteRequestHandler = (
  message: Record<string, unknown>,
  reply: (message: object) => void,
  disconnect: () => void,
) => void;

/**
 * A routed connection to the host `srv_remote`. It answers the handshake with `features` and hands
 * every other request to `receive`. Once the connection closes, it ignores requests and replies.
 */
export function remoteRoute(
  features: Record<string, boolean>,
  receive: RemoteRequestHandler,
  onClose?: () => void,
): OpenRoute {
  return async ({ frame, ended }) => {
    let closed = false;
    const reply = (message: object) => {
      if (!closed) void frame(JSON.stringify({ type: "session", message }));
    };
    const disconnect = () => {
      if (closed) return;
      closed = true;
      ended("host_offline", "Host srv_remote disconnected");
    };
    return {
      send(data: string | Uint8Array) {
        if (closed) return;
        const envelope = JSON.parse(
          typeof data === "string" ? data : new TextDecoder().decode(data),
        ) as { type: string; message?: Record<string, unknown> };
        if (envelope.type === "hello") {
          const payload = { status: "server_info", serverId: "srv_remote", features };
          reply({ type: "status", payload: { ...payload, hostname: null, version: null } });
          return;
        }
        const message = envelope.message;
        if (!message) return;
        receive(message, reply, disconnect);
      },
      close() {
        closed = true;
        onClose?.();
      },
    };
  };
}
