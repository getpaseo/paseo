import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isPlatform } from "../test-utils/platform.js";
import {
  attachFramedSocket,
  encodeFrame,
  FrameDecoder,
  LEGACY_V8_FRAME_CODEC,
  NEUTRAL_FRAME_CODEC,
  TerminalWorkerFrameError,
} from "./terminal-worker-frames.js";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import {
  connectTerminalWorker,
  probeTerminalWorkerSocket,
  TerminalWorkerConnectError,
  type TerminalWorkerConnection,
} from "./terminal-worker-client.js";
import { launchTerminalWorker } from "./terminal-worker-launch.js";
import { terminalWorkerRecordPath } from "./terminal-worker-record.js";
import { attachLegacyV8Socket, trackWireFrameTags } from "./test-utils/worker-frame-fixture.js";

const temporaryDirs: string[] = [];

afterEach(() => {
  for (const dir of temporaryDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function handleLegacyWorkerSocket(socket: Socket): void {
  attachLegacyV8Socket(socket, (value, firstByte, send) => {
    // Prove the client emitted raw node:v8 bytes (0xFF prefix).
    expect(firstByte).toBe(0xff);
    const msg = value as { type: string; requestId?: string };
    if (msg.type === "hello") {
      send({ type: "helloAck", pid: 9999, protocolVersion: 8 });
    } else if (msg.type === "replayTerminal") {
      send({
        type: "terminalReplay",
        requestId: msg.requestId,
        event: { type: "data", data: new Uint8Array([0x41, 0x42, 0x43]) },
      });
      send({ type: "response", requestId: msg.requestId, ok: true, result: null });
    }
  });
}

function attachNeutralWorkerSocket(socket: Socket, wireTags: number[]): void {
  trackWireFrameTags(socket, wireTags);
  const framed = attachFramedSocket(
    socket,
    (value) => {
      const msg = value as { type: string; requestId?: string };
      if (msg.type === "hello") {
        framed.send({ type: "helloAck", pid: 10010, protocolVersion: 10 });
      } else if (msg.type === "replayTerminal") {
        framed.send({
          type: "terminalReplay",
          requestId: msg.requestId,
          event: { type: "data", data: new Uint8Array([0x1b, 0x5b, 0x48]) },
        });
        framed.send({ type: "response", requestId: msg.requestId, ok: true, result: null });
      }
    },
    NEUTRAL_FRAME_CODEC,
  );
}

describe("terminal worker frames", () => {
  it("decodes frames split across chunks and several frames in one chunk", () => {
    const first = encodeFrame({ type: "a", nested: { k: 1 } });
    const second = encodeFrame({ type: "b" });
    const joined = Buffer.concat([first, second]);
    const decoder = new FrameDecoder();
    expect(decoder.push(joined.subarray(0, 3))).toEqual([]);
    expect(decoder.push(joined.subarray(3, first.length + 2))).toEqual([
      { type: "a", nested: { k: 1 } },
    ]);
    expect(decoder.push(joined.subarray(first.length + 2))).toEqual([{ type: "b" }]);
  });

  it("rejects a frame header announcing an oversized payload", () => {
    const header = Buffer.alloc(4);
    header.writeUInt32BE(0xffffffff, 0);
    expect(() => new FrameDecoder().push(header)).toThrow(TerminalWorkerFrameError);
  });

  it("connects to a legacy v8-framed worker socket when protocolVersion <= 9", async () => {
    const server = createServer(handleLegacyWorkerSocket);
    const dir = mkdtempSync(path.join(tmpdir(), "tw-legacy-sock-"));
    temporaryDirs.push(dir);
    const sockPath = isPlatform("win32")
      ? `\\\\.\\pipe\\paseo-tw-legacy-${randomUUID()}`
      : path.join(dir, "legacy.sock");
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    let connection: TerminalWorkerConnection | null = null;
    try {
      connection = await connectTerminalWorker({
        socketPath: sockPath,
        secret: "legacy-secret",
        protocolVersion: 8,
      });
      expect(connection.workerPid).toBe(9999);
      expect(connection.protocolVersion).toBe(8);
      const received: unknown[] = [];
      connection.on("message", (message) => received.push(message));
      const connected = connection;
      await new Promise<void>((resolve, reject) => {
        connected.send({ type: "replayTerminal", requestId: "req-1", terminalId: "t1" }, (error) =>
          error ? reject(error) : resolve(),
        );
      });
      await waitUntil(() => received.length === 2, 5_000);
      expect(received[0]).toEqual({
        type: "terminalReplay",
        requestId: "req-1",
        event: { type: "data", data: new Uint8Array([0x41, 0x42, 0x43]) },
      });
    } finally {
      connection?.disconnect();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("connects to a v10 neutral-framed worker socket without emitting v8 wire bytes", async () => {
    const wireTags: number[] = [];
    const server = createServer((socket) => attachNeutralWorkerSocket(socket, wireTags));
    const dir = mkdtempSync(path.join(tmpdir(), "tw-neutral-sock-"));
    temporaryDirs.push(dir);
    const sockPath = isPlatform("win32")
      ? `\\\\.\\pipe\\paseo-tw-neutral-${randomUUID()}`
      : path.join(dir, "neutral.sock");
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    let connection: TerminalWorkerConnection | null = null;
    try {
      connection = await connectTerminalWorker({
        socketPath: sockPath,
        secret: "neutral-secret",
        protocolVersion: 10,
      });
      expect(connection.workerPid).toBe(10010);
      expect(connection.protocolVersion).toBe(10);
      const received: unknown[] = [];
      connection.on("message", (message) => received.push(message));
      const connected = connection;
      await new Promise<void>((resolve, reject) => {
        connected.send({ type: "replayTerminal", requestId: "req-2", terminalId: "t1" }, (error) =>
          error ? reject(error) : resolve(),
        );
      });
      await waitUntil(() => received.length === 2, 5_000);
      expect(received[0]).toEqual({
        type: "terminalReplay",
        requestId: "req-2",
        event: { type: "data", data: new Uint8Array([0x1b, 0x5b, 0x48]) },
      });
      expect(wireTags).toEqual([0x01, 0x01]);
      expect(LEGACY_V8_FRAME_CODEC.kind).toBe("v8");
    } finally {
      connection?.disconnect();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("terminal worker authentication", () => {
  it("closes a connection with the wrong secret and accepts the record's secret", async () => {
    const paseoHome = mkdtempSync(path.join(tmpdir(), "tw-auth-"));
    temporaryDirs.push(paseoHome);
    const { record, recordPath } = await launchTerminalWorker({
      paseoHome,
      paseoVersion: "0.0.0-test",
    });
    expect(recordPath).toBe(terminalWorkerRecordPath(paseoHome, record.pid));
    if (!isPlatform("win32")) {
      expect(statSync(recordPath).mode & 0o777).toBe(0o600);
      expect(statSync(record.socketPath).mode & 0o777).toBe(0o600);
    }

    await expect(
      connectTerminalWorker({
        socketPath: record.socketPath,
        secret: "wrong-secret",
        protocolVersion: record.protocolVersion,
      }),
    ).rejects.toBeInstanceOf(TerminalWorkerConnectError);

    const connection = await connectTerminalWorker({
      socketPath: record.socketPath,
      secret: record.secret,
      protocolVersion: record.protocolVersion,
    });
    expect(connection.workerPid).toBe(record.pid);
    // With no terminals, a worker whose controller leaves exits and removes its record.
    connection.disconnect();
    await waitUntil(() => !existsSync(recordPath), 10_000);
  });
});

it("bounds a stalled framed writer to one chunk and resumes in order", async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test address");
  const accepted = new Promise<import("node:net").Socket>((resolve) =>
    server.once("connection", resolve),
  );
  const reader = createConnection(address.port, "127.0.0.1");
  reader.pause();
  const writer = await accepted;
  const framed = attachFramedSocket(writer, () => {});
  let completed = 0;
  let peakQueuedBytes = 0;
  const received: number[] = [];
  attachFramedSocket(reader, (value) => {
    const msg = value as { requestId: string };
    received.push(Number(msg.requestId));
  });
  const sending = (async () => {
    for (let index = 0; index < 512; index++) {
      const pending = framed.sendAndWait({
        type: "terminalReplay",
        requestId: String(index),
        event: { type: "data", data: new Uint8Array(64 * 1024) },
      });
      peakQueuedBytes = Math.max(peakQueuedBytes, writer.writableLength);
      await pending;
      completed++;
    }
  })();
  try {
    await waitUntil(() => writer.writableLength > 0, 10000);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(completed).toBeLessThan(512);
    expect(peakQueuedBytes).toBeLessThan(65 * 1024);
    reader.resume();
    await sending;
    await waitUntil(() => received.length === 512, 10000);
    expect(received).toEqual(Array.from({ length: 512 }, (_, index) => index));
    expect(writer.destroyed).toBe(false);
  } finally {
    reader.destroy();
    writer.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// The probe decides whether a live pid named by an unidentifiable worker record is still the
// worker. A refused answer retires the record, so it must hold for a Windows named pipe too.
describe("terminal worker socket probe", () => {
  function socketPath(): string {
    if (isPlatform("win32")) return `\\\\.\\pipe\\paseo-tw-probe-${randomUUID()}`;
    const directory = mkdtempSync(path.join(tmpdir(), "tw-probe-"));
    temporaryDirs.push(directory);
    return path.join(directory, "w.sock");
  }

  async function serve(at: string): Promise<Server> {
    const server = createServer((socket) => socket.on("error", () => {}));
    await new Promise<void>((resolve) => server.listen(at, resolve));
    return server;
  }

  it("answers accepting while a worker serves the socket", async () => {
    const at = socketPath();
    const server = await serve(at);
    try {
      expect(await probeTerminalWorkerSocket(at)).toBe("accepting");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("answers refused for a socket nobody ever served", async () => {
    expect(await probeTerminalWorkerSocket(socketPath())).toBe("refused");
  });

  it("answers refused once the worker that served the socket closed it", async () => {
    const at = socketPath();
    const server = await serve(at);
    await new Promise((resolve) => server.close(resolve));
    expect(await probeTerminalWorkerSocket(at)).toBe("refused");
  });
});
