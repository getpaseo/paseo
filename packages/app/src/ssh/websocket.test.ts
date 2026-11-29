import { createServer, connect, type Server, type Socket } from "node:net";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { DaemonTransport } from "@getpaseo/client/internal/daemon-client";
import {
  createStreamWebSocketTransport,
  WebSocketHandshakeError,
  type StreamConnection,
} from "./websocket";

// A real `ws` server over real TCP: the client has to interoperate with the library the daemon uses.
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

interface Daemon {
  port: number;
  connection: Promise<{ socket: WebSocket; request: IncomingMessage }>;
}

function startDaemon(
  options: ConstructorParameters<typeof WebSocketServer>[0] = {},
): Promise<Daemon> {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path: "/ws", ...options });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  );
  const connection = new Promise<{ socket: WebSocket; request: IncomingMessage }>((resolve) => {
    server.on("connection", (socket, request) => resolve({ socket, request }));
  });
  return new Promise((resolve) => {
    server.on("listening", () => {
      resolve({ port: (server.address() as AddressInfo).port, connection });
    });
  });
}

function webStreams(socket: Socket): StreamConnection["stream"] {
  let ended = false;
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      const end = () => {
        if (ended) return;
        ended = true;
        controller.close();
      };
      socket.on("data", (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
      socket.on("end", end);
      socket.on("close", end);
    },
    cancel() {
      ended = true;
      socket.destroy();
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) =>
      new Promise<void>((resolve, reject) => {
        socket.write(chunk, (error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
  });
  return { readable, writable };
}

function answerWithWrongAcceptKey(socket: Socket): void {
  socket.once("data", () => {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong\r\n\r\n",
    );
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function listen(server: Server): Promise<Server> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => closeServer(server));
  return server;
}

function tcp(port: number): () => Promise<StreamConnection> {
  return () =>
    new Promise((resolve, reject) => {
      const socket = connect({ host: "127.0.0.1", port });
      cleanups.push(() => {
        socket.destroy();
      });
      socket.once("error", reject);
      socket.once("connect", () => {
        resolve({
          stream: webStreams(socket),
          close: async () => {
            socket.destroy();
          },
        });
      });
    });
}

function connectTransport(
  port: number,
  request: Partial<Parameters<typeof createStreamWebSocketTransport>[1]> = {},
) {
  const transport = createStreamWebSocketTransport(tcp(port), {
    url: `ws://127.0.0.1:${port}/ws`,
    ...request,
  });
  cleanups.push(() => transport.close());
  return transport;
}

function opened(transport: DaemonTransport): Promise<void> {
  return new Promise((resolve) => transport.onOpen(resolve));
}

function closed(transport: DaemonTransport): Promise<unknown> {
  return new Promise((resolve) => transport.onClose(resolve));
}

function nextMessage(transport: DaemonTransport): Promise<{ data: unknown; isBinary: boolean }> {
  return new Promise((resolve) => {
    const stop = transport.onMessage((data, isBinary) => {
      stop();
      resolve({ data, isBinary });
    });
  });
}

describe("WebSocket over a byte stream", () => {
  it("upgrades with the client's headers and protocol, then carries text and binary both ways", async () => {
    const daemon = await startDaemon({
      handleProtocols: (protocols) => [...protocols][0] ?? false,
    });
    const transport = connectTransport(daemon.port, {
      headers: { Authorization: "Bearer secret" },
      protocols: ["paseo.bearer.secret"],
    });
    await opened(transport);
    const { socket, request } = await daemon.connection;
    expect(request.url).toBe("/ws");
    expect(request.headers.authorization).toBe("Bearer secret");
    expect(socket.protocol).toBe("paseo.bearer.secret");
    socket.on("message", (data, isBinary) => socket.send(data, { binary: isBinary }));

    const text = nextMessage(transport);
    await transport.send("hello");
    expect(await text).toEqual({ data: "hello", isBinary: false });

    // Over 65535 bytes, so the frame carries a 64-bit length.
    const large = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 31) % 251);
    const binary = nextMessage(transport);
    await transport.send(large);
    const echoed = await binary;
    expect(echoed.isBinary).toBe(true);
    expect(new Uint8Array(echoed.data as Uint8Array)).toEqual(large);
  });

  it("reassembles a fragmented message and answers pings", async () => {
    const daemon = await startDaemon();
    const transport = connectTransport(daemon.port);
    const message = nextMessage(transport);
    await opened(transport);
    const { socket } = await daemon.connection;

    socket.send("frag", { fin: false });
    socket.send("ment", { fin: true });
    expect(await message).toEqual({ data: "fragment", isBinary: false });

    const pong = new Promise<string>((resolve) =>
      socket.on("pong", (data) => resolve(String(data))),
    );
    socket.ping("are you there");
    expect(await pong).toBe("are you there");
  });

  it("reports the code and reason of a close from the daemon", async () => {
    const daemon = await startDaemon();
    const transport = connectTransport(daemon.port);
    const closing = closed(transport);
    await opened(transport);
    const { socket } = await daemon.connection;

    socket.close(4001, "Incorrect password");
    expect(await closing).toEqual({ code: 4001, reason: "Incorrect password", wasClean: true });
  });

  it("closes with the client's code and reason", async () => {
    const daemon = await startDaemon();
    const transport = connectTransport(daemon.port);
    await opened(transport);
    const { socket } = await daemon.connection;
    const received = new Promise<{ code: number; reason: string }>((resolve) => {
      socket.on("close", (code, reason) => resolve({ code, reason: String(reason) }));
    });
    const closing = closed(transport);

    transport.close(4100, "Going away");
    expect(await received).toEqual({ code: 4100, reason: "Going away" });
    expect(await closing).toMatchObject({ code: 4100, reason: "Going away" });
  });

  it("closes with the HTTP status when the daemon refuses the upgrade", async () => {
    const daemon = await startDaemon({
      verifyClient: (_info, done) => done(false, 403, "Invalid Host header"),
    });
    const transport = connectTransport(daemon.port);

    const failure = await closed(transport);
    expect(failure).toBeInstanceOf(WebSocketHandshakeError);
    expect(failure).toMatchObject({ status: 403 });
  });

  it("refuses an upgrade answered with the wrong accept key", async () => {
    const server = await listen(createServer(answerWithWrongAcceptKey));
    const transport = connectTransport((server.address() as AddressInfo).port);

    const failure = await closed(transport);
    expect(failure).toBeInstanceOf(WebSocketHandshakeError);
    expect(String(failure)).toContain("Sec-WebSocket-Accept");
  });

  it("reports an abnormal close when the stream ends without a close frame", async () => {
    const daemon = await startDaemon();
    const transport = connectTransport(daemon.port);
    const closing = closed(transport);
    await opened(transport);
    const { socket } = await daemon.connection;

    socket.terminate();
    expect(await closing).toMatchObject({ code: 1006, wasClean: false });
  });
});
