import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { forwardClose } from "./forward-close.js";

export interface LegacyDaemonBridge {
  /** `host:port` a client connects to as if it were the daemon. */
  endpoint: string;
  close: () => Promise<void>;
}

/**
 * A daemon from before accounts, in front of a current one: it never hears a device key, and never
 * announces accounts. The password is still checked by the real daemon behind it.
 */
export async function startLegacyDaemonBridge(daemonPort: number): Promise<LegacyDaemonBridge> {
  const server = createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", (client, request) => {
    const protocols = request.headers["sec-websocket-protocol"]?.split(",").map((p) => p.trim());
    const { authorization } = request.headers;
    const daemon = new WebSocket(`ws://127.0.0.1:${daemonPort}/ws`, protocols, {
      headers: authorization ? { authorization } : {},
    });
    const beforeOpen: { data: RawData; isBinary: boolean }[] = [];
    const toDaemon = (data: RawData, isBinary: boolean) => {
      daemon.send(isBinary ? data : withoutDeviceKey(data.toString()), { binary: isBinary });
    };

    client.on("message", (data, isBinary) => {
      if (daemon.readyState === WebSocket.OPEN) toDaemon(data, isBinary);
      else beforeOpen.push({ data, isBinary });
    });
    daemon.on("open", () => {
      for (const { data, isBinary } of beforeOpen.splice(0)) toDaemon(data, isBinary);
    });
    daemon.on("message", (data, isBinary) => {
      if (client.readyState !== WebSocket.OPEN) return;
      client.send(isBinary ? data : withoutAccounts(data.toString()), { binary: isBinary });
    });
    client.on("close", (code, reason) => forwardClose(daemon, code, reason));
    daemon.on("close", (code, reason) => forwardClose(client, code, reason));
    client.on("error", () => daemon.terminate());
    daemon.on("error", () => client.terminate());
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    endpoint: `127.0.0.1:${port}`,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function withoutDeviceKey(frame: string): string {
  const message = JSON.parse(frame);
  if (message.type !== "hello") return frame;
  delete message.device;
  return JSON.stringify(message);
}

function withoutAccounts(frame: string): string {
  const message = JSON.parse(frame);
  const payload = message.message?.payload;
  if (payload?.status !== "server_info") return frame;
  delete payload.features?.daemonAccounts;
  delete payload.currentAccount;
  delete payload.currentCredentialId;
  return JSON.stringify(message);
}
