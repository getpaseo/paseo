import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { forwardClose } from "./forward-close.js";

export interface DaemonBridge {
  /** `host:port` a client connects to as if it were the daemon. */
  endpoint: string;
  /** Cuts every open connection, as a network drop does. */
  disconnect: () => void;
  close: () => Promise<void>;
}

/** What a bridge does to the frames of one connection. Anything left out passes through. */
export interface BridgedFrames {
  /** A text frame as the daemon should receive it. */
  toDaemon?: (frame: string) => string;
  /** Passes one daemon frame to the client with `send`: as it is, rewritten or later. */
  fromDaemon?: (frame: RawData, isBinary: boolean, send: (frame: RawData | string) => void) => void;
}

/** A WebSocket proxy in front of a real daemon, for tests that need it to look or act otherwise. */
export async function startDaemonBridge(
  daemonPort: number,
  bridgeConnection: () => BridgedFrames,
): Promise<DaemonBridge> {
  const server = createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", (client, request) => {
    const frames = bridgeConnection();
    const protocols = request.headers["sec-websocket-protocol"]?.split(",").map((p) => p.trim());
    const { authorization } = request.headers;
    const daemon = new WebSocket(`ws://127.0.0.1:${daemonPort}/ws`, protocols, {
      headers: authorization ? { authorization } : {},
    });
    const beforeOpen: { data: RawData; isBinary: boolean }[] = [];
    const toDaemon = (data: RawData, isBinary: boolean) => {
      const rewritten = isBinary ? undefined : frames.toDaemon?.(data.toString());
      daemon.send(rewritten ?? data, { binary: isBinary });
    };

    client.on("message", (data, isBinary) => {
      if (daemon.readyState === WebSocket.OPEN) toDaemon(data, isBinary);
      else beforeOpen.push({ data, isBinary });
    });
    daemon.on("open", () => {
      for (const { data, isBinary } of beforeOpen.splice(0)) toDaemon(data, isBinary);
    });
    daemon.on("message", (data, isBinary) => {
      const send = (frame: RawData | string) => {
        if (client.readyState === WebSocket.OPEN) client.send(frame, { binary: isBinary });
      };
      if (frames.fromDaemon) frames.fromDaemon(data, isBinary, send);
      else send(data);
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
    disconnect: () => {
      for (const client of wss.clients) client.terminate();
    },
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
