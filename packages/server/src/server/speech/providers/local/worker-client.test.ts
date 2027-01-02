import { EventEmitter } from "node:events";
import { once } from "node:events";
import { fork, type ChildProcess, type ForkOptions } from "node:child_process";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  forkLocalSpeechWorker,
  LocalSpeechWorkerClient,
  WorkerBackedSpeechToTextProvider,
  WorkerBackedTextToSpeechProvider,
  WorkerBackedTurnDetectionProvider,
} from "./worker-client.js";
import type {
  LocalSpeechWorkerRequest,
  LocalSpeechWorkerToParentMessage,
} from "./worker-protocol.js";
import { bufferToWorkerBytes, workerBytesToBuffer } from "./worker-bytes.js";

class FakeLocalSpeechWorker extends EventEmitter {
  public connected = true;
  public killed = false;
  public pid = 12345;
  public readonly stderr = new EventEmitter() as NodeJS.ReadableStream;
  public readonly sent: LocalSpeechWorkerRequest[] = [];
  public disconnects = 0;
  public kills = 0;
  public lastKillSignal: NodeJS.Signals | number | undefined;

  send(message: LocalSpeechWorkerRequest, callback: (error: Error | null) => void): boolean {
    this.sent.push(message);
    queueMicrotask(() => callback(null));
    return true;
  }

  disconnect(): void {
    this.disconnects++;
    this.connected = false;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills++;
    this.lastKillSignal = signal;
    this.killed = true;
    this.connected = false;
    return true;
  }

  respond(request: LocalSpeechWorkerRequest, result?: unknown): void {
    this.emit("message", {
      type: "response",
      requestId: request.requestId,
      ok: true,
      result,
    } satisfies LocalSpeechWorkerToParentMessage);
  }

  emitWorkerMessage(message: LocalSpeechWorkerToParentMessage): void {
    this.emit("message", message);
  }
}

class PausedIpcWorker {
  private readonly child: ChildProcess;

  constructor() {
    this.child = fork(
      fileURLToPath(new URL("./test-fixtures/paused-ipc-worker.cjs", import.meta.url)),
      [],
      { serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"] },
    );
  }

  get connected(): boolean {
    return this.child.connected;
  }

  get killed(): boolean {
    return this.child.killed;
  }

  send(message: LocalSpeechWorkerRequest, callback: (error: Error | null) => void): boolean {
    return this.child.send(message, (error) => callback(error ?? null));
  }

  disconnect(): void {
    this.child.disconnect();
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    return this.child.kill(signal);
  }

  on(event: "message", listener: (message: LocalSpeechWorkerToParentMessage) => void): this;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(
    event: "message" | "close",
    listener:
      | ((message: LocalSpeechWorkerToParentMessage) => void)
      | ((code: number | null, signal: NodeJS.Signals | null) => void),
  ): this {
    this.child.on(event, listener as (...args: unknown[]) => void);
    return this;
  }
}

function createClient(options?: { idleTtlMs?: number; requestTimeoutMs?: number }) {
  const workers: FakeLocalSpeechWorker[] = [];
  const client = new LocalSpeechWorkerClient({
    logger: pino({ level: "silent" }),
    config: {
      modelsDir: "/tmp/models",
      voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
      dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
      voiceTtsModel: "kokoro-en-v0_19",
    },
    ...(options && "requestTimeoutMs" in options
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : { requestTimeoutMs: 1000 }),
    idleTtlMs: options?.idleTtlMs ?? 1000,
    forkWorker: () => {
      const worker = new FakeLocalSpeechWorker();
      workers.push(worker);
      return worker;
    },
  });
  return { client, workers };
}

function createCapturingLogger(): { logger: pino.Logger; records: Array<Record<string, unknown>> } {
  const records: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level: "trace" },
    {
      write(line: string) {
        records.push(JSON.parse(line) as Record<string, unknown>);
      },
    },
  );
  return { logger, records };
}

