import { describe, expect, expectTypeOf, it } from "vitest";
import {
  DaemonClient,
  DaemonConnectionError,
  DictationStreamError,
} from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  DictationTranscriptionTransport,
  LocalAudioRecording,
  type DictationClock,
  type DictationTimerHandle,
  type DictationTransportClient,
  type TransportState,
} from "@/dictation";

const PCM_FORMAT = "audio/pcm;rate=16000;bits=16";

interface ScheduledTimer {
  id: number;
  fireAt: number;
  delayMs: number;
  callback: () => void;
  cancelled: boolean;
}

class FakeClock implements DictationClock {
  now = 0;
  private nextId = 1;
  private readonly timers: ScheduledTimer[] = [];
  readonly scheduledDelays: number[] = [];

  setTimeout(callback: () => void, delayMs: number): DictationTimerHandle {
    const timer: ScheduledTimer = {
      id: this.nextId++,
      fireAt: this.now + delayMs,
      delayMs,
      callback,
      cancelled: false,
    };
    this.timers.push(timer);
    if (delayMs > 0) {
      this.scheduledDelays.push(delayMs);
    }
    return {
      cancel: () => {
        timer.cancelled = true;
      },
    };
  }

  pendingCount(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }

  pendingNonZeroDelays(): number[] {
    return this.timers
      .filter((timer) => !timer.cancelled && timer.delayMs > 0)
      .map((t) => t.delayMs);
  }

  async advanceBy(ms: number): Promise<void> {
    const target = this.now + ms;
    while (true) {
      await flushMicrotasks();
      const next = this.timers
        .filter((timer) => !timer.cancelled && timer.fireAt <= target)
        .sort((a, b) => a.fireAt - b.fireAt || a.id - b.id)[0];
      if (!next) {
        break;
      }
      next.cancelled = true;
      this.now = next.fireAt;
      next.callback();
    }
    this.now = target;
    await flushMicrotasks();
  }

