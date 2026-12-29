import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import pino from "pino";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  decodeNetworkTunnelFrame,
  encodeNetworkTunnelFrame,
  NetworkTunnelCloseReason,
  type DecodedNetworkTunnelFrame,
  type NetworkTunnelFrame,
} from "@getpaseo/protocol/network-tunnel";
import { initializeEnvironmentProxy } from "../../network/index.js";
import { TunnelSession, type TunnelSocketLike } from "./tunnel-session.js";

class InMemoryTunnelSocket implements TunnelSocketLike {
  readyState = 1;
  bufferedAmount = 0;
  readonly sentText: string[] = [];
  readonly sentFrames: DecodedNetworkTunnelFrame[] = [];
  readonly closes: Array<{ code?: number; reason?: string }> = [];
  private readonly emitter = new EventEmitter();
  private readonly frameWaiters: Array<{
    predicate: (frame: DecodedNetworkTunnelFrame) => boolean;
    resolve: (frame: DecodedNetworkTunnelFrame) => void;
  }> = [];

  send(data: string | Uint8Array | ArrayBuffer, callback?: (error?: Error) => void): void {
    if (typeof data === "string") {
      this.sentText.push(data);
    } else {
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
      const decoded = decodeNetworkTunnelFrame(bytes);
      this.sentFrames.push(decoded);
      for (let i = 0; i < this.frameWaiters.length; i += 1) {
        const waiter = this.frameWaiters[i]!;
        if (waiter.predicate(decoded)) {
          this.frameWaiters.splice(i, 1);
          waiter.resolve(decoded);
          break;
        }
      }
    }
    callback?.();
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closes.push({ code, reason });
    this.emitter.emit("close", code ?? 1000, reason ?? "");
  }

  terminate(): void {
    this.close(1006, "terminated");
  }

  on(event: "message" | "close" | "error", listener: (...args: unknown[]) => void): void {
    this.emitter.on(event, listener);
  }

  once(event: "close" | "error", listener: (...args: unknown[]) => void): void {
    this.emitter.once(event, listener);
  }

  receiveFrame(frame: NetworkTunnelFrame): void {
    const encoded = encodeNetworkTunnelFrame(frame);
    this.emitter.emit("message", Buffer.from(encoded), true);
  }

  waitForFrame(
    predicate: (frame: DecodedNetworkTunnelFrame) => boolean,
    timeoutMs = 5_000,
  ): Promise<DecodedNetworkTunnelFrame> {
    const existing = this.sentFrames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for tunnel frame"));
      }, timeoutMs);
      this.frameWaiters.push({
        predicate,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      });
    });
  }
}

const logger = pino({ level: "silent" });
const servers: Server[] = [];
const sessions: TunnelSession[] = [];

async function startTcpServer(onConnection: (socket: Socket) => void): Promise<{
  server: Server;
  port: number;
}> {
  const server = createServer({ allowHalfOpen: true }, onConnection);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return { server, port: (server.address() as AddressInfo).port };
}

function attachEchoOnEndHandler(socket: Duplex): void {
  const chunks: Buffer[] = [];
  socket.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
  socket.on("end", () => {
    const received = Buffer.concat(chunks).toString("utf8");
    socket.end(`echo:${received}`);
  });
}

function collectSentData(ws: InMemoryTunnelSocket): Buffer {
  return Buffer.concat(
    ws.sentFrames
      .filter((f): f is Extract<DecodedNetworkTunnelFrame, { type: "data" }> => f.type === "data")
      .map((f) => Buffer.from(f.data)),
  );
}

function waitForSentDataBytes(ws: InMemoryTunnelSocket, targetBytes: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(
      () => reject(new Error(`Timed out waiting for ${targetBytes} data bytes`)),
      3_000,
    );
    const check = setInterval(() => {
      if (collectSentData(ws).byteLength >= targetBytes) {
        clearInterval(check);
        clearTimeout(deadline);
        resolve();
      }
    }, 10);
  });
}

function waitForSocketClose(socket: Duplex): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once("close", () => resolve());
  });
}

function attachKeepOpenHandler(serverSockets: Socket[], socket: Socket): void {
  serverSockets.push(socket);
  holdOpen(socket);
}

function holdOpen(socket: Duplex): void {
  socket.resume();
  socket.once("end", () => socket.end());
}

function attachDrainAndCollect(socket: Socket, receivedChunks: Buffer[], onDone: () => void): void {
  socket.on("data", (chunk) => receivedChunks.push(Buffer.from(chunk)));
  socket.on("end", () => {
    socket.end();
    onDone();
  });
}