async function waitForMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("LocalSpeechWorkerClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not spawn the worker until first local speech use", () => {
    const { workers } = createClient();

    expect(workers).toHaveLength(0);
  });

  it("forks the local speech worker with windowsHide enabled", async () => {
    const observedOptions: Array<ForkOptions | undefined> = [];
    const workers: FakeLocalSpeechWorker[] = [];
    const client = new LocalSpeechWorkerClient({
      logger: pino({ level: "silent" }),
      config: {
        modelsDir: "/tmp/models",
        voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
        dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
        voiceTtsModel: "kokoro-en-v0_19",
      },
      forkWorker: () =>
        forkLocalSpeechWorker((_modulePath, _args, options) => {
          observedOptions.push(options);
          const worker = new FakeLocalSpeechWorker();
          workers.push(worker);
          return worker as unknown as ChildProcess;
        }),
    });

    const pending = client.synthesizeSpeech("hello");
    expect(observedOptions).toEqual([
      expect.objectContaining({
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        windowsHide: true,
      }),
    ]);
    workers[0].respond(workers[0].sent[0], {
      audio: bufferToWorkerBytes(Buffer.from([1])),
      format: "pcm;rate=24000",
    });
    await pending;
    client.shutdown();
  });

  it("sends TTS requests through the worker and returns the audio stream", async () => {
    const { client, workers } = createClient();
    const provider = new WorkerBackedTextToSpeechProvider(client);

    const pending = provider.synthesizeSpeech("hello");
    expect(workers).toHaveLength(1);
    const request = workers[0].sent[0];
    expect(request).toMatchObject({
      type: "tts.synthesize",
      text: "hello",
      config: {
        modelsDir: "/tmp/models",
        voiceTtsModel: "kokoro-en-v0_19",
      },
    });

    workers[0].respond(request, {
      audio: bufferToWorkerBytes(Buffer.from([1, 2, 3, 4])),
      format: "pcm;rate=24000",
    });

    const result = await pending;
    const chunks: Buffer[] = [];
    for await (const chunk of result.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(result.format).toBe("pcm;rate=24000");
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4]));
  });

  it("closes a late-resolving remote STT session if closed while connecting", async () => {
    const { client, workers } = createClient();
    const provider = new WorkerBackedSpeechToTextProvider(client, "dictationStt");
    const session = provider.createSession({ logger: pino({ level: "silent" }) });

    const connect = session.connect();
    const createRequest = workers[0].sent[0];
    expect(createRequest).toMatchObject({ type: "session.create", kind: "dictationStt" });

    session.close();
    expect(workers[0].sent).toHaveLength(1);

    workers[0].respond(createRequest, { requiredSampleRate: 16000 });
    await connect;
    await waitForMicrotasks();

    expect(workers[0].sent[1]).toMatchObject({
      type: "session.close",
      sessionId: createRequest.sessionId,
    });
  });

  it("closes a late-resolving remote VAD session if closed while connecting and lets the idle worker exit", async () => {
    vi.useFakeTimers();
    const { client, workers } = createClient({ idleTtlMs: 1000 });
    try {
      const provider = new WorkerBackedTurnDetectionProvider(client);
      const session = provider.createSession({ logger: pino({ level: "silent" }) });

      const connect = session.connect();
      const createRequest = workers[0].sent[0];
      expect(createRequest).toMatchObject({ type: "session.create", kind: "vad" });

      session.close();
      session.close();
      expect(workers[0].sent).toHaveLength(1);

      workers[0].respond(createRequest, { requiredSampleRate: 16000 });
      await connect;

      expect(workers[0].sent).toHaveLength(2);
      expect(workers[0].sent[1]).toMatchObject({
        type: "session.close",
        sessionId: createRequest.sessionId,
      });

      // Repeated close() and connect() after close are no-ops.
      session.close();
      await session.connect();
      expect(workers[0].sent).toHaveLength(2);

      workers[0].respond(workers[0].sent[1]);
      await vi.advanceTimersByTimeAsync(999);
      expect(workers[0].kills).toBe(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(workers[0].kills).toBe(1);
    } finally {
      client.shutdown();
    }
  });

  it("ignores connect after close and tears down cleanly if connect fails after close", async () => {
    vi.useFakeTimers();
    const { client, workers } = createClient({ idleTtlMs: 1000 });
    try {
      const provider = new WorkerBackedTurnDetectionProvider(client);

      const preClosed = provider.createSession({ logger: pino({ level: "silent" }) });
      preClosed.close();
      const preClosedConnect = preClosed.connect();
      preClosedConnect.catch(() => {});
      expect(workers).toHaveLength(0);
      await preClosedConnect;

      const session = provider.createSession({ logger: pino({ level: "silent" }) });
      const connect = session.connect();
      const createRequest = workers[0].sent[0];
      expect(createRequest).toMatchObject({ type: "session.create", kind: "vad" });

      session.close();
      workers[0].emitWorkerMessage({
        type: "response",
        requestId: createRequest.requestId,
        ok: false,
        error: "VAD init failed",
      });
      await expect(connect).rejects.toThrow("VAD init failed");
      expect(workers[0].sent).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(workers[0].kills).toBe(1);
    } finally {
      client.shutdown();
    }
  });

  it("forwards STT session audio and transcript events through IPC", async () => {
    const { client, workers } = createClient();
    const provider = new WorkerBackedSpeechToTextProvider(client, "voiceStt");
    const session = provider.createSession({ logger: pino({ level: "silent" }) });

    const transcriptPromise = once(session as EventEmitter, "transcript");
    const committedPromise = once(session as EventEmitter, "committed");

    const connect = session.connect();
    const createRequest = workers[0].sent[0];
    expect(createRequest).toMatchObject({ type: "session.create", kind: "voiceStt" });
    workers[0].respond(createRequest, { requiredSampleRate: 16000 });
    await connect;

    session.appendPcm16(Buffer.from([9, 8, 7, 6]));
    await waitForMicrotasks();
    const appendRequest = workers[0].sent[1];
    expect(appendRequest).toMatchObject({
      type: "session.append",
      sessionId: createRequest.sessionId,
    });
    if (appendRequest.type !== "session.append") {
      throw new Error("Expected session.append request");
    }
    expect(Buffer.from(appendRequest.audio)).toEqual(Buffer.from([9, 8, 7, 6]));
    expect(workerBytesToBuffer(appendRequest.audio).byteOffset).toBe(0);
    workers[0].respond(appendRequest);

    session.commit();
    await waitForMicrotasks();
    expect(workers[0].sent[2]).toMatchObject({
      type: "session.commit",
      sessionId: createRequest.sessionId,
    });
    workers[0].respond(workers[0].sent[2]);

    workers[0].emitWorkerMessage({
      type: "session.committed",
      sessionId: createRequest.sessionId,
      payload: { segmentId: "seg-1", previousSegmentId: null },
    });
    workers[0].emitWorkerMessage({
      type: "session.transcript",
      sessionId: createRequest.sessionId,
      payload: { segmentId: "seg-1", transcript: "hello", isFinal: true },
    });

    await expect(committedPromise).resolves.toEqual([
      { segmentId: "seg-1", previousSegmentId: null },
    ]);
    await expect(transcriptPromise).resolves.toEqual([
      { segmentId: "seg-1", transcript: "hello", isFinal: true },
    ]);
  });

  it("does not surface real IPC backpressure when replaying native-sized dictation frames", async () => {
    const workers: PausedIpcWorker[] = [];
    const client = new LocalSpeechWorkerClient({
      logger: pino({ level: "silent" }),
      config: {
        modelsDir: "/tmp/models",
        voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
        dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
        voiceTtsModel: "kokoro-en-v0_19",
      },
      requestTimeoutMs: 30_000,
      idleTtlMs: 30_000,
      forkWorker: () => {
        const worker = new PausedIpcWorker();
        workers.push(worker);
        return worker;
      },
    });
    const provider = new WorkerBackedSpeechToTextProvider(client, "dictationStt");
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    let observedError: Error | null = null;
    (session as EventEmitter).on("error", (error: Error) => {
      observedError = error;
    });

    try {
      await session.connect();
      const nativeFrame = Buffer.alloc(1024, 1);

      for (let seq = 0; seq < 480; seq += 1) {
        session.appendPcm16(nativeFrame);
      }
      session.commit();
      await waitForMicrotasks();

      expect(observedError?.message).not.toBe("Local speech worker IPC channel is not writable");
    } finally {
      client.shutdown();
      for (const worker of workers) {
        worker.kill();
      }
    }
  });

  it("logs worker exit details and includes actionable context in the surfaced error", async () => {
    const { logger, records } = createCapturingLogger();
    const workers: FakeLocalSpeechWorker[] = [];
    const client = new LocalSpeechWorkerClient({
      logger,
      config: {
        modelsDir: "/tmp/models",
        voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
        dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
        voiceTtsModel: "kokoro-en-v0_19",
      },
      forkWorker: () => {
        const worker = new FakeLocalSpeechWorker();
        workers.push(worker);
        return worker;
      },
    });
    const provider = new WorkerBackedSpeechToTextProvider(client, "dictationStt");
    const session = provider.createSession({ logger: pino({ level: "silent" }) });

    const connect = session.connect();
    workers[0].emit("exit", null, "SIGABRT");
    workers[0].stderr.emit("data", "dyld: Library not loaded: libsherpa-onnx-c-api.dylib");
    workers[0].emit("close", null, "SIGABRT");

    await expect(connect).rejects.toThrow(
      "Local speech worker exited (signal SIGABRT) while handling session.create (dictationStt). Last stderr: dyld: Library not loaded: libsherpa-onnx-c-api.dylib",
    );
    const exitRecord = records.find((record) => record.msg === "Local speech worker exited");
    expect(exitRecord).toMatchObject({
      workerPid: 12345,
      signal: "SIGABRT",
      stderrTail: "dyld: Library not loaded: libsherpa-onnx-c-api.dylib",
      pendingRequests: [expect.objectContaining({ type: "session.create", kind: "dictationStt" })],
    });
  });

  it.each([
    ["linux", "daemon.log"],
    ["win32", "daemon.log"],
    ["darwin", "daemon.log and macOS DiagnosticReports"],
  ])("suggests crash logs available on %s when stderr is empty", async (platform, logs) => {
    const original = process.platform;
    const { client, workers } = createClient();
    try {
      const pending = client.synthesizeSpeech("hello");
      Object.defineProperty(process, "platform", { value: platform });
      workers[0].emit("close", null, "SIGKILL");
      await expect(pending).rejects.toThrow("Check " + logs + " for Paseo Voice crash details.");
    } finally {
      Object.defineProperty(process, "platform", { value: original });
      client.shutdown();
    }
  });

  it("does not log intentional shutdowns as worker crashes", async () => {
    const { logger, records } = createCapturingLogger();
    const workers: FakeLocalSpeechWorker[] = [];
    const client = new LocalSpeechWorkerClient({
      logger,
      config: {
        modelsDir: "/tmp/models",
        voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
        dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
        voiceTtsModel: "kokoro-en-v0_19",
      },
      forkWorker: () => {
        const worker = new FakeLocalSpeechWorker();
        workers.push(worker);
        return worker;
      },
    });

    const synthesize = client.synthesizeSpeech("hello");
    workers[0].respond(workers[0].sent[0], {
      audio: bufferToWorkerBytes(Buffer.from([1])),
      format: "pcm;rate=24000",
    });
    await synthesize;

    client.shutdown();
    workers[0].emit("close", null, "SIGTERM");

    expect(records.find((record) => record.msg === "Local speech worker exited")).toBeUndefined();
    expect(
      records.find((record) => record.msg === "Local speech worker closed after shutdown"),
    ).toMatchObject({
      workerPid: 12345,
      signal: "SIGTERM",
    });
  });

  it("forwards VAD session events through the shared worker", async () => {
    const { client, workers } = createClient();
    const provider = new WorkerBackedTurnDetectionProvider(client);
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    const startedPromise = once(session as EventEmitter, "speech_started");
    const stoppedPromise = once(session as EventEmitter, "speech_stopped");

    const connect = session.connect();
    const createRequest = workers[0].sent[0];
    expect(createRequest).toMatchObject({ type: "session.create", kind: "vad" });
    workers[0].respond(createRequest, { requiredSampleRate: 16000 });
    await connect;

    workers[0].emitWorkerMessage({
      type: "session.speech_started",
      sessionId: createRequest.sessionId,
    });
    workers[0].emitWorkerMessage({
      type: "session.speech_stopped",
      sessionId: createRequest.sessionId,
    });

    await expect(startedPromise).resolves.toEqual([]);
    await expect(stoppedPromise).resolves.toEqual([]);
  });

  it("kills an idle worker and respawns on later use", async () => {
    const { client, workers } = createClient({ idleTtlMs: 5 });

    const first = client.synthesizeSpeech("first");
    workers[0].respond(workers[0].sent[0], {
      audio: bufferToWorkerBytes(Buffer.from([1])),
      format: "pcm;rate=24000",
    });
    await first;

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(workers[0].kills).toBe(1);

    const second = client.synthesizeSpeech("second");
    expect(workers).toHaveLength(2);
    workers[1].respond(workers[1].sent[0], {
      audio: bufferToWorkerBytes(Buffer.from([2])),
      format: "pcm;rate=24000",
    });
    await second;
  });
});

