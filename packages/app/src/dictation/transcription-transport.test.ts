import { describe, expect, it } from "vitest";
import {
  DictationStreamError,
  type ConnectionState,
  type StartDictationStreamOptions,
} from "@getpaseo/client";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  DEFAULT_START_TIMEOUT_MS,
  DictationTranscriptionTransport,
  LocalAudioRecording,
  type DictationTransportClient,
  type TransportState,
} from "./index";

// Compile-time guard: real DaemonClient must satisfy DictationTransportClient without an adapter.
const _assertDaemonClientSatisfiesPort: (client: DaemonClient) => DictationTransportClient = (
  client,
) => client;
void _assertDaemonClientSatisfiesPort;

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

class FakeClock {
  nowMs = 0;
  readonly scheduledDelays: number[] = [];
  private nextId = 1;
  private readonly timers = new Map<number, { fireAt: number; callback: () => void }>();

  get pendingCount(): number {
    return this.timers.size;
  }

  schedule = (callback: () => void, delayMs: number): (() => void) => {
    const id = this.nextId++;
    this.scheduledDelays.push(delayMs);
    this.timers.set(id, { fireAt: this.nowMs + delayMs, callback });
    return () => {
      this.timers.delete(id);
    };
  };

  async advanceBy(ms: number): Promise<void> {
    const target = this.nowMs + ms;
    while (true) {
      let next: [number, { fireAt: number; callback: () => void }] | null = null;
      for (const entry of this.timers.entries()) {
        if (entry[1].fireAt <= target && (next === null || entry[1].fireAt < next[1].fireAt)) {
          next = entry;
        }
      }
      if (next === null) {
        break;
      }
      this.timers.delete(next[0]);
      this.nowMs = next[1].fireAt;
      next[1].callback();
      await flushMicrotasks();
    }
    this.nowMs = target;
    await flushMicrotasks();
  }
  async advanceDelays(delays: number[]): Promise<void> {
    for (const delay of delays) {
      await this.advanceBy(delay);
    }
  }
}

class FakeTransportClient implements DictationTransportClient {
  private connectionState: ConnectionState;
  private readonly connectionListeners = new Set<(status: ConnectionState) => void>();
  private readonly rawListeners = new Set<(message: SessionOutboundMessage) => void>();

  readonly starts: Array<{ id: string; format: string; options?: StartDictationStreamOptions }> =
    [];
  readonly chunks: Array<{ id: string; seq: number; audio: string; format: string }> = [];
  readonly finishes: Array<{ id: string; finalSeq: number }> = [];
  readonly cancels: string[] = [];

  startHandler: DictationTransportClient["startDictationStream"] = async () => undefined;
  chunkHandler: DictationTransportClient["sendDictationStreamChunk"] = async () => undefined;
  finishHandler: DictationTransportClient["finishDictationStream"] = async (dictationId) => ({
    dictationId,
    text: "transcribed text",
  });

  constructor(connected = true) {
    this.connectionState = connected ? { status: "connected" } : { status: "disconnected" };
  }

  get isConnected(): boolean {
    return this.connectionState.status === "connected";
  }

  get listenerCounts(): { connection: number; raw: number } {
    return { connection: this.connectionListeners.size, raw: this.rawListeners.size };
  }

  setConnectionState(next: ConnectionState): void {
    this.connectionState = next;
    for (const listener of this.connectionListeners) {
      listener(next);
    }
  }

  emitAck(dictationId: string, ackSeq: number): void {
    this.emitRaw({ type: "dictation_stream_ack", payload: { dictationId, ackSeq } });
  }

  emitStreamError(dictationId: string, error: string, retryable: boolean): void {
    this.emitRaw({ type: "dictation_stream_error", payload: { dictationId, error, retryable } });
  }

  private emitRaw(message: SessionOutboundMessage): void {
    for (const listener of this.rawListeners) {
      listener(message);
    }
  }

  startDictationStream(
    id: string,
    format: string,
    options?: StartDictationStreamOptions,
  ): Promise<void> {
    this.starts.push({ id, format, options });
    return this.startHandler(id, format, options);
  }

  sendDictationStreamChunk(id: string, seq: number, audio: string, format: string): Promise<void> {
    const result = this.chunkHandler(id, seq, audio, format);
    this.chunks.push({ id, seq, audio, format });
    return result;
  }

