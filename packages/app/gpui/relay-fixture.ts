import { createServer } from "node:http";
import { once } from "node:events";
import { Server as WebSocketServer } from "ws";
import {
  createDaemonChannel,
  exportPublicKey,
  generateKeyPair,
  openDaemonSecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";

export type EndpointSecurity = "protected" | "legacy";

export interface FixtureDaemon {
  serverId: string;
  hostname: string;
  security: EndpointSecurity;
}

// A daemon behind a relay: accepts client sockets, runs the daemon half of the
// E2EE handshake, and answers the session messages the client sends.
export async function startRelayFixture(daemon: FixtureDaemon) {
  const daemonKeys = generateKeyPair();
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  const decryptedFromClient: unknown[] = [];
  sockets.on("connection", (socket) => {
    const wire: Transport = {
      send: (data) => socket.send(data),
      close: (code, reason) => socket.close(code, reason),
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    // `ws` resolves to React Native's 6.x from this directory: it hands text as a
    // string and binary as a Buffer, with no `isBinary` argument.
    socket.on("message", (data: string | Buffer) => {
      const isBinary = typeof data !== "string";
      wire.onmessage?.({
        data: isBinary
          ? (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer)
          : data,
        isBinary,
      });
    });
    socket.on("close", (code, reason) => wire.onclose?.(code, reason.toString()));
    const events = {
      onmessage: (data: string | ArrayBuffer) => {
        if (typeof data !== "string") return;
        const message = JSON.parse(data);
        decryptedFromClient.push(message);
        const reply = replyTo(daemon, message);
        if (reply) void channel.then((secure) => secure.send(JSON.stringify(reply)));
      },
    };
    const channel =
      daemon.security === "protected"
        ? openDaemonSecureChannel(wire, {
            daemonKeyPair: daemonKeys,
            // A client that falls back to legacy encryption must fail this check.
            minimumMode: "protected",
            events,
          })
        : createDaemonChannel(wire, daemonKeys, events);
    void channel.catch(() => {});
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string") throw new Error("Missing relay port");
  const offer = {
    v: 2,
    serverId: daemon.serverId,
    daemonPublicKeyB64: exportPublicKey(daemonKeys.publicKey),
    relay: { endpoint: `127.0.0.1:${address.port}`, useTls: false },
  };
  const link = `https://app.paseo.sh/#offer=${Buffer.from(JSON.stringify(offer)).toString("base64url")}`;
  return {
    link,
    hostLabel: daemon.hostname,
    decryptedFromClient,
    async close() {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>((resolve) => sockets.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function replyTo(
  daemon: FixtureDaemon,
  message: { type?: string; message?: { type?: string; requestId?: string } },
) {
  if (message.type === "hello") {
    return {
      type: "session",
      message: {
        type: "status",
        payload: {
          status: "server_info",
          serverId: daemon.serverId,
          hostname: daemon.hostname,
          version: "0.12.0",
        },
      },
    };
  }
  if (message.type === "session" && message.message?.type === "ping") {
    const now = Date.now();
    return {
      type: "session",
      message: {
        type: "pong",
        payload: {
          requestId: message.message.requestId,
          serverReceivedAt: now,
          serverSentAt: now,
        },
      },
    };
  }
  return null;
}