  async flushZeroDelayTimers(): Promise<void> {
    await this.advanceBy(0);
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RecordedStart {
  dictationId: string;
  format: string;
  timeoutMs?: number;
}

interface RecordedChunk {
  dictationId: string;
  seq: number;
  audio: string;
  format: string;
}

interface RecordedFinish {
  dictationId: string;
  finalSeq: number;
}

class FakeDictationClient implements DictationTransportClient {
  private connected = true;
  autoAck = true;

  readonly starts: RecordedStart[] = [];
  readonly chunks: RecordedChunk[] = [];
  readonly finishes: RecordedFinish[] = [];
  readonly cancels: string[] = [];

  startHandler: (
    dictationId: string,
    format: string,
    options?: { timeoutMs?: number },
  ) => Promise<void> = async () => undefined;

  chunkHandler: (dictationId: string, seq: number, audio: string, format: string) => Promise<void> =
    async (dictationId, seq) => {
      if (this.autoAck) {
        this.emitAck(dictationId, seq);
      }
    };

  finishHandler: (
    dictationId: string,
    finalSeq: number,
  ) => Promise<{ dictationId: string; text: string }> = async (dictationId) => ({
    dictationId,
    text: "transcribed text",
  });

  private readonly rawListeners = new Set<(message: SessionOutboundMessage) => void>();
  private readonly connectionListeners = new Set<(status: { status: string }) => void>();

  get isConnected(): boolean {
    return this.connected;
  }

  get rawListenerCount(): number {
    return this.rawListeners.size;
  }

  get connectionListenerCount(): number {
    return this.connectionListeners.size;
  }

  setConnected(next: boolean): void {
    this.connected = next;
    const status = { status: next ? "connected" : "disconnected" };
    for (const listener of Array.from(this.connectionListeners)) {
      listener(status);
    }
  }

  startDictationStream(
    dictationId: string,
    format: string,
    options?: { timeoutMs?: number },
  ): Promise<void> {
    this.starts.push({ dictationId, format, timeoutMs: options?.timeoutMs });
    return this.startHandler(dictationId, format, options);
  }

  sendDictationStreamChunk(
    dictationId: string,
    seq: number,
    audio: string,
    format: string,
  ): Promise<void> {
    this.chunks.push({ dictationId, seq, audio, format });
    return this.chunkHandler(dictationId, seq, audio, format);
  }

  finishDictationStream(
    dictationId: string,
    finalSeq: number,
  ): Promise<{ dictationId: string; text: string }> {
    this.finishes.push({ dictationId, finalSeq });
    return this.finishHandler(dictationId, finalSeq);
  }

  cancelDictationStream(dictationId: string): void {
    this.cancels.push(dictationId);
  }

  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void {
    this.rawListeners.add(handler);
    return () => {
      this.rawListeners.delete(handler);
    };
  }

  subscribeConnectionStatus(listener: (status: { status: string }) => void): () => void {
    this.connectionListeners.add(listener);
    listener({ status: this.connected ? "connected" : "disconnected" });
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  emitAck(dictationId: string, ackSeq: number): void {
    const message: SessionOutboundMessage = {
      type: "dictation_stream_ack",
      payload: { dictationId, ackSeq },
    };
    for (const listener of Array.from(this.rawListeners)) {
      listener(message);
    }
  }

  emitPartial(dictationId: string, text: string): void {
    const message: SessionOutboundMessage = {
      type: "dictation_stream_partial",
      payload: { dictationId, text },
    };
    for (const listener of Array.from(this.rawListeners)) {
      listener(message);
    }
  }

  emitStreamError(input: {
    dictationId: string;
    error: string;
    retryable: boolean;
    reasonCode?: string;
    missingModelIds?: string[];
  }): void {
    const message: SessionOutboundMessage = {
      type: "dictation_stream_error",
      payload: input,
    };
    for (const listener of Array.from(this.rawListeners)) {
      listener(message);
    }
  }
}

function makeChunk(seed: number): Uint8Array {
  return new Uint8Array([seed & 0xff, (seed + 1) & 0xff, (seed + 2) & 0xff, (seed + 3) & 0xff]);
}

function createHarness(options?: {
  connected?: boolean;
  random?: () => number;
  startTimeoutMs?: number;
  drainIdleTimeoutMs?: number;
  onPartialTranscript?: (text: string) => void;
}) {
  const clock = new FakeClock();
  const client = new FakeDictationClient();
  if (options?.connected === false) {
    client.setConnected(false);
  }
  const recording = new LocalAudioRecording(PCM_FORMAT);
  let idCounter = 0;
  const states: TransportState[] = [];
  const transport = new DictationTranscriptionTransport({
    client,
    clock,
    random: options?.random ?? (() => 0),
    startTimeoutMs: options?.startTimeoutMs,
    drainIdleTimeoutMs: options?.drainIdleTimeoutMs,
    createDictationId: () => `dict-${++idCounter}`,
    onPartialTranscript: options?.onPartialTranscript,
  });
  transport.subscribe((state) => {
    states.push(state);
  });
  return { clock, client, recording, transport, states };
}

describe("DictationTranscriptionTransport", () => {
  it("streams chunks encoded on demand and completes with trimmed transcript on confirm", async () => {
    const { client, recording, transport, states } = createHarness();
    recording.start();
    transport.attach(recording.asReader());
    await flushMicrotasks();

    expect(client.starts).toEqual([
      { dictationId: "dict-1", format: PCM_FORMAT, timeoutMs: 15_000 },
    ]);
    expect(transport.getState()).toEqual({ kind: "streaming" });

    const c0 = makeChunk(1);
    const c1 = makeChunk(2);
    recording.append(c0);
    recording.append(c1);
    await flushMicrotasks();

    expect(client.chunks).toEqual([
      {
        dictationId: "dict-1",
        seq: 0,
        audio: Buffer.from(c0).toString("base64"),
        format: PCM_FORMAT,
      },
      {
        dictationId: "dict-1",
        seq: 1,
        audio: Buffer.from(c1).toString("base64"),
        format: PCM_FORMAT,
      },
    ]);

    client.finishHandler = async (dictationId) => ({ dictationId, text: "  hello world  " });
    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(client.finishes).toEqual([{ dictationId: "dict-1", finalSeq: 1 }]);
    expect(transport.getState()).toEqual({ kind: "completed", text: "hello world" });
    expect(states.map((state) => state.kind)).toEqual([
      "starting",
      "streaming",
      "finalizing",
      "completed",
    ]);
    // Transport never mutates or clears local recording
    expect(recording.getChunkCount()).toBe(2);
    expect(recording.isSealed()).toBe(true);
  });

  it("retries 3 times with exponential backoff (1s, 2s, 4s + jitter) on start timeout while local recording keeps buffering", async () => {
    const { clock, client, recording, transport, states } = createHarness({
      random: () => 0.5,
    });
    client.startHandler = async () => {
      throw new DictationStreamError("Timeout waiting for message (15000ms)", {
        retryable: true,
        reasonCode: "DAEMON_REQUEST_TIMEOUT",
      });
    };

    recording.start();
    recording.append(makeChunk(1));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "Timeout waiting for message (15000ms)",
    });
    expect(recording.getPhase()).toBe("recording");

    // Local recording continues buffering uninterrupted during backoff
    recording.append(makeChunk(2));
    await clock.advanceBy(1_125);
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 2,
      maxAttempts: 3,
      reason: "Timeout waiting for message (15000ms)",
    });

    recording.append(makeChunk(3));
    await clock.advanceBy(2_250);
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 3,
      maxAttempts: 3,
      reason: "Timeout waiting for message (15000ms)",
    });