  finishDictationStream(
    id: string,
    finalSeq: number,
  ): Promise<{ dictationId: string; text: string }> {
    this.finishes.push({ id, finalSeq });
    return this.finishHandler(id, finalSeq);
  }

  cancelDictationStream(id: string): void {
    this.cancels.push(id);
  }

  subscribeConnectionStatus(listener: (status: ConnectionState) => void): () => void {
    this.connectionListeners.add(listener);
    listener(this.connectionState);
    return () => this.connectionListeners.delete(listener);
  }

  subscribeRawMessages(handler: (message: SessionOutboundMessage) => void): () => void {
    this.rawListeners.add(handler);
    return () => this.rawListeners.delete(handler);
  }
}

function createHarness(options?: { connected?: boolean; random?: () => number }) {
  const client = new FakeTransportClient(options?.connected ?? true);
  const clock = new FakeClock();
  const recording = new LocalAudioRecording();
  let nextId = 0;
  const states: TransportState[] = [];
  const transport = new DictationTranscriptionTransport({
    client,
    scheduleTimer: clock.schedule,
    random: options?.random ?? (() => 0),
    createDictationId: () => `d${++nextId}`,
  });
  transport.subscribe((state) => states.push(state));

  async function startAndAttach(chunks: Uint8Array[] = [new Uint8Array([1, 2])]): Promise<void> {
    recording.start();
    for (const chunk of chunks) {
      recording.append(chunk);
    }
    transport.attach(recording.asReader());
    await flushMicrotasks();
  }

  async function confirm(): Promise<void> {
    recording.stopAndSeal();
    transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();
  }

  async function reconnect(): Promise<void> {
    client.setConnectionState({ status: "connected" });
    await flushMicrotasks();
  }

  return { client, clock, recording, transport, states, startAndAttach, confirm, reconnect };
}