async function startProxiedSession(connectTimeoutMs = 1000, addresses = ["192.0.2.10"]) {
  const proxy = createHttpServer();
  servers.push(proxy);
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const original = getGlobalDispatcher();
  initializeEnvironmentProxy({
    HTTPS_PROXY: `http://user:p%40ss@127.0.0.1:${(proxy.address() as AddressInfo).port}`,
  });
  onTestFinished(async () => {
    const installed = getGlobalDispatcher();
    initializeEnvironmentProxy();
    await getGlobalDispatcher().close();
    setGlobalDispatcher(original);
    await installed.close();
  });

  const ws = new InMemoryTunnelSocket();
  const session = new TunnelSession({
    ws,
    principalId: "owner",
    logger,
    resolveHost: async () => addresses.map((address) => ({ address, family: 4 as const })),
    connectTimeoutMs,
  });
  sessions.push(session);
  return { proxy, ws, session };
}

afterEach(async () => {
  for (const session of sessions.splice(0)) {
    session.close();
  }
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

describe("TunnelSession binary TCP multiplexer", () => {
  it("tunnels port 443 through the environment proxy using the validated IP", async () => {
    const { proxy, ws } = await startProxiedSession();
    const targets: string[] = [];
    const credentials: string[] = [];
    proxy.on("connect", (request, socket) => {
      targets.push(request.url!);
      credentials.push(request.headers["proxy-authorization"]!);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\nready:");
      attachEchoOnEndHandler(socket);
    });
    ws.receiveFrame({ type: "open", streamId: 1, host: "example.test", port: 443 });
    const reply = await ws.waitForFrame(
      (frame) => frame.type === "opened" || frame.type === "close",
    );
    expect(targets).toEqual(["192.0.2.10:443"]);
    expect(credentials).toEqual([`Basic ${Buffer.from("user:p@ss").toString("base64")}`]);
    expect(reply.type).toBe("opened");
    ws.receiveFrame({ type: "data", streamId: 1, data: Buffer.from("hello") });
    ws.receiveFrame({ type: "half_close", streamId: 1 });
    await ws.waitForFrame((frame) => frame.type === "half_close");
    expect(collectSentData(ws).toString()).toBe("ready:echo:hello");
  });

  it("keeps IPv6 brackets and reports a proxy refusal without forwarding its details", async () => {
    const { proxy, ws } = await startProxiedSession();
    const targets: string[] = [];
    proxy.on("connect", (request, socket) => {
      targets.push(request.url!);
      socket.end("HTTP/1.1 407 private proxy message\r\n\r\n");
    });
    ws.receiveFrame({ type: "open", streamId: 1, host: "2001:db8::1", port: 443 });
    const reply = await ws.waitForFrame((frame) => frame.type === "close");
    expect(targets).toEqual(["[2001:db8::1]:443"]);
    expect(reply).toMatchObject({ message: "Proxy CONNECT returned HTTP 407" });
  });

  it("rejects the entire DNS answer before CONNECT if any address is blocked", async () => {
    const { proxy, ws } = await startProxiedSession(1000, ["192.0.2.10", "169.254.169.254"]);
    const targets: string[] = [];
    proxy.on("connect", (request, socket) => {
      targets.push(request.url!);
      socket.end();
    });
    ws.receiveFrame({ type: "open", streamId: 1, host: "example.test", port: 443 });
    const reply = await ws.waitForFrame((frame) => frame.type === "close");
    expect(reply).toMatchObject({ reason: NetworkTunnelCloseReason.PolicyDenied });
    expect(targets).toEqual([]);
  });

  it("tries other validated IPs without falling back to a direct connection after a proxy failure", async () => {
    const { proxy, ws } = await startProxiedSession(1000, [
      "192.0.2.10",
      "192.0.2.11",
      "127.0.0.2",
    ]);
    const targets: string[] = [];
    proxy.on("connect", (request, socket) => {
      targets.push(request.url!);
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    });
    ws.receiveFrame({ type: "open", streamId: 1, host: "example.test", port: 443 });
    const reply = await ws.waitForFrame(
      (frame) => frame.type === "close" || frame.type === "opened",
    );
    expect(targets).toEqual(["192.0.2.10:443", "192.0.2.11:443"]);
    expect(reply).toMatchObject({ message: "Proxy CONNECT returned HTTP 502" });
  });

  it("closes a pending CONNECT when the client cancels the stream", async () => {
    const { proxy, ws, session } = await startProxiedSession();
    const connecting = once(proxy, "connect");
    ws.receiveFrame({ type: "open", streamId: 1, host: "example.test", port: 443 });
    const [, socket] = await connecting;
    holdOpen(socket);
    ws.receiveFrame({ type: "close", streamId: 1, reason: NetworkTunnelCloseReason.Normal });
    await waitForSocketClose(socket);
    expect(session.activeStreamCount).toBe(0);
    expect(ws.sentFrames).toEqual([]);
  });

  it("applies the stream deadline while waiting for the CONNECT response", async () => {
    const { proxy, ws } = await startProxiedSession(150);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const connecting = once(proxy, "connect");
    ws.receiveFrame({
      type: "open",
      streamId: 1,
      host: "example.test",
      port: 443,
    });
    const [request, socket] = await connecting;
    holdOpen(socket);
    expect(request.url).toBe("192.0.2.10:443");
    vi.advanceTimersByTime(149);
    expect(ws.sentFrames).toEqual([]);
    vi.advanceTimersByTime(1);
    vi.useRealTimers();
    const reply = await ws.waitForFrame((frame) => frame.type === "close");
    expect(reply).toMatchObject({ reason: NetworkTunnelCloseReason.Timeout });
    await waitForSocketClose(socket);
  });

  it("sends tunnel_ready, relays bidirectional TCP data and half-close, and echoes pings", async () => {
    const { port } = await startTcpServer(attachEchoOnEndHandler);

    const ws = new InMemoryTunnelSocket();
    const session = new TunnelSession({
      ws,
      principalId: "owner",
      logger,
    });
    sessions.push(session);

    expect(ws.sentText).toHaveLength(1);
    expect(JSON.parse(ws.sentText[0]!)).toEqual({
      type: "tunnel_ready",
      maxFramePayloadBytes: 64 * 1024,
      initialStreamWindowBytes: 512 * 1024,
      initialConnectionWindowBytes: 4 * 1024 * 1024,
    });

    // Ping/Pong
    const nonce = new Uint8Array([1, 2, 3, 4]);
    ws.receiveFrame({ type: "ping", payload: nonce });
    const pong = await ws.waitForFrame((frame) => frame.type === "pong");
    expect(pong).toEqual({ type: "pong", payload: nonce, flags: 0 });

    // Open -> Data -> HalfClose -> response Data -> HalfClose
    ws.receiveFrame({ type: "open", streamId: 1, host: "127.0.0.1", port });
    const opened = await ws.waitForFrame(
      (frame) => frame.type === "opened" && frame.streamId === 1,
    );
    expect(opened.type === "opened" && opened.initialWindowBytes).toBe(512 * 1024);

    ws.receiveFrame({
      type: "data",
      streamId: 1,
      data: new TextEncoder().encode("hello half-close"),
    });
    ws.receiveFrame({ type: "half_close", streamId: 1 });

    await ws.waitForFrame((frame) => frame.type === "half_close" && frame.streamId === 1);
    expect(collectSentData(ws).toString("utf8")).toBe("echo:hello half-close");
  });

  it("enforces per-stream and connection credit windows with real TCP backpressure", async () => {
    const payloadSize = 24 * 1024;
    const expected = Buffer.alloc(payloadSize);
    for (let i = 0; i < payloadSize; i += 1) expected[i] = i % 251;

    const { port } = await startTcpServer((socket) => {
      socket.end(expected);
    });

    const ws = new InMemoryTunnelSocket();
    const session = new TunnelSession({
      ws,
      principalId: "owner",
      logger,
      maxFramePayloadBytes: 4 * 1024,
      initialStreamWindowBytes: 8 * 1024,
      initialConnectionWindowBytes: 8 * 1024,
    });
    sessions.push(session);

    ws.receiveFrame({ type: "open", streamId: 1, host: "127.0.0.1", port });
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 1);

    // Wait until the initial 8 KiB window is filled.
    await waitForSentDataBytes(ws, 8 * 1024);

    // Pause briefly to verify the daemon does NOT exceed the 8 KiB credit window.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(collectSentData(ws).byteLength).toBe(8 * 1024);
    expect(ws.sentFrames.some((f) => f.type === "half_close")).toBe(false);

    // Grant connection + stream credit to drain the rest of the 24 KiB payload.
    ws.receiveFrame({ type: "window_update", streamId: 0, creditBytes: 16 * 1024 });
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 16 * 1024 });

    await ws.waitForFrame((frame) => frame.type === "half_close" && frame.streamId === 1);
    expect(Buffer.compare(collectSentData(ws), expected)).toBe(0);
  });

  it("enforces concurrent stream cap and rejects blocked SSRF destinations", async () => {
    const serverSockets: Socket[] = [];
    const { port } = await startTcpServer((socket) => attachKeepOpenHandler(serverSockets, socket));

    const ws = new InMemoryTunnelSocket();
    const session = new TunnelSession({
      ws,
      principalId: "owner",
      logger,
      maxConcurrentStreams: 2,
    });
    sessions.push(session);

    // Blocked metadata IP
    ws.receiveFrame({ type: "open", streamId: 99, host: "169.254.169.254", port: 80 });
    const denied = await ws.waitForFrame(
      (frame) => frame.type === "close" && frame.streamId === 99,
    );
    expect(denied.type === "close" && denied.reason).toBe(NetworkTunnelCloseReason.PolicyDenied);

    // Fill 2 concurrent streams
    ws.receiveFrame({ type: "open", streamId: 1, host: "127.0.0.1", port });
    ws.receiveFrame({ type: "open", streamId: 2, host: "127.0.0.1", port });
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 1);
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 2);

    // 3rd stream exceeds cap
    ws.receiveFrame({ type: "open", streamId: 3, host: "127.0.0.1", port });
    const capped = await ws.waitForFrame((frame) => frame.type === "close" && frame.streamId === 3);
    expect(capped.type === "close" && capped.reason).toBe(
      NetworkTunnelCloseReason.StreamLimitExceeded,
    );

    // Closing the tunnel WS tears down all active upstream TCP sockets cleanly
    const allClosed = Promise.all(serverSockets.map(waitForSocketClose));
    ws.close(1000, "done");
    await allClosed;
    expect(session.activeStreamCount).toBe(0);
  });

  it("replenishes stream and connection receive windows as uploaded data drains to TCP", async () => {
    const receivedChunks: Buffer[] = [];
    let resolveDone!: () => void;
    const allReceived = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const { port } = await startTcpServer((socket) => {
      attachDrainAndCollect(socket, receivedChunks, resolveDone);
    });

    const ws = new InMemoryTunnelSocket();
    const session = new TunnelSession({
      ws,
      principalId: "owner",
      logger,
      maxFramePayloadBytes: 4 * 1024,
      initialStreamWindowBytes: 8 * 1024,
      initialConnectionWindowBytes: 8 * 1024,
    });
    sessions.push(session);

    ws.receiveFrame({ type: "open", streamId: 1, host: "127.0.0.1", port });
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 1);

    // Send 4 chunks of 4 KiB each (16 KiB total > 8 KiB initial window).
    const totalPayload = Buffer.alloc(16 * 1024);
    for (let i = 0; i < totalPayload.length; i += 1) totalPayload[i] = (i * 7) & 0xff;

    ws.receiveFrame({ type: "data", streamId: 1, data: totalPayload.subarray(0, 4 * 1024) });
    ws.receiveFrame({ type: "data", streamId: 1, data: totalPayload.subarray(4 * 1024, 8 * 1024) });

    // Daemon must replenish both stream and connection windows after draining.
    const streamUpdate = await ws.waitForFrame(
      (frame) => frame.type === "window_update" && frame.streamId === 1,
    );
    const connUpdate = await ws.waitForFrame(
      (frame) => frame.type === "window_update" && frame.streamId === 0,
    );
    expect(streamUpdate.type === "window_update" && streamUpdate.creditBytes).toBeGreaterThan(0);
    expect(connUpdate.type === "window_update" && connUpdate.creditBytes).toBeGreaterThan(0);

    ws.receiveFrame({
      type: "data",
      streamId: 1,
      data: totalPayload.subarray(8 * 1024, 12 * 1024),
    });
    ws.receiveFrame({
      type: "data",
      streamId: 1,
      data: totalPayload.subarray(12 * 1024, 16 * 1024),
    });
    ws.receiveFrame({ type: "half_close", streamId: 1 });

    await allReceived;
    expect(Buffer.compare(Buffer.concat(receivedChunks), totalPayload)).toBe(0);
  });

  it("closes an idle tunnel session and tears down active TCP sockets after liveness timeout", async () => {
    const serverSockets: Socket[] = [];
    const { port } = await startTcpServer((socket) => attachKeepOpenHandler(serverSockets, socket));

    const ws = new InMemoryTunnelSocket();
    const session = new TunnelSession({
      ws,
      principalId: "owner",
      logger,
      idleTimeoutMs: 80,
      idleCheckIntervalMs: 20,
    });
    sessions.push(session);

    ws.receiveFrame({ type: "open", streamId: 1, host: "127.0.0.1", port });
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 1);
    expect(session.activeStreamCount).toBe(1);

    // Keep alive briefly with a ping; session must stay open while pings arrive.
    await new Promise((r) => setTimeout(r, 45));
    ws.receiveFrame({ type: "ping" });
    await ws.waitForFrame((frame) => frame.type === "pong");
    expect(session.isClosed).toBe(false);

    // Stop sending frames -> session closes and tears down the upstream TCP socket.
    await waitForSocketClose(serverSockets[0]!);
    expect(session.isClosed).toBe(true);
    expect(session.activeStreamCount).toBe(0);
    expect(ws.closes.at(-1)).toMatchObject({ code: 1001 });
  });
});
