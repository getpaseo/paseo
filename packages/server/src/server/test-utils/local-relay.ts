import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";

export interface LocalRelayBridge {
  port: number;
  /** Resolves once the daemon has registered its control socket. */
  waitForServerControl: () => Promise<void>;
  close: () => Promise<void>;
}

/**
 * A relay on 127.0.0.1 for tests: it pairs each client socket with a daemon data socket and forwards
 * frames without reading them, so a real daemon and a real client run their own relay E2EE over it.
 */
/** Codes a socket reports for a close it never received; `close()` throws if asked to send one. */
const UNSENDABLE_CLOSE_CODES = new Set([1005, 1006, 1015]);

function forwardClose(target: WebSocket, code: number, reason: Buffer): void {
  if (target.readyState !== WebSocket.OPEN) return;
  if (UNSENDABLE_CLOSE_CODES.has(code)) {
    target.terminate();
    return;
  }
  target.close(code, reason.toString());
}

export async function startLocalRelayBridge(): Promise<LocalRelayBridge> {
  const server = createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });

  let controlSocket: WebSocket | null = null;
  let resolveControlReady!: () => void;
  const controlReady = new Promise<void>((resolve) => {
    resolveControlReady = resolve;
  });

  const sockets = new Set<WebSocket>();
  let nextConnectionSeq = 0;
  const clientSockets = new Map<string, WebSocket>();
  const pendingClientMessages = new Map<string, Array<{ data: RawData; isBinary: boolean }>>();

  wss.on("connection", (ws, req) => {
    sockets.add(ws);
    const url = new URL(req.url ?? "/ws", "http://127.0.0.1");
    const role = url.searchParams.get("role");
    const connectionId = url.searchParams.get("connectionId");

    if (role === "server" && !connectionId) {
      controlSocket = ws;
      ws.send(JSON.stringify({ type: "sync", connectionIds: [] }));
      resolveControlReady();
      return;
    }

    if (role === "client") {
      const id = `conn-${++nextConnectionSeq}`;
      clientSockets.set(id, ws);
      const buffered: Array<{ data: RawData; isBinary: boolean }> = [];
      pendingClientMessages.set(id, buffered);
      ws.on("message", (data, isBinary) => {
        const queue = pendingClientMessages.get(id);
        if (queue) {
          queue.push({ data, isBinary });
        }
      });
      controlSocket?.send(JSON.stringify({ type: "connected", connectionId: id }));
      return;
    }

    if (role === "server" && connectionId) {
      const clientWs = clientSockets.get(connectionId);
      if (!clientWs) {
        ws.close(1008, "Unknown connectionId");
        return;
      }
      const queued = pendingClientMessages.get(connectionId) ?? [];
      pendingClientMessages.delete(connectionId);

      // Forward queued client messages to server data socket.
      for (const item of queued) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(item.data, { binary: item.isBinary });
        }
      }

      // Bridge live traffic transparently without decrypting (untrusted relay).
      clientWs.removeAllListeners("message");
      clientWs.on("message", (data, isBinary) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(data, { binary: isBinary });
        }
      });
      ws.on("message", (data, isBinary) => {
        if (clientWs.readyState === WebSocket.OPEN) {
          clientWs.send(data, { binary: isBinary });
        }
      });
      clientWs.on("close", (code, reason) => forwardClose(ws, code, reason));
      ws.on("close", (code, reason) => forwardClose(clientWs, code, reason));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  return {
    port: (server.address() as AddressInfo).port,
    waitForServerControl: () => controlReady,
    async close() {
      for (const ws of sockets) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