describe("DictationTranscriptionTransport", () => {
  it("retries 3 times with exponential backoff + jitter on start timeouts while local recording keeps appending", async () => {
    const harness = createHarness({ random: () => 0.5 });
    const { client, clock, recording, transport, states } = harness;
    const startDeferreds: Array<Deferred<void>> = [];
    client.startHandler = () => {
      const deferred = createDeferred<void>();
      startDeferreds.push(deferred);
      return deferred.promise;
    };

    await harness.startAndAttach();

    expect(client.starts).toEqual([
      { id: "d1", format: recording.format, options: { timeoutMs: DEFAULT_START_TIMEOUT_MS } },
    ]);
    expect(transport.getState()).toEqual({ kind: "starting" });

    const timeoutError = () =>
      new DictationStreamError("Timed out starting dictation stream (15000ms)", {
        retryable: true,
        cause: new DaemonConnectionError("Timed out", "DAEMON_REQUEST_TIMEOUT"),
      });

    const expectedDelays = [1125, 2250, 4500];
    for (let attempt = 1; attempt <= expectedDelays.length; attempt += 1) {
      startDeferreds[attempt - 1].reject(timeoutError());
      await flushMicrotasks();
      expect(transport.getState()).toEqual({
        kind: "retrying",
        attempt,
        maxAttempts: 3,
        reason: "Timed out starting dictation stream (15000ms)",
      });
      recording.append(new Uint8Array([attempt * 10, attempt * 10 + 1]));
      await clock.advanceBy(expectedDelays[attempt - 1]);
    }

    startDeferreds[3].reject(timeoutError());
    await flushMicrotasks();

    expect(client.starts.map((s) => s.id)).toEqual(["d1", "d2", "d3", "d4"]);
    expect(clock.scheduledDelays).toEqual(expectedDelays);
    expect(transport.getState()).toEqual({
      kind: "paused_after_retries",
      reason: "Timed out starting dictation stream (15000ms)",
      retryable: true,
    });
    expect(recording.getPhase()).toBe("recording");
    expect(recording.getChunkCount()).toBe(4);
    expect(states.map((s) => s.kind)).toEqual([
      "starting",
      "retrying",
      "retrying",
      "retrying",
      "paused_after_retries",
    ]);
  });

  it("ignores stale start timeout racing Confirm and finishes cleanly with a fresh retry budget", async () => {
    const harness = createHarness();
    const { client, recording, transport } = harness;
    const hungStart = createDeferred<void>();
    const finishDeferred = createDeferred<{ dictationId: string; text: string }>();

    client.startHandler = (id) => (id === "d1" ? hungStart.promise : Promise.resolve());
    client.finishHandler = () => finishDeferred.promise;

    await harness.startAndAttach([new Uint8Array([10, 20])]);
    await harness.confirm();

    expect(client.cancels).toEqual(["d1"]);
    expect(client.starts.map((s) => s.id)).toEqual(["d1", "d2"]);
    expect(transport.getState()).toEqual({ kind: "finalizing" });

    hungStart.reject(new DictationStreamError("Timed out starting d1", { retryable: true }));
    client.emitStreamError("d1", "Late server error for d1", false);
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "finalizing" });
    expect(recording.getChunkCount()).toBe(1);

    finishDeferred.resolve({ dictationId: "d2", text: "  hello world  " });
    await flushMicrotasks();

    expect(transport.getState()).toEqual({ kind: "completed", text: "hello world" });
    expect(client.finishes).toEqual([{ id: "d2", finalSeq: 0 }]);
  });

  it("retries with backoff and replays from seq 0 on mid-stream chunk send rejection", async () => {
    const { client, clock, recording, transport } = createHarness();
    let failChunkOne = true;
    client.chunkHandler = (id, seq) => {
      if (id === "d1" && seq === 1 && failChunkOne) {
        failChunkOne = false;
        return Promise.reject(new Error("WebSocket write failed"));
      }
      return Promise.resolve();
    };

    recording.start();
    transport.attach(recording.asReader());
    await flushMicrotasks();

    recording.append(new Uint8Array([1, 2, 3]));
    await flushMicrotasks();
    recording.append(new Uint8Array([4, 5, 6]));
    await flushMicrotasks();

    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "WebSocket write failed",
    });

    recording.append(new Uint8Array([7, 8, 9]));
    await clock.advanceBy(1000);

    expect(transport.getState()).toEqual({ kind: "streaming" });
    expect(client.chunks.filter((c) => c.id === "d2").map((c) => [c.seq, c.audio])).toEqual([
      [0, recording.getChunkBase64(0)],
      [1, recording.getChunkBase64(1)],
      [2, recording.getChunkBase64(2)],
    ]);
  });

  it.each([
    ["non-retryable while recording", false, false, "paused_after_retries", []],
    ["non-retryable after confirm", true, false, "failed", []],
    [
      "retryable while recording (ack -1, no loop)",
      false,
      true,
      "paused_after_retries",
      [1000, 2000, 4000],
    ],
    ["retryable after confirm", true, true, "failed", [1000, 2000, 4000]],
  ] as const)("handles %s", async (_label, sealed, retryable, expectedKind, expectedDelays) => {
    const harness = createHarness();
    const { client, clock, recording, transport } = harness;
    const errorMessage = retryable ? "STT worker crashed" : "Local speech model missing";
    const expectedState = { kind: expectedKind, reason: errorMessage, retryable };

    if (sealed) {
      client.finishHandler = () =>
        Promise.reject(new DictationStreamError(errorMessage, { retryable }));
    } else {
      client.startHandler = async (id) => client.emitAck(id, -1);
    }

    await harness.startAndAttach([new Uint8Array([11, 22])]);
    if (sealed) {
      await harness.confirm();
    } else {
      client.emitStreamError("d1", errorMessage, retryable);
      await flushMicrotasks();
    }

    for (const delay of expectedDelays) {
      await clock.advanceBy(delay);
      if (!sealed) {
        client.emitStreamError(client.starts[client.starts.length - 1].id, errorMessage, retryable);
        await flushMicrotasks();
      }
    }

    expect(clock.scheduledDelays).toEqual(expectedDelays);
    expect(transport.getState()).toEqual(expectedState);
    expect(recording.getChunkCount()).toBe(1);

    if (!sealed && !retryable) {
      const startsBefore = client.starts.length;
      client.setConnectionState({ status: "disconnected" });
      await harness.reconnect();
      expect(client.starts.length).toBe(startsBefore);
    }
  });

  it("handles offline start and confirm without burning retries, then auto-finalizes on reconnect", async () => {
    const harness = createHarness({ connected: false });
    await harness.startAndAttach([]);
    expect(harness.transport.getState()).toEqual({ kind: "waiting_for_connection" });

    harness.recording.append(new Uint8Array([1, 2, 3]));
    harness.recording.append(new Uint8Array([4, 5, 6]));
    await harness.confirm();

    expect(harness.transport.getState()).toEqual({ kind: "waiting_for_connection" });
    expect(harness.clock.scheduledDelays).toEqual([]);
    expect(harness.client.starts).toHaveLength(0);

    await harness.reconnect();

    expect(harness.transport.getState()).toEqual({ kind: "completed", text: "transcribed text" });
    expect(harness.client.chunks.map((c) => c.seq)).toEqual([0, 1]);
    expect(harness.client.finishes).toEqual([{ id: "d1", finalSeq: 1 }]);
  });

  it("treats direct and wrapped DAEMON_CONNECTION_LOST as waiting_for_connection without burning retries", async () => {
    const harness = createHarness();
    let failStartWrapped = true;
    let throwChunkSync = true;

    harness.client.startHandler = () => {
      if (!failStartWrapped) {
        return Promise.resolve();
      }
      failStartWrapped = false;
      return Promise.reject(
        new DictationStreamError("Transport closed", {
          retryable: true,
          cause: new DaemonConnectionError("Transport closed", "DAEMON_CONNECTION_LOST"),
        }),
      );
    };
    harness.client.chunkHandler = () => {
      if (!throwChunkSync) {
        return Promise.resolve();
      }
      throwChunkSync = false;
      throw new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST");
    };

    await harness.startAndAttach();
    expect(harness.transport.getState()).toEqual({ kind: "waiting_for_connection" });

    await harness.reconnect();
    expect(harness.transport.getState()).toEqual({ kind: "waiting_for_connection" });

    await harness.reconnect();

    expect(harness.clock.scheduledDelays).toEqual([]);
    expect(harness.transport.getState()).toEqual({ kind: "streaming" });
    expect(harness.client.starts.map((s) => s.id)).toEqual(["d1", "d2", "d3"]);
    expect(harness.client.chunks.filter((c) => c.id === "d3").map((c) => c.seq)).toEqual([0]);
  });

  it("recovers paused_after_retries via reconnect, fresh retry budget on confirm, and manual retry after failed", async () => {
    const harness = createHarness();
    let shouldFailStart = true;
    harness.client.startHandler = () =>
      shouldFailStart
        ? Promise.reject(new DictationStreamError("Server unavailable", { retryable: true }))
        : Promise.resolve();

    await harness.startAndAttach();
    await harness.clock.advanceDelays([1000, 2000, 4000]);
    expect(harness.transport.getState()).toEqual({
      kind: "paused_after_retries",
      reason: "Server unavailable",
      retryable: true,
    });

    shouldFailStart = false;
    await harness.reconnect();
    expect(harness.transport.getState()).toEqual({ kind: "streaming" });

    let shouldFailFinish = true;
    harness.client.finishHandler = (id) =>
      shouldFailFinish
        ? Promise.reject(new DictationStreamError("Worker busy", { retryable: true }))
        : Promise.resolve({ dictationId: id, text: "recovered on manual retry" });

    harness.clock.scheduledDelays.length = 0;
    await harness.confirm();
    await harness.clock.advanceDelays([1000, 2000, 4000]);
    expect(harness.clock.scheduledDelays).toEqual([1000, 2000, 4000]);
    expect(harness.transport.getState()).toEqual({
      kind: "failed",
      reason: "Worker busy",
      retryable: true,
    });

    shouldFailFinish = false;
    harness.transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();
    expect(harness.transport.getState()).toEqual({
      kind: "completed",
      text: "recovered on manual retry",
    });
  });

  it("resets retry budget after strictly advancing chunk acks and handles setClient swaps", async () => {
    const harness = createHarness();
    let failStartCount = 2;
    harness.client.startHandler = () =>
      failStartCount-- > 0
        ? Promise.reject(new DictationStreamError("Blip", { retryable: true }))
        : Promise.resolve();

    await harness.startAndAttach();
    await harness.clock.advanceDelays([1000, 2000]);
    expect(harness.transport.getState()).toEqual({ kind: "streaming" });

    harness.client.emitAck("d3", 0);
    harness.client.emitStreamError("d3", "Later transient blip", true);
    await flushMicrotasks();
    expect(harness.transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "Later transient blip",
    });

    harness.transport.setClient(null);
    expect(harness.transport.getState()).toEqual({ kind: "waiting_for_connection" });
    expect(harness.clock.pendingCount).toBe(0);

    const replacement = new FakeTransportClient(true);
    harness.transport.setClient(replacement);
    await flushMicrotasks();
    expect(harness.transport.getState()).toEqual({ kind: "streaming" });
    expect(replacement.chunks.map((c) => c.seq)).toEqual([0]);
  });

  it("yields between large replay batches and stops cleanly if cancelled mid-yield", async () => {
    const manyChunks = Array.from({ length: 140 }, (_, seq) => new Uint8Array([seq & 0xff]));
    const harness = createHarness({ connected: false });
    await harness.startAndAttach(manyChunks);
    await harness.reconnect();

    expect(harness.client.chunks).toHaveLength(128);
    expect(harness.clock.pendingCount).toBe(1);
    await harness.clock.advanceBy(0);
    expect(harness.client.chunks).toHaveLength(140);

    const cancelled = createHarness({ connected: false });
    await cancelled.startAndAttach(manyChunks);
    await cancelled.reconnect();

    cancelled.transport.cancel();
    expect(cancelled.clock.pendingCount).toBe(0);
    await cancelled.clock.advanceBy(10);
    expect(cancelled.client.chunks).toHaveLength(128);
    expect(cancelled.transport.getState()).toEqual({ kind: "idle" });
  });

  it("handles zero-chunk confirm as empty(no-audio) and whitespace transcript as empty(no-transcript)", async () => {
    const zero = createHarness();
    await zero.startAndAttach([]);
    await zero.confirm();
    expect(zero.transport.getState()).toEqual({ kind: "empty", reason: "no-audio" });
    expect(zero.client.finishes).toEqual([]);
    expect(zero.client.cancels).toEqual(["d1"]);

    const emptyText = createHarness();
    let returnEmpty = true;
    emptyText.client.finishHandler = async (id) => ({
      dictationId: id,
      text: returnEmpty ? "   \n\t  " : "actual speech",
    });

    await emptyText.startAndAttach([new Uint8Array([7, 8, 9])]);
    await emptyText.confirm();
    expect(emptyText.transport.getState()).toEqual({ kind: "empty", reason: "no-transcript" });
    expect(emptyText.recording.getChunkCount()).toBe(1);

    returnEmpty = false;
    emptyText.transport.requestFinalizeWithFreshRetryBudget();
    await flushMicrotasks();
    expect(emptyText.transport.getState()).toEqual({ kind: "completed", text: "actual speech" });
  });

  it("cancels pending timers, ignores stale promises, and cleans up subscriptions on cancel/reset/dispose", async () => {
    const harness = createHarness();
    const startDeferred = createDeferred<void>();

    harness.client.startHandler = () =>
      Promise.reject(new DictationStreamError("Temporary error", { retryable: true }));
    await harness.startAndAttach();
    expect(harness.clock.pendingCount).toBe(1);

    harness.transport.cancel();
    expect(harness.transport.getState()).toEqual({ kind: "idle" });
    expect(harness.clock.pendingCount).toBe(0);

    const startsAfterCancel = harness.client.starts.length;
    await harness.clock.advanceBy(10_000);
    expect(harness.client.starts.length).toBe(startsAfterCancel);

    harness.client.startHandler = () => startDeferred.promise;
    harness.transport.attach(harness.recording.asReader());
    await flushMicrotasks();
    harness.transport.cancel();
    expect(harness.client.cancels).toContain("d2");

    startDeferred.reject(new DictationStreamError("Stale failure", { retryable: false }));
    await flushMicrotasks();
    expect(harness.transport.getState()).toEqual({ kind: "idle" });

    harness.client.startHandler = async () => undefined;
    harness.transport.attach(harness.recording.asReader());
    await flushMicrotasks();
    await harness.confirm();
    expect(harness.transport.getState()).toEqual({ kind: "completed", text: "transcribed text" });

    const cancelsBeforeReset = harness.client.cancels.length;
    harness.transport.reset();
    expect(harness.transport.getState()).toEqual({ kind: "idle" });
    expect(harness.client.cancels.length).toBe(cancelsBeforeReset);

    expect(harness.client.listenerCounts).toEqual({ connection: 1, raw: 1 });
    harness.transport.dispose();
    expect(harness.client.listenerCounts).toEqual({ connection: 0, raw: 0 });
  });
});
