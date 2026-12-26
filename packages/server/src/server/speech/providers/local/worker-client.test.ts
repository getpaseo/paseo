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

  send(message: LocalSpeechWorkerRequest, callback: (error: Error | null) => void): boolean {
    this.sent.push(message);
    queueMicrotask(() => callback(null));
    return true;
  }

  disconnect(): void {
    this.disconnects++;
    this.connected = false;
  }

  kill(): boolean {
    this.kills++;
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

  kill(): boolean {
    return this.child.kill();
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

function createClient(options?: { idleTtlMs?: number }) {
  const workers: FakeLocalSpeechWorker[] = [];
  const client = new LocalSpeechWorkerClient({
    logger: pino({ level: "silent" }),
    config: {
      modelsDir: "/tmp/models",
      voiceSttModel: "parakeet-tdt-0.6b-v2-int8",
      dictationSttModel: "parakeet-tdt-0.6b-v2-int8",
      voiceTtsModel: "kokoro-en-v0_19",
    },
    requestTimeoutMs: 1000,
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

    session.commit();
    await waitForMicrotasks();
    expect(workers[0].sent[2]).toMatchObject({
      type: "session.commit",
      sessionId: createRequest.sessionId,
    });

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

describe("LocalSpeechWorkerClient request deadlines", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps requests queued behind slow work alive while the worker keeps answering", async () => {
    vi.useFakeTimers();
    const { client, workers } = createClient();
    const provider = new WorkerBackedSpeechToTextProvider(client, "dictationStt");
    const session = provider.createSession({ logger: pino({ level: "silent" }) });
    const errors: Error[] = [];
    (session as EventEmitter).on("error", (error: Error) => errors.push(error));

    const connect = session.connect();
    workers[0].respond(workers[0].sent[0], { requiredSampleRate: 16000 });
    await connect;

    // A replayed recording queues many segments at once.
    for (let i = 0; i < 4; i++) {
      session.appendPcm16(Buffer.alloc(320));
      session.commit();
    }
    await vi.advanceTimersByTimeAsync(0);
    const queued = workers[0].sent.slice(1);
    expect(queued).toHaveLength(8);

    // Each request takes 800 ms of a 1000 ms deadline, so the last one is answered
    // 6.4 s after it was sent.
    for (const request of queued) {
      await vi.advanceTimersByTimeAsync(800);
      workers[0].respond(request);
    }
    await vi.advanceTimersByTimeAsync(0);

    expect(errors).toEqual([]);
    client.shutdown();
  });

  it("still times out requests when the worker stops answering", async () => {
    vi.useFakeTimers();
    const { client } = createClient();

    const pending = client.transcribeVoice(Buffer.alloc(320), "pcm;rate=16000");
    const outcome = pending.then(
      () => null,
      (error: Error) => error,
    );
    await vi.advanceTimersByTimeAsync(1000);

    expect(await outcome).toEqual(
      new Error("Local speech worker request timed out: stt.transcribe"),
    );
    client.shutdown();
  });
});
