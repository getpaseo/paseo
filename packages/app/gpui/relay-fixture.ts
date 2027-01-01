import { createServer } from "node:http";
import { once } from "node:events";
import { Server as WebSocketServer } from "ws";
import {
  FRAME_CODEC_DEFLATE_RAW,
  FrameTransport,
  type TransportFrame,
} from "@getpaseo/protocol/frame-transport";
import { createNodeDeflateRawCodec } from "@getpaseo/protocol/node-frame-codec";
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
  frameCompression?: boolean;
}

const FRAME_OPCODE = 0x31;
const FRAME_FLAG_ENCODED = 4;

function isEncodedFrame(frame: TransportFrame): boolean {
  return (
    frame instanceof Uint8Array &&
    frame.byteLength > 4 &&
    frame[0] === FRAME_OPCODE &&
    frame[1] === 1 &&
    (frame[3]! & FRAME_FLAG_ENCODED) !== 0
  );
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.slice().buffer as ArrayBuffer;
}

// A daemon behind a relay: accepts client sockets, runs the daemon half of the
// E2EE handshake, and answers the session messages the client sends.
export async function startRelayFixture(daemon: FixtureDaemon) {
  const daemonKeys = generateKeyPair();
  const http = createServer();
  const sockets = new WebSocketServer({ server: http });
  const decryptedFromClient: unknown[] = [];
  const clientAdvertisedCodecs: string[][] = [];
  const stats = { receivedCompressedFrames: 0, sentCompressedFrames: 0 };
  const daemonCodec = daemon.frameCompression ? createNodeDeflateRawCodec() : undefined;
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
    let frameTransport: FrameTransport | undefined;
    const handleMessage = (raw: TransportFrame) => {
      if (typeof raw !== "string") return;
      const message = JSON.parse(raw) as {
        type?: string;
        capabilities?: { frame_codecs?: unknown };
        message?: { type?: string; requestId?: string };
      };
      decryptedFromClient.push(message);
      let negotiatedCodec = false;
      if (message.type === "hello") {
        const advertised = message.capabilities?.frame_codecs;
        if (Array.isArray(advertised)) {
          clientAdvertisedCodecs.push(
            advertised.filter((id): id is string => typeof id === "string"),
          );
          negotiatedCodec = Boolean(daemonCodec && advertised.includes(FRAME_CODEC_DEFLATE_RAW));
        }
      }
      const reply = replyTo(daemon, message, negotiatedCodec);
      if (reply && frameTransport) {
        void frameTransport.send(JSON.stringify(reply));
        if (negotiatedCodec && daemonCodec) {
          // Enable synchronously so the client's first compressed frame after server_info
          // can never race ahead of a microtask. server_info itself is below minCompressBytes.
          frameTransport.enabled = true;
          frameTransport.codec = daemonCodec;
        }
      }
    };
    frameTransport = new FrameTransport({
      frameBytes: 512 * 1024,
      send: (frame) => {
        if (isEncodedFrame(frame)) stats.sentCompressedFrames++;
        const payload = typeof frame === "string" ? frame : toArrayBuffer(frame);
        return channel.then((secure) => secure.send(payload));
      },
      deliver: handleMessage,
    });
    const events = {
      onmessage: (data: string | ArrayBuffer) => {
        const frame: TransportFrame = typeof data === "string" ? data : new Uint8Array(data);
        if (isEncodedFrame(frame)) stats.receivedCompressedFrames++;
        void frameTransport?.receive(frame);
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
    clientAdvertisedCodecs,
    stats,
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
  negotiatedCodec: boolean,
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
          ...(negotiatedCodec
            ? { features: { binaryChunkingV1: true, frameCodecs: [FRAME_CODEC_DEFLATE_RAW] } }
            : {}),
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
