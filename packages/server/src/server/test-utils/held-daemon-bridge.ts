import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { forwardClose } from "./forward-close.js";

export interface HeldDaemonBridge {
  /** `host:port` a client connects to as if it were the daemon. */
  endpoint: string;
  /** Resolves once the daemon has sent the frame being held. */
  held: Promise<void>;
  /** Delivers the held frame and everything behind it to whoever is still listening. */
  release: () => void;
  close: () => Promise<void>;
}

/** Which daemon frame to stop at. */
export type HeldFrame = "hello.challenge" | "server_info";

/**
 * A daemon whose answer is slow: it forwards every frame, then holds back one of the daemon's and
 * all that follow it. By `server_info` the daemon has admitted the client, so it has redeemed any
 * invitation; by `hello.challenge` it has not.
 */
export async function startHeldDaemonBridge(
  daemonPort: number,
  stopAt: HeldFrame,
): Promise<HeldDaemonBridge> {
  const server = createServer();
  const wss = new WebSocketServer({ server, path: "/ws" });
  let markHeld = () => {};
  const held = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const heldFrames: (() => void)[] = [];
  let released = false;

  wss.on("connection", (client, request) => {
    const protocols = request.headers["sec-websocket-protocol"]?.split(",").map((p) => p.trim());
    const daemon = new WebSocket(`ws://127.0.0.1:${daemonPort}/ws`, protocols);
    const beforeOpen: { data: RawData; isBinary: boolean }[] = [];
    let holding = false;
    const toClient = (data: RawData, isBinary: boolean) => {
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
    };

    client.on("message", (data, isBinary) => {
      if (daemon.readyState === WebSocket.OPEN) daemon.send(data, { binary: isBinary });
      else beforeOpen.push({ data, isBinary });
    });
    daemon.on("open", () => {
      for (const { data, isBinary } of beforeOpen.splice(0))
        daemon.send(data, { binary: isBinary });
    });
    daemon.on("message", (data, isBinary) => {
      holding ||= !released && !isBinary && frameName(data.toString()) === stopAt;
      if (!holding) return toClient(data, isBinary);
      heldFrames.push(() => toClient(data, isBinary));
      markHeld();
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
    held,
    release: () => {
      released = true;
      for (const deliver of heldFrames.splice(0)) deliver();
    },
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function frameName(frame: string): string | undefined {
  const message = JSON.parse(frame);
  return message.message?.payload?.status ?? message.type;
}
