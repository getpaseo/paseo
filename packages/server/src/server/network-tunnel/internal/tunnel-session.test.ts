import { EventEmitter } from "node:events";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import pino from "pino";
import { afterEach, describe, expect, it } from "vitest";
import {
  decodeNetworkTunnelFrame,
  encodeNetworkTunnelFrame,
  NetworkTunnelCloseReason,
  type DecodedNetworkTunnelFrame,
  type NetworkTunnelFrame,
} from "@getpaseo/protocol/network-tunnel";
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

function attachEchoOnEndHandler(socket: Socket): void {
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

function waitForSocketClose(socket: Socket): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    socket.once("close", () => resolve());
  });
}

function attachKeepOpenHandler(serverSockets: Socket[], socket: Socket): void {
  serverSockets.push(socket);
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

  it("flushes large backlogged outbound chunks in order with cursor compaction and GC clearing", async () => {
    const serverSockets: Socket[] = [];
    const { port } = await startTcpServer((socket) => attachKeepOpenHandler(serverSockets, socket));

    const ws = new InMemoryTunnelSocket();
    const session = new TunnelSession({
      ws,
      principalId: "owner",
      logger,
      maxFramePayloadBytes: 64,
      initialStreamWindowBytes: 8,
      initialConnectionWindowBytes: 8,
    });
    sessions.push(session);

    ws.receiveFrame({ type: "open", streamId: 1, host: "127.0.0.1", port });
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 1);

    const internalStream = (
      session as unknown as {
        streams: Map<
          number,
          {
            socket: Socket;
            pendingOutboundChunks: Array<Uint8Array | undefined>;
            pendingOutboundHead: number;
            pendingOutboundBytes: number;
          }
        >;
      }
    ).streams.get(1)!;
    expect(internalStream).toBeDefined();

    // Exhaust the initial 8-byte window first so subsequent chunks queue up cleanly.
    const initialChunk = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    internalStream.socket.emit("data", initialChunk);
    expect(collectSentData(ws).byteLength).toBe(8);

    // Enqueue 200 distinct 8-byte chunks while credit is 0.
    const chunkCount = 200;
    const chunkSize = 8;
    const queuedChunks: Buffer[] = [];
    for (let i = 0; i < chunkCount; i += 1) {
      const buf = Buffer.alloc(chunkSize);
      buf.writeUInt32BE(i, 0);
      buf.writeUInt32BE(i ^ 0x5a5a5a5a, 4);
      queuedChunks.push(buf);
      internalStream.socket.emit("data", buf);
    }
    expect(internalStream.pendingOutboundChunks.length).toBe(chunkCount);
    expect(internalStream.pendingOutboundHead).toBe(0);
    expect(internalStream.pendingOutboundBytes).toBe(chunkCount * chunkSize);

    // Drain 64 chunks (< half of 200): cursor advances, consumed slots cleared for GC, no compaction yet.
    ws.receiveFrame({ type: "window_update", streamId: 0, creditBytes: 64 * chunkSize });
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 64 * chunkSize });
    expect(internalStream.pendingOutboundHead).toBe(64);
    expect(internalStream.pendingOutboundChunks.length).toBe(chunkCount);
    expect(internalStream.pendingOutboundChunks[0]).toBeUndefined();
    expect(internalStream.pendingOutboundChunks[63]).toBeUndefined();
    expect(internalStream.pendingOutboundChunks[64]).toBeDefined();
    expect(internalStream.pendingOutboundBytes).toBe((chunkCount - 64) * chunkSize);

    // Drain 40 more chunks (total 104 >= 64 and 104 * 2 >= 200): triggers compaction and resets head to 0.
    ws.receiveFrame({ type: "window_update", streamId: 0, creditBytes: 40 * chunkSize });
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 40 * chunkSize });
    expect(internalStream.pendingOutboundHead).toBe(0);
    expect(internalStream.pendingOutboundChunks.length).toBe(chunkCount - 104);
    expect(internalStream.pendingOutboundBytes).toBe((chunkCount - 104) * chunkSize);

    // Signal remote EOF while backlog remains; half_close must wait until all chunks drain.
    internalStream.socket.emit("end");
    expect(ws.sentFrames.some((f) => f.type === "half_close")).toBe(false);

    // Drain remaining 96 chunks.
    ws.receiveFrame({ type: "window_update", streamId: 0, creditBytes: 96 * chunkSize });
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 96 * chunkSize });

    expect(internalStream.pendingOutboundHead).toBe(0);
    expect(internalStream.pendingOutboundChunks.length).toBe(0);
    expect(internalStream.pendingOutboundBytes).toBe(0);
    expect(ws.sentFrames.some((f) => f.type === "half_close" && f.streamId === 1)).toBe(true);

    const expectedPayload = Buffer.concat([initialChunk, ...queuedChunks]);
    expect(Buffer.compare(collectSentData(ws), expectedPayload)).toBe(0);
  });

  it("splits oversized outbound chunks across frame payload caps and narrow window grants", async () => {
    const serverSockets: Socket[] = [];
    const { port } = await startTcpServer((socket) => attachKeepOpenHandler(serverSockets, socket));

    const ws = new InMemoryTunnelSocket();
    const session = new TunnelSession({
      ws,
      principalId: "owner",
      logger,
      maxFramePayloadBytes: 10,
      initialStreamWindowBytes: 6,
      initialConnectionWindowBytes: 11,
    });
    sessions.push(session);

    ws.receiveFrame({ type: "open", streamId: 1, host: "127.0.0.1", port });
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 1);

    const internalStream = (
      session as unknown as {
        streams: Map<
          number,
          {
            socket: Socket;
            pendingOutboundChunks: Array<Uint8Array | undefined>;
            pendingOutboundHead: number;
            pendingOutboundBytes: number;
          }
        >;
      }
    ).streams.get(1)!;

    // Queue 25-byte, 7-byte, and 13-byte chunks (45 bytes total).
    const chunkA = Buffer.from("0123456789abcdefghijklmno", "utf8"); // 25 bytes
    const chunkB = Buffer.from("PQRSTUV", "utf8"); // 7 bytes
    const chunkC = Buffer.from("wxyz012345678", "utf8"); // 13 bytes

    // Initial stream window is 6 (conn window 11): emits 6 bytes of chunkA, leaves 19 bytes at head 0.
    internalStream.socket.emit("data", chunkA);
    internalStream.socket.emit("data", chunkB);
    internalStream.socket.emit("data", chunkC);

    expect(internalStream.pendingOutboundHead).toBe(0);
    expect(internalStream.pendingOutboundBytes).toBe(39);

    // Grant 15 stream bytes -> conn window has 5 left, so emits 5 bytes (total 11 of chunkA).
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 15 });
    expect(internalStream.pendingOutboundHead).toBe(0);
    expect(internalStream.pendingOutboundBytes).toBe(34);

    // Grant 18 conn bytes -> stream window has 10 left (capped by maxFramePayloadBytes=10), emits 10 bytes (21 of chunkA).
    ws.receiveFrame({ type: "window_update", streamId: 0, creditBytes: 18 });
    expect(internalStream.pendingOutboundHead).toBe(0);
    expect(internalStream.pendingOutboundBytes).toBe(24);

    // Grant 8 stream bytes -> emits remaining 4 bytes of chunkA (advancing head to 1), then 4 bytes of chunkB.
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 8 });
    expect(internalStream.pendingOutboundHead).toBe(1);
    expect(internalStream.pendingOutboundChunks[0]).toBeUndefined();
    expect(internalStream.pendingOutboundBytes).toBe(16);

    // Grant generous credit to finish remaining 3 bytes of chunkB + 13 bytes of chunkC (split into 10 + 3).
    ws.receiveFrame({ type: "window_update", streamId: 0, creditBytes: 100 });
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 100 });

    expect(internalStream.pendingOutboundHead).toBe(0);
    expect(internalStream.pendingOutboundChunks.length).toBe(0);
    expect(internalStream.pendingOutboundBytes).toBe(0);

    const dataFrames = ws.sentFrames.filter(
      (f): f is Extract<DecodedNetworkTunnelFrame, { type: "data" }> => f.type === "data",
    );
    expect(dataFrames.map((f) => f.data.byteLength)).toEqual([6, 5, 10, 4, 4, 3, 10, 3]);
    expect(collectSentData(ws).toString("utf8")).toBe(
      "0123456789abcdefghijklmnoPQRSTUVwxyz012345678",
    );
  });

  it("clears queued outbound chunks and cursor on client close and TCP reset", async () => {
    const serverSockets: Socket[] = [];
    const { port } = await startTcpServer((socket) => attachKeepOpenHandler(serverSockets, socket));

    const ws = new InMemoryTunnelSocket();
    const session = new TunnelSession({
      ws,
      principalId: "owner",
      logger,
      maxFramePayloadBytes: 32,
      initialStreamWindowBytes: 4,
      initialConnectionWindowBytes: 4,
    });
    sessions.push(session);

    interface InternalStream {
      socket: Socket;
      pendingOutboundChunks: Array<Uint8Array | undefined>;
      pendingOutboundHead: number;
      pendingOutboundBytes: number;
    }
    const streamsMap = (session as unknown as { streams: Map<number, InternalStream> }).streams;

    // Stream 1: client close while backlog is partially consumed.
    ws.receiveFrame({ type: "open", streamId: 1, host: "127.0.0.1", port });
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 1);
    const stream1 = streamsMap.get(1)!;
    for (let i = 0; i < 80; i += 1) {
      stream1.socket.emit("data", Buffer.from([i, i + 1, i + 2, i + 3]));
    }
    ws.receiveFrame({ type: "window_update", streamId: 0, creditBytes: 40 });
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 40 });
    expect(stream1.pendingOutboundHead).toBe(10);
    expect(stream1.pendingOutboundBytes).toBeGreaterThan(0);

    const framesBeforeClose = ws.sentFrames.length;
    ws.receiveFrame({
      type: "close",
      streamId: 1,
      reason: NetworkTunnelCloseReason.Normal,
    });
    await waitForSocketClose(serverSockets[0]!);
    expect(stream1.pendingOutboundChunks.length).toBe(0);
    expect(stream1.pendingOutboundHead).toBe(0);
    expect(stream1.pendingOutboundBytes).toBe(0);
    expect(session.activeStreamCount).toBe(0);

    // Late window updates must not emit any frames for closed stream 1.
    ws.receiveFrame({ type: "window_update", streamId: 0, creditBytes: 1024 });
    ws.receiveFrame({ type: "window_update", streamId: 1, creditBytes: 1024 });
    expect(ws.sentFrames.length).toBe(framesBeforeClose);

    // Stream 2: TCP ECONNRESET while backlog is queued.
    ws.receiveFrame({ type: "open", streamId: 2, host: "127.0.0.1", port });
    await ws.waitForFrame((frame) => frame.type === "opened" && frame.streamId === 2);
    const stream2 = streamsMap.get(2)!;
    for (let i = 0; i < 50; i += 1) {
      stream2.socket.emit("data", Buffer.from([1, 2, 3, 4]));
    }
    expect(stream2.pendingOutboundBytes).toBeGreaterThan(0);

    const resetError = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    stream2.socket.emit("error", resetError);

    const resetClose = await ws.waitForFrame(
      (frame) => frame.type === "close" && frame.streamId === 2,
    );
    expect(resetClose.type === "close" && resetClose.reason).toBe(NetworkTunnelCloseReason.Reset);
    expect(stream2.pendingOutboundChunks.length).toBe(0);
    expect(stream2.pendingOutboundHead).toBe(0);
    expect(stream2.pendingOutboundBytes).toBe(0);
    expect(session.activeStreamCount).toBe(0);
  });
});