describe("LocalSpeechWorkerClient (serial dispatch, coalescing, purge, and timeout recovery)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("dispatches strictly 1 IPC request at a time, coalesces adjacent queued appends per session, and starts timeouts on dispatch", async () => {
    vi.useFakeTimers();
    const { client, workers } = createClient({ requestTimeoutMs: undefined, idleTtlMs: 60_000 });
    const emitter = new EventEmitter();
    const errors: Error[] = [];
    emitter.on("error", (err: Error) => errors.push(err));

    // session.create gets a 60s default timeout
    const createPromise = client.createSession("dictationStt", emitter);
    expect(workers).toHaveLength(1);
    expect(workers[0].sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(workers[0].kills).toBe(0);
    workers[0].respond(workers[0].sent[0], { requiredSampleRate: 16000 });
    const { sessionId } = await createPromise;

    // Pipeline 40 segments: each has 3 distinguishable 5s appends (= 15s = 480_000 bytes) + 1 commit
    const chunkBytes = 16000 * 2 * 5;
    const makeTaggedChunk = (seg: number, part: number): Buffer => {
      const buf = Buffer.alloc(chunkBytes, (seg * 3 + part + 1) & 0xff);
      buf.writeUInt16LE(seg, 0);
      buf.writeUInt16LE(part, 2);
      buf.writeUInt16LE(seg, chunkBytes - 4);
      buf.writeUInt16LE(part, chunkBytes - 2);
      return buf;
    };
    const expectTaggedSlice = (
      payload: Buffer,
      sliceIndex: number,
      seg: number,
      part: number,
    ): void => {
      const offset = sliceIndex * chunkBytes;
      expect(payload.readUInt16LE(offset)).toBe(seg);
      expect(payload.readUInt16LE(offset + 2)).toBe(part);
      expect(payload.readUInt16LE(offset + chunkBytes - 4)).toBe(seg);
      expect(payload.readUInt16LE(offset + chunkBytes - 2)).toBe(part);
      expect(payload[offset + 4]).toBe((seg * 3 + part + 1) & 0xff);
    };

    for (let seg = 0; seg < 40; seg += 1) {
      client.appendSessionAudio(sessionId, makeTaggedChunk(seg, 0));
      client.appendSessionAudio(sessionId, makeTaggedChunk(seg, 1));
      client.appendSessionAudio(sessionId, makeTaggedChunk(seg, 2));
      client.commitSession(sessionId);
    }

    // Only the very first append should be dispatched immediately; the rest sit in the FIFO queue.
    expect(workers[0].sent).toHaveLength(2);
    const firstAppend = workers[0].sent[1];
    expect(firstAppend).toMatchObject({ type: "session.append", sessionId });
    if (firstAppend.type !== "session.append") {
      throw new Error("Expected initial session.append");
    }
    expect(firstAppend.audio.byteLength).toBe(chunkBytes);
    expectTaggedSlice(Buffer.from(firstAppend.audio), 0, 0, 0);

    // Respond to append #1 -> next dispatched should be the coalesced parts (1, 2) for seg 0 in exact order!
    workers[0].respond(firstAppend);
    expect(workers[0].sent).toHaveLength(3);
    const coalescedFirstSeg = workers[0].sent[2];
    expect(coalescedFirstSeg).toMatchObject({ type: "session.append", sessionId });
    if (coalescedFirstSeg.type !== "session.append") {
      throw new Error("Expected coalesced session.append");
    }
    expect(coalescedFirstSeg.audio.byteLength).toBe(chunkBytes * 2);
    const firstSegBuf = Buffer.from(coalescedFirstSeg.audio);
    expectTaggedSlice(firstSegBuf, 0, 0, 1);
    expectTaggedSlice(firstSegBuf, 1, 0, 2);

    // Respond to coalesced append -> commit for seg 0 dispatches with 30s + 15*2s = 60s timeout
    workers[0].respond(coalescedFirstSeg);
    expect(workers[0].sent).toHaveLength(4);
    expect(workers[0].sent[3]).toMatchObject({ type: "session.commit", sessionId });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(workers[0].kills).toBe(0);
    expect(errors).toEqual([]);
    workers[0].respond(workers[0].sent[3]);

    // Drain remaining 39 segments; each should have 1 coalesced 15s append with parts (0, 1, 2) in exact order + 1 commit
    // and simulate 5s decode per commit (= 195s total, well past 30s/60s from enqueue time!)
    for (let seg = 1; seg < 40; seg += 1) {
      const appendMsg = workers[0].sent.at(-1)!;
      expect(appendMsg).toMatchObject({ type: "session.append", sessionId });
      if (appendMsg.type !== "session.append") {
        throw new Error("Expected coalesced 15s session.append");
      }
      expect(appendMsg.audio.byteLength).toBe(chunkBytes * 3);
      const segBuf = Buffer.from(appendMsg.audio);
      expectTaggedSlice(segBuf, 0, seg, 0);
      expectTaggedSlice(segBuf, 1, seg, 1);
      expectTaggedSlice(segBuf, 2, seg, 2);
      workers[0].respond(appendMsg);

      const commitMsg = workers[0].sent.at(-1)!;
      expect(commitMsg).toMatchObject({ type: "session.commit", sessionId });
      await vi.advanceTimersByTimeAsync(5_000);
      workers[0].respond(commitMsg);
    }

    // Total IPC messages: 1 create + (2 appends + 1 commit for seg 0) + 39 * (1 coalesced append + 1 commit) = 82
    expect(workers[0].sent).toHaveLength(1 + 3 + 39 * 2);
    expect(errors).toEqual([]);
    expect(workers[0].kills).toBe(0);
    client.shutdown();
  });

  it("does not coalesce adjacent session.append requests across different sessions", async () => {
    const { client, workers } = createClient();
    const s1Promise = client.createSession("dictationStt", new EventEmitter());
    workers[0].respond(workers[0].sent[0], { requiredSampleRate: 16000 });
    const { sessionId: s1 } = await s1Promise;

    const s2Promise = client.createSession("voiceStt", new EventEmitter());
    workers[0].respond(workers[0].sent[1], { requiredSampleRate: 16000 });
    const { sessionId: s2 } = await s2Promise;

    // Dispatch first append on s1 to hold the single in-flight slot
    client.appendSessionAudio(s1, Buffer.from([1, 2]));
    // Queue interleaved appends: s1, s2, s1 -> must NOT coalesce across s2
    client.appendSessionAudio(s1, Buffer.from([3, 4]));
    client.appendSessionAudio(s2, Buffer.from([5, 6]));
    client.appendSessionAudio(s1, Buffer.from([7, 8]));

    expect(workers[0].sent).toHaveLength(3);
    workers[0].respond(workers[0].sent[2]);
    expect(workers[0].sent[3]).toMatchObject({ type: "session.append", sessionId: s1 });
    expect(
      Buffer.from(
        (workers[0].sent[3] as Extract<LocalSpeechWorkerRequest, { type: "session.append" }>).audio,
      ),
    ).toEqual(Buffer.from([3, 4]));

    workers[0].respond(workers[0].sent[3]);
    expect(workers[0].sent[4]).toMatchObject({ type: "session.append", sessionId: s2 });

    workers[0].respond(workers[0].sent[4]);
    expect(workers[0].sent[5]).toMatchObject({ type: "session.append", sessionId: s1 });
    expect(
      Buffer.from(
        (workers[0].sent[5] as Extract<LocalSpeechWorkerRequest, { type: "session.append" }>).audio,
      ),
    ).toEqual(Buffer.from([7, 8]));
    workers[0].respond(workers[0].sent[5]);
    client.shutdown();
  });

  it("scales stt.transcribe dispatch-time timeout by audio duration", async () => {
    vi.useFakeTimers();
    const { client, workers } = createClient({ requestTimeoutMs: undefined, idleTtlMs: 60_000 });

    // 15 seconds of 16kHz PCM16 -> 30_000 + 15 * 2_000 = 60_000ms timeout
    const fifteenSecondsPcm16 = Buffer.alloc(16000 * 2 * 15, 1);
    const transcribePromise = client.transcribeVoice(
      fifteenSecondsPcm16,
      "audio/pcm;rate=16000;bits=16",
    );
    const transcribeError = transcribePromise.then(
      () => null,
      (err: Error) => err,
    );

    await vi.advanceTimersByTimeAsync(59_999);
    expect(workers[0].kills).toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    const error = await transcribeError;
    expect(error?.message).toBe("Local speech worker request timed out: stt.transcribe");
    expect(workers[0].kills).toBe(1);
    expect(workers[0].lastKillSignal).toBe("SIGKILL");
    client.shutdown();
  });

  it("purges unsent queued requests for a session immediately on closeSession without affecting other sessions", async () => {
    const { client, workers } = createClient();
    const emitterA = new EventEmitter();
    const errorsA: Error[] = [];
    emitterA.on("error", (err: Error) => errorsA.push(err));

    const sAPromise = client.createSession("dictationStt", emitterA);
    workers[0].respond(workers[0].sent[0], { requiredSampleRate: 16000 });
    const { sessionId: sessionA } = await sAPromise;

    const sBPromise = client.createSession("voiceStt", new EventEmitter());
    workers[0].respond(workers[0].sent[1], { requiredSampleRate: 16000 });
    const { sessionId: sessionB } = await sBPromise;

    // Hold the single in-flight slot with one commit on session A
    client.commitSession(sessionA);
    expect(workers[0].sent).toHaveLength(3);

    // Queue many follow-up requests for session A and one for session B
    for (let i = 0; i < 10; i += 1) {
      client.appendSessionAudio(sessionA, Buffer.alloc(3200, 1));
      client.commitSession(sessionA);
    }
    client.clearSession(sessionA);
    client.flushSession(sessionA);
    client.resetSession(sessionA);
    client.appendSessionAudio(sessionB, Buffer.from([42, 43]));

    // Close session A -> all unsent session A requests must be purged immediately
    client.closeSession(sessionA);

    // Complete the single in-flight commit for session A
    workers[0].respond(workers[0].sent[2]);

    // Next dispatched message must be session B's append, then session A's close
    expect(workers[0].sent).toHaveLength(4);
    expect(workers[0].sent[3]).toMatchObject({ type: "session.append", sessionId: sessionB });
    workers[0].respond(workers[0].sent[3]);

    expect(workers[0].sent).toHaveLength(5);
    expect(workers[0].sent[4]).toMatchObject({ type: "session.close", sessionId: sessionA });
    workers[0].respond(workers[0].sent[4]);

    await waitForMicrotasks();
    expect(workers[0].sent).toHaveLength(5);
    expect(errorsA).toEqual([]);
    client.shutdown();
  });

  it("kills and detaches a wedged worker on dispatched timeout, rejects queued work, and spawns a fresh worker on retry", async () => {
    vi.useFakeTimers();
    const { client, workers } = createClient({ requestTimeoutMs: undefined, idleTtlMs: 60_000 });
    const emitterA = new EventEmitter();
    const errorsA: Error[] = [];
    emitterA.on("error", (err: Error) => errorsA.push(err));

    const createA = client.createSession("dictationStt", emitterA);
    workers[0].respond(workers[0].sent[0], { requiredSampleRate: 16000 });
    const { sessionId: sessionA } = await createA;

    // Append 1s of audio (16000 * 2 = 32000 bytes) -> commit timeout is 30_000 + 2_000 = 32_000ms
    client.appendSessionAudio(sessionA, Buffer.alloc(32_000, 1));
    workers[0].respond(workers[0].sent[1]);

    // Dispatch commit (wedged) and enqueue another request behind it
    client.commitSession(sessionA);
    const queuedTts = client.synthesizeSpeech("queued behind wedged commit");
    const queuedTtsError = queuedTts.then(
      () => null,
      (err: Error) => err,
    );

    await vi.advanceTimersByTimeAsync(31_999);
    expect(workers[0].kills).toBe(0);
    expect(errorsA).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(workers[0].kills).toBe(1);
    expect(workers[0].lastKillSignal).toBe("SIGKILL");
    expect(errorsA).toHaveLength(1);
    expect(errorsA[0]?.message).toBe("Local speech worker request timed out: session.commit");

    const ttsErr = await queuedTtsError;
    expect(ttsErr?.message).toBe("Local speech worker request timed out: session.commit");

    // Closing the dead session does not fork a new worker
    client.closeSession(sessionA);
    expect(workers).toHaveLength(1);

    // Next session spawns a fresh worker cleanly; a late close from the old worker
    // arriving while createB is in flight must not disturb the replacement worker
    const emitterB = new EventEmitter();
    const createB = client.createSession("dictationStt", emitterB);
    expect(workers).toHaveLength(2);
    workers[0].emit("close", null, "SIGKILL");
    workers[1].respond(workers[1].sent[0], { requiredSampleRate: 16000 });
    const { sessionId: sessionB } = await createB;
    expect(sessionB).not.toBe(sessionA);

    client.shutdown();
  });
});