    recording.append(makeChunk(4));
    await clock.advanceBy(4_500);
    expect(transport.getState()).toEqual({
      kind: "paused_after_retries",
      reason: "Timeout waiting for message (15000ms)",
      retryable: true,
    });

    expect(clock.scheduledDelays).toEqual([1_125, 2_250, 4_500]);
    expect(client.starts.map((start) => start.dictationId)).toEqual([
      "dict-1",
      "dict-2",
      "dict-3",
      "dict-4",
    ]);
    expect(recording.getPhase()).toBe("recording");
    expect(recording.getChunkCount()).toBe(4);
    expect(states[0]).toEqual({ kind: "starting" });
  });

  it("ignores a stale start timeout racing Confirm and succeeds with a fresh retry budget", async () => {
    const { clock, client, recording, transport } = createHarness();
    const hungStart = createDeferred<void>();
    let startCalls = 0;

    client.startHandler = async () => {
      startCalls += 1;
      if (startCalls === 1) {
        return hungStart.promise;
      }
      if (startCalls === 2) {
        throw new DictationStreamError("transient start hiccup", { retryable: true });
      }
    };
    client.finishHandler = async (dictationId) => ({ dictationId, text: "preserved speech" });

    recording.start();
    recording.append(makeChunk(10));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "starting" });

    // Confirm while dict-1 start is still hanging
    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    // dict-2 fails -> enters retry 1/3 under the fresh confirm budget
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "transient start hiccup",
    });

    // Stale dict-1 start timeout fires late — must NOT reset to idle or clobber retry
    hungStart.reject(
      new DictationStreamError("Timeout waiting for message (15000ms)", {
        retryable: true,
        reasonCode: "DAEMON_REQUEST_TIMEOUT",
      }),
    );
    await flushMicrotasks();

    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "transient start hiccup",
    });
    expect(recording.getChunkCount()).toBe(1);

    await clock.advanceBy(1_000);

    expect(transport.getState()).toEqual({ kind: "completed", text: "preserved speech" });
    expect(client.finishes).toEqual([{ dictationId: "dict-3", finalSeq: 0 }]);
    expect(client.chunks.filter((chunk) => chunk.dictationId === "dict-3")).toHaveLength(1);
  });

  it("retries mid-stream chunk send rejection with backoff and replays all chunks from seq 0 on a new stream", async () => {
    const { clock, client, recording, transport } = createHarness();
    let failedBurst = false;
    client.chunkHandler = async (dictationId, seq) => {
      if (dictationId === "dict-1" && seq >= 1) {
        failedBurst = true;
        throw new Error("chunk write failed");
      }
      client.emitAck(dictationId, seq);
    };

    recording.start();
    transport.attach(recording.asReader());
    await flushMicrotasks();

    const c0 = makeChunk(1);
    const c1 = makeChunk(2);
    const c2 = makeChunk(3);
    recording.append(c0);
    recording.append(c1);
    recording.append(c2);
    await flushMicrotasks();

    expect(failedBurst).toBe(true);
    // Both chunk 1 and chunk 2 rejected in the same burst, but only attempt 1 is burned
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "chunk write failed",
    });
    expect(clock.scheduledDelays).toEqual([1_000]);

    await clock.advanceBy(1_000);

    expect(transport.getState()).toEqual({ kind: "streaming" });
    const replayed = client.chunks.filter((chunk) => chunk.dictationId === "dict-2");
    expect(replayed.map((chunk) => [chunk.seq, chunk.audio])).toEqual([
      [0, Buffer.from(c0).toString("base64")],
      [1, Buffer.from(c1).toString("base64")],
      [2, Buffer.from(c2).toString("base64")],
    ]);
  });

  it("retries retryable server dictation_stream_error mid-stream and replays from seq 0", async () => {
    const { clock, client, recording, transport } = createHarness();

    recording.start();
    recording.append(makeChunk(1));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "streaming" });

    client.emitStreamError({
      dictationId: "dict-1",
      error: "STT backend restarted",
      retryable: true,
    });
    await flushMicrotasks();

    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "STT backend restarted",
    });

    recording.append(makeChunk(2));
    await clock.advanceBy(1_000);

    expect(transport.getState()).toEqual({ kind: "streaming" });
    const replayed = client.chunks.filter((chunk) => chunk.dictationId === "dict-2");
    expect(replayed.map((chunk) => chunk.seq)).toEqual([0, 1]);
  });

  it("does not burn retries on non-retryable DictationStreamError while recording or after confirm", async () => {
    const { clock, client, recording, transport } = createHarness();
    client.startHandler = async () => {
      throw new DictationStreamError("Speech models are missing", {
        retryable: false,
        reasonCode: "SPEECH_MODELS_MISSING",
        missingModelIds: ["sherpa-en"],
      });
    };

    recording.start();
    recording.append(makeChunk(1));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    expect(transport.getState()).toEqual({
      kind: "paused_after_retries",
      reason: "Speech models are missing",
      retryable: false,
    });
    expect(clock.pendingCount()).toBe(0);
    expect(client.starts).toHaveLength(1);

    // Reconnect must NOT auto-retry a non-retryable failure
    client.setConnected(false);
    client.setConnected(true);
    await flushMicrotasks();
    expect(client.starts).toHaveLength(1);
    expect(transport.getState()).toEqual({
      kind: "paused_after_retries",
      reason: "Speech models are missing",
      retryable: false,
    });

    // Confirming with the same non-retryable error goes straight to failed without burning retries
    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(transport.getState()).toEqual({
      kind: "failed",
      reason: "Speech models are missing",
      retryable: false,
    });
    expect(clock.pendingCount()).toBe(0);
    expect(client.starts).toHaveLength(2);
    expect(recording.hasBufferedAudio()).toBe(true);
  });

  it("waits in waiting_for_connection for offline start and offline confirm without burning retries, then auto-finalizes on reconnect", async () => {
    const { clock, client, recording, transport } = createHarness({ connected: false });

    recording.start();
    transport.attach(recording.asReader());
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "waiting_for_connection" });
    expect(client.starts).toHaveLength(0);
    expect(clock.pendingCount()).toBe(0);

    recording.append(makeChunk(1));
    recording.append(makeChunk(2));
    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "waiting_for_connection" });
    expect(client.starts).toHaveLength(0);
    expect(clock.pendingCount()).toBe(0);

    client.finishHandler = async (dictationId) => ({ dictationId, text: "offline speech" });
    client.setConnected(true);
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "completed", text: "offline speech" });
    expect(client.starts.map((start) => start.dictationId)).toEqual(["dict-1"]);
    expect(client.chunks.map((chunk) => chunk.seq)).toEqual([0, 1]);
    expect(client.finishes).toEqual([{ dictationId: "dict-1", finalSeq: 1 }]);
  });

  it("handles disconnect errors without burning retries and recovers paused_after_retries on reconnect", async () => {
    const { clock, client, recording, transport } = createHarness();
    let failStarts = true;
    client.startHandler = async () => {
      if (failStarts) {
        throw new DictationStreamError("temporary overload", { retryable: true });
      }
    };

    recording.start();
    recording.append(makeChunk(1));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    // Exhaust 3 retries while recording
    await clock.advanceBy(1_000);
    await clock.advanceBy(2_000);
    await clock.advanceBy(4_000);
    expect(transport.getState()).toEqual({
      kind: "paused_after_retries",
      reason: "temporary overload",
      retryable: true,
    });

    // Reconnect resets retry budget and auto-resumes streaming
    failStarts = false;
    client.setConnected(false);
    client.setConnected(true);
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "streaming" });
    expect(client.chunks.filter((chunk) => chunk.dictationId === "dict-5")).toHaveLength(1);

    // Mid-stream disconnect error moves to waiting_for_connection without burning retries
    client.chunkHandler = async () => {
      throw new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST");
    };
    recording.append(makeChunk(2));
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "waiting_for_connection" });
    expect(clock.pendingCount()).toBe(0);
  });

  it("gives a fresh retry budget on Confirm after recording exhaustion, enters failed on confirm exhaustion, and succeeds on manual Retry", async () => {
    const { clock, client, recording, transport } = createHarness();
    let mode: "fail-start" | "fail-finish" | "succeed" = "fail-start";

    client.startHandler = async () => {
      if (mode === "fail-start") {
        throw new DictationStreamError("daemon busy", { retryable: true });
      }
    };
    client.finishHandler = async (dictationId) => {
      if (mode === "fail-finish") {
        throw new DictationStreamError("finalization failed", { retryable: true });
      }
      return { dictationId, text: "finally worked" };
    };

    recording.start();
    recording.append(makeChunk(1));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    // Exhaust 3 retries while recording (attempts 1..3)
    await clock.advanceBy(1_000);
    await clock.advanceBy(2_000);
    await clock.advanceBy(4_000);
    expect(transport.getState()).toEqual({
      kind: "paused_after_retries",
      reason: "daemon busy",
      retryable: true,
    });
    expect(client.starts).toHaveLength(4);

    // Confirm grants fresh attempt + 3 retries (4 total attempts on finish failure)
    mode = "fail-finish";
    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "finalization failed",
    });

    await clock.advanceBy(1_000);
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 2,
      maxAttempts: 3,
      reason: "finalization failed",
    });

    await clock.advanceBy(2_000);
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 3,
      maxAttempts: 3,
      reason: "finalization failed",
    });

    await clock.advanceBy(4_000);
    expect(transport.getState()).toEqual({
      kind: "failed",
      reason: "finalization failed",
      retryable: true,
    });
    expect(recording.hasBufferedAudio()).toBe(true);

    // Manual Retry grants another fresh budget and succeeds
    mode = "succeed";
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "completed", text: "finally worked" });
  });

  it("enters empty(no-transcript) on blank transcript while preserving audio for manual Retry", async () => {
    const { client, recording, transport } = createHarness();
    let finishCalls = 0;
    client.finishHandler = async (dictationId) => {
      finishCalls += 1;
      return { dictationId, text: finishCalls === 1 ? "   \n\t  " : "recovered text" };
    };

    recording.start();
    recording.append(makeChunk(1));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "empty", reason: "no-transcript" });
    expect(recording.hasBufferedAudio()).toBe(true);

    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "completed", text: "recovered text" });
  });

  it("enters empty(no-audio) when confirming with zero recorded chunks", async () => {
    const { client, recording, transport } = createHarness();

    recording.start();
    transport.attach(recording.asReader());
    await flushMicrotasks();

    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "empty", reason: "no-audio" });
    expect(client.finishes).toEqual([]);
    expect(client.cancels).toEqual(["dict-1"]);
  });

  it("cancels pending timers and ignores stale in-flight promises on cancel() and reset()", async () => {
    const { clock, client, recording, transport } = createHarness();
    const pendingStart = createDeferred<void>();
    client.startHandler = async () => pendingStart.promise;

    recording.start();
    recording.append(makeChunk(1));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    transport.cancel();
    expect(transport.getState()).toEqual({ kind: "idle" });
    expect(client.cancels).toEqual(["dict-1"]);
    expect(clock.pendingCount()).toBe(0);

    // Late rejection from cancelled stream must not trigger retries or change state
    pendingStart.reject(new DictationStreamError("late timeout", { retryable: true }));
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "idle" });
    expect(clock.pendingCount()).toBe(0);

    // Also verify reset() cancels retry timers without sending server cancel
    client.startHandler = async () => {
      throw new DictationStreamError("temporary", { retryable: true });
    };
    transport.attach(recording.asReader());
    await flushMicrotasks();
    expect(transport.getState().kind).toBe("retrying");
    expect(clock.pendingCount()).toBe(1);

    const cancelsBeforeReset = client.cancels.length;
    transport.reset();
    expect(transport.getState()).toEqual({ kind: "idle" });
    expect(clock.pendingCount()).toBe(0);
    expect(client.cancels.length).toBe(cancelsBeforeReset);

    await clock.advanceBy(10_000);
    expect(transport.getState()).toEqual({ kind: "idle" });
  });

  it("paces large buffered replays across turns, waits for delivery acks, and retries on drain timeout", async () => {
    const { clock, client, recording, transport } = createHarness({
      connected: false,
      drainIdleTimeoutMs: 5_000,
    });
    client.autoAck = false;

    recording.start();
    transport.attach(recording.asReader());
    for (let i = 0; i < 200; i += 1) {
      recording.append(makeChunk(i));
    }
    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    client.setConnected(true);
    await flushMicrotasks();

    // First turn sends at most 128 chunks
    expect(client.chunks.length).toBe(128);
    expect(client.finishes).toEqual([]);

    // Next turn sends the remaining 72 chunks
    await clock.flushZeroDelayTimers();
    expect(client.chunks.length).toBe(200);
    expect(client.finishes).toEqual([]);

    // No ack arrives -> drain timeout triggers retry 1/3
    await clock.advanceBy(5_000);
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "Timed out waiting for dictation stream delivery",
    });

    // On retry 1, acks arrive and finalization succeeds
    client.autoAck = true;
    await clock.advanceBy(1_000);
    await clock.flushZeroDelayTimers();

    expect(transport.getState()).toEqual({ kind: "completed", text: "transcribed text" });
    expect(client.finishes).toEqual([{ dictationId: "dict-2", finalSeq: 199 }]);
  });

  it("forwards partial transcripts only for the active dictationId and cleans up listeners on dispose", async () => {
    const partials: string[] = [];
    const { client, recording, transport } = createHarness({
      onPartialTranscript: (text) => partials.push(text),
    });

    recording.start();
    transport.attach(recording.asReader());
    await flushMicrotasks();

    client.emitPartial("stale-dict", "ignored");
    client.emitPartial("dict-1", "live partial");
    expect(partials).toEqual(["live partial"]);

    expect(client.rawListenerCount).toBe(1);
    expect(client.connectionListenerCount).toBe(1);
    transport.dispose();
    expect(client.rawListenerCount).toBe(0);
    expect(client.connectionListenerCount).toBe(0);
  });

  it("restarts on a replacement client from seq 0 and ignores duplicate confirm while finalizing", async () => {
    const { client: clientA, recording, transport } = createHarness();
    const clientB = new FakeDictationClient();
    const pendingFinish = createDeferred<{ dictationId: string; text: string }>();
    clientB.finishHandler = () => pendingFinish.promise;

    recording.start();
    recording.append(makeChunk(1));
    transport.attach(recording.asReader());
    await flushMicrotasks();

    expect(clientA.chunks.map((chunk) => chunk.seq)).toEqual([0]);

    // Swapping to a new connected client replays buffered chunks from seq 0 on the new client
    transport.setClient(clientB);
    await flushMicrotasks();

    expect(clientA.rawListenerCount).toBe(0);
    expect(clientB.starts.map((start) => start.dictationId)).toEqual(["dict-2"]);
    expect(clientB.chunks.map((chunk) => chunk.seq)).toEqual([0]);

    recording.seal();
    transport.requestFinalizeWithFreshRetryBudget();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(clientB.finishes).toEqual([{ dictationId: "dict-2", finalSeq: 0 }]);

    pendingFinish.resolve({ dictationId: "dict-2", text: "from client B" });
    await flushMicrotasks();
    expect(transport.getState()).toEqual({ kind: "completed", text: "from client B" });
  });

  it("keeps concurrent transport instances completely isolated and accepts DaemonClient directly", async () => {
    expectTypeOf<DaemonClient>().toExtend<DictationTransportClient>();

    const first = createHarness();
    const second = createHarness();

    first.client.finishHandler = async (dictationId) => ({ dictationId, text: "first" });
    second.client.finishHandler = async (dictationId) => ({ dictationId, text: "second" });

    first.recording.start();
    first.recording.append(makeChunk(1));
    first.transport.attach(first.recording.asReader());

    second.recording.start();
    second.recording.append(makeChunk(2));
    second.transport.attach(second.recording.asReader());
    await flushMicrotasks();

    first.transport.cancel();
    expect(first.transport.getState()).toEqual({ kind: "idle" });
    expect(second.transport.getState()).toEqual({ kind: "streaming" });

    second.recording.seal();
    second.transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();

    expect(second.transport.getState()).toEqual({ kind: "completed", text: "second" });
  });
});
