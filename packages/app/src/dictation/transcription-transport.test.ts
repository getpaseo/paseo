import { describe, expect, it } from "vitest";
import {
  DictationStreamError,
  type ConnectionState,
  type StartDictationStreamOptions,
} from "@getpaseo/client";
import { DaemonConnectionError, type DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { failDictationCapture } from "./capture-recovery";
import {
  createDaemonDictationTransportClient,
  type DaemonDictationClientSource,
} from "./daemon-transport-client";
import { LocalAudioRecording } from "./local-audio-recording";
import {
  DEFAULT_START_TIMEOUT_MS,
  DictationTranscriptionTransport,
  type DictationTransportClient,
  type DictationTransportStreamEvent,
  type TransportState,
} from "./transcription-transport";

// Compile-time guard: real DaemonClient must be accepted directly by createDaemonDictationTransportClient.
const _assertDaemonClientAdaptable: (client: DaemonClient) => DictationTransportClient = (client) =>
  createDaemonDictationTransportClient(client);
void _assertDaemonClientAdaptable;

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

class FakeClock {
  nowMs = 0;
  readonly scheduledDelays: number[] = [];
  private nextId = 1;
  private readonly timers = new Map<number, { fireAt: number; callback: () => void }>();
  private readonly observers = new Set<() => void>();

  get pendingCount(): number {
    return this.timers.size;
  }

  schedule = (callback: () => void, delayMs: number): (() => void) => {
    const id = this.nextId++;
    this.scheduledDelays.push(delayMs);
    this.timers.set(id, { fireAt: this.nowMs + delayMs, callback });
    this.notify();
    return () => {
      this.timers.delete(id);
      this.notify();
    };
  };

  waitForPendingCount(expected: number): Promise<void> {
    if (this.timers.size === expected) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const check = () => {
        if (this.timers.size === expected) {
          this.observers.delete(check);
          resolve();
        }
      };
      this.observers.add(check);
    });
  }

  advanceBy(ms: number): void {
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
    }
    this.nowMs = target;
  }

  private notify(): void {
    for (const observer of this.observers) {
      observer();
    }
  }
}

class FakeDisconnectError extends Error {
  constructor(message = "Connection lost") {
    super(message);
    this.name = "FakeDisconnectError";
  }
}

class FakeTransportClient implements DictationTransportClient {
  private connectionState: ConnectionState;
  private readonly connectionListeners = new Set<(status: ConnectionState) => void>();
  private readonly eventListeners = new Set<(event: DictationTransportStreamEvent) => void>();
  private readonly observers = new Set<() => void>();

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

  get listenerCounts(): { connection: number; events: number } {
    return { connection: this.connectionListeners.size, events: this.eventListeners.size };
  }

  setConnectionState(next: ConnectionState): void {
    this.connectionState = next;
    for (const listener of this.connectionListeners) {
      listener(next);
    }
  }

  emitAck(dictationId: string, ackSeq: number): void {
    for (const listener of this.eventListeners) {
      listener({ type: "ack", dictationId, ackSeq });
    }
  }

  emitPartial(dictationId: string, text: string): void {
    for (const listener of this.eventListeners) {
      listener({ type: "partial", dictationId, text });
    }
  }

  emitStreamError(dictationId: string, error: string, retryable: boolean): void {
    const streamError = new DictationStreamError(error, { retryable });
    for (const listener of this.eventListeners) {
      listener({ type: "error", dictationId, error: streamError });
    }
  }

  chunksFor(id: string) {
    return this.chunks.filter((chunk) => chunk.id === id);
  }

  waitFor(predicate: () => boolean): Promise<void> {
    if (predicate()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const check = () => {
        if (predicate()) {
          this.observers.delete(check);
          resolve();
        }
      };
      this.observers.add(check);
    });
  }

  startDictationStream(
    id: string,
    format: string,
    options?: StartDictationStreamOptions,
  ): Promise<void> {
    this.starts.push({ id, format, options });
    this.notify();
    return this.startHandler(id, format, options);
  }

  sendDictationStreamChunk(id: string, seq: number, audio: string, format: string): Promise<void> {
    const result = this.chunkHandler(id, seq, audio, format);
    this.chunks.push({ id, seq, audio, format });
    this.notify();
    return result;
  }

  finishDictationStream(
    id: string,
    finalSeq: number,
  ): Promise<{ dictationId: string; text: string }> {
    this.finishes.push({ id, finalSeq });
    this.notify();
    return this.finishHandler(id, finalSeq);
  }

  cancelDictationStream(id: string): void {
    this.cancels.push(id);
    this.notify();
  }

  subscribeConnectionStatus(listener: (status: ConnectionState) => void): () => void {
    this.connectionListeners.add(listener);
    listener(this.connectionState);
    return () => this.connectionListeners.delete(listener);
  }

  subscribeStreamEvents(listener: (event: DictationTransportStreamEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  isDisconnectError(error: unknown): boolean {
    return error instanceof FakeDisconnectError;
  }

  private notify(): void {
    for (const observer of this.observers) {
      observer();
    }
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

  function waitForState(predicate: (state: TransportState) => boolean): Promise<TransportState> {
    const current = transport.getState();
    if (predicate(current)) {
      return Promise.resolve(current);
    }
    return new Promise<TransportState>((resolve) => {
      const unsubscribe = transport.subscribe((next) => {
        if (predicate(next)) {
          unsubscribe();
          resolve(next);
        }
      });
    });
  }

  function startAndAttach(chunks: Uint8Array[] = [new Uint8Array([1, 2])]): void {
    recording.start();
    for (const chunk of chunks) {
      recording.append(chunk);
    }
    transport.attach(recording.asReader());
  }

  function confirm(): void {
    recording.stopAndSeal();
    transport.requestFinalizeWithFreshRetryBudget();
  }

  return { client, clock, recording, transport, states, waitForState, startAndAttach, confirm };
}

describe("createDaemonDictationTransportClient", () => {
  it("normalizes DaemonClient raw stream messages and disconnect errors at the adapter boundary", () => {
    const rawListeners = new Set<(message: SessionOutboundMessage) => void>();
    const source: DaemonDictationClientSource = {
      isConnected: true,
      startDictationStream: async () => undefined,
      sendDictationStreamChunk: async () => undefined,
      finishDictationStream: async (dictationId) => ({ dictationId, text: "ok" }),
      cancelDictationStream: () => undefined,
      subscribeConnectionStatus: (listener) => {
        listener({ status: "connected" });
        return () => undefined;
      },
      subscribeRawMessages: (handler) => {
        rawListeners.add(handler);
        return () => rawListeners.delete(handler);
      },
    };

    const adapted = createDaemonDictationTransportClient(source);
    const events: DictationTransportStreamEvent[] = [];
    const unsubscribe = adapted.subscribeStreamEvents((event) => events.push(event));

    for (const listener of rawListeners) {
      listener({ type: "dictation_stream_ack", payload: { dictationId: "d1", ackSeq: 2 } });
      listener({
        type: "dictation_stream_partial",
        payload: { dictationId: "d1", text: "partial words" },
      });
      listener({
        type: "dictation_stream_error",
        payload: {
          dictationId: "d1",
          error: "Missing model",
          retryable: false,
          reasonCode: "missing_model",
          missingModelIds: ["sherpa-en"],
        },
      });
    }

    expect(events[0]).toEqual({ type: "ack", dictationId: "d1", ackSeq: 2 });
    expect(events[1]).toEqual({ type: "partial", dictationId: "d1", text: "partial words" });
    expect(events[2]?.type).toBe("error");
    if (events[2]?.type === "error") {
      expect(events[2].error).toBeInstanceOf(DictationStreamError);
      expect(events[2].error.message).toBe("Missing model");
      expect(events[2].error.retryable).toBe(false);
      expect(events[2].error.reasonCode).toBe("missing_model");
      expect(events[2].error.missingModelIds).toEqual(["sherpa-en"]);
    }

    const lost = new DaemonConnectionError("Socket closed", "DAEMON_CONNECTION_LOST");
    const wrappedLost = new DictationStreamError("Socket closed", { retryable: true, cause: lost });
    const timeout = new DictationStreamError("Timed out", {
      retryable: true,
      cause: new DaemonConnectionError("Timed out", "DAEMON_REQUEST_TIMEOUT"),
    });

    expect(adapted.isDisconnectError(lost)).toBe(true);
    expect(adapted.isDisconnectError(wrappedLost)).toBe(true);
    expect(adapted.isDisconnectError(timeout)).toBe(false);
    expect(adapted.isDisconnectError(new Error("Other"))).toBe(false);

    unsubscribe();
    expect(rawListeners.size).toBe(0);
  });
});

describe("DictationTranscriptionTransport", () => {
  it("retries 3 times with backoff + jitter on start timeouts, cancels abandoned IDs, and keeps recording uninterrupted", async () => {
    const harness = createHarness({ random: () => 0.5 });
    const { client, clock, recording, transport, states } = harness;
    const startDeferreds: Array<Deferred<void>> = [];
    client.startHandler = () => {
      const deferred = createDeferred<void>();
      startDeferreds.push(deferred);
      return deferred.promise;
    };

    harness.startAndAttach();
    await client.waitFor(() => client.starts.length === 1);
    expect(client.starts).toEqual([
      { id: "d1", format: recording.format, options: { timeoutMs: DEFAULT_START_TIMEOUT_MS } },
    ]);
    expect(transport.getState()).toEqual({ kind: "starting" });

    const timeoutError = () =>
      new DictationStreamError("Timed out starting dictation stream (15000ms)", {
        retryable: true,
      });

    const expectedDelays = [1125, 2250, 4500];
    for (let attempt = 1; attempt <= expectedDelays.length; attempt += 1) {
      startDeferreds[attempt - 1].reject(timeoutError());
      await harness.waitForState((s) => s.kind === "retrying" && s.attempt === attempt);
      // Abandoned timed-out stream is cancelled on the daemon before replay begins.
      expect(client.cancels).toContain(`d${attempt}`);
      recording.append(new Uint8Array([attempt * 10, attempt * 10 + 1]));
      clock.advanceBy(expectedDelays[attempt - 1]);
      await client.waitFor(() => client.starts.length === attempt + 1);
    }

    startDeferreds[3].reject(timeoutError());
    await harness.waitForState((s) => s.kind === "paused_after_retries");

    expect(client.starts.map((s) => s.id)).toEqual(["d1", "d2", "d3", "d4"]);
    expect(client.cancels).toEqual(["d1", "d2", "d3", "d4"]);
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

    harness.startAndAttach([new Uint8Array([10, 20])]);
    await client.waitFor(() => client.starts.length === 1);

    harness.confirm();
    await client.waitFor(() => client.finishes.length === 1);

    expect(client.cancels).toEqual(["d1"]);
    expect(client.starts.map((s) => s.id)).toEqual(["d1", "d2"]);
    expect(transport.getState()).toEqual({ kind: "finalizing" });

    hungStart.reject(new DictationStreamError("Timed out starting d1", { retryable: true }));
    await hungStart.promise.catch(() => undefined);
    client.emitStreamError("d1", "Late server error for d1", false);

    expect(transport.getState()).toEqual({ kind: "finalizing" });
    expect(recording.getChunkCount()).toBe(1);

    finishDeferred.resolve({ dictationId: "d2", text: "  hello world  " });
    await harness.waitForState((s) => s.kind === "completed");

    expect(transport.getState()).toEqual({ kind: "completed", text: "hello world" });
    expect(harness.states.map((s) => s.kind)).toEqual(["starting", "finalizing", "completed"]);
    expect(client.finishes).toEqual([{ id: "d2", finalSeq: 0 }]);
  });

  it("drains the last chunk before finishing when pause, resume, append, and confirm occur in the same turn", async () => {
    const harness = createHarness();
    const { client, recording, transport } = harness;
    const chunkDeferred = createDeferred<void>();
    client.chunkHandler = () => chunkDeferred.promise;

    harness.startAndAttach([]);
    await harness.waitForState((s) => s.kind === "streaming");

    recording.pause();
    recording.resume();
    recording.append(new Uint8Array([42, 43]));
    harness.confirm();

    await client.waitFor(() => client.chunks.length === 1);
    expect(transport.getState()).toEqual({ kind: "finalizing" });
    // Finish must wait for the in-flight chunk send to resolve before being issued.
    expect(client.finishes).toEqual([]);

    chunkDeferred.resolve(undefined);
    await harness.waitForState((s) => s.kind === "completed");
    expect(client.chunks).toEqual([
      { id: "d1", seq: 0, audio: recording.getChunkBase64(0), format: recording.format },
    ]);
    expect(client.finishes).toEqual([{ id: "d1", finalSeq: 0 }]);
  });

  it("cancels abandoned stream, retries with backoff, and replays from seq 0 on mid-stream chunk send rejection", async () => {
    const harness = createHarness();
    const { client, clock, recording, transport } = harness;
    let failChunkOne = true;
    client.chunkHandler = (id, seq) => {
      if (id === "d1" && seq === 1 && failChunkOne) {
        failChunkOne = false;
        return Promise.reject(new Error("WebSocket write failed"));
      }
      return Promise.resolve();
    };

    harness.startAndAttach([]);
    await harness.waitForState((s) => s.kind === "streaming");

    recording.append(new Uint8Array([1, 2, 3]));
    await client.waitFor(() => client.chunks.length === 1);
    recording.append(new Uint8Array([4, 5, 6]));
    await harness.waitForState((s) => s.kind === "retrying");

    expect(client.cancels).toEqual(["d1"]);
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "WebSocket write failed",
    });

    recording.append(new Uint8Array([7, 8, 9]));
    clock.advanceBy(1000);
    await client.waitFor(() => client.chunksFor("d2").length === 3);

    expect(transport.getState()).toEqual({ kind: "streaming" });
    expect(client.chunksFor("d2").map((c) => [c.seq, c.audio])).toEqual([
      [0, recording.getChunkBase64(0)],
      [1, recording.getChunkBase64(1)],
      [2, recording.getChunkBase64(2)],
    ]);
  });

  it.each([
    ["non-retryable while recording", false, false, { kind: "paused_after_retries" }, []],
    ["non-retryable after confirm", true, false, { kind: "failed", cause: "transcription" }, []],
    [
      "retryable while recording (ack -1, no loop)",
      false,
      true,
      { kind: "paused_after_retries" },
      [1000, 2000, 4000],
    ],
    [
      "retryable after confirm",
      true,
      true,
      { kind: "failed", cause: "transcription" },
      [1000, 2000, 4000],
    ],
  ] as const)("handles %s", async (_label, sealed, retryable, expected, expectedDelays) => {
    const harness = createHarness();
    const { client, clock, recording, transport } = harness;
    const errorMessage = retryable ? "STT worker crashed" : "Local speech model missing";
    const expectedState = { ...expected, reason: errorMessage, retryable };

    if (sealed) {
      client.finishHandler = () =>
        Promise.reject(new DictationStreamError(errorMessage, { retryable }));
    } else {
      client.startHandler = async (id) => client.emitAck(id, -1);
    }

    harness.startAndAttach([new Uint8Array([11, 22])]);
    await harness.waitForState((s) => s.kind === "streaming");

    if (sealed) {
      harness.confirm();
    } else {
      client.emitStreamError("d1", errorMessage, retryable);
    }

    for (let i = 0; i < expectedDelays.length; i += 1) {
      await harness.waitForState((s) => s.kind === "retrying" && s.attempt === i + 1);
      const nextStartCount = client.starts.length + 1;
      clock.advanceBy(expectedDelays[i]);
      await client.waitFor(() => client.starts.length === nextStartCount);
      if (!sealed) {
        await harness.waitForState((s) => s.kind === "streaming");
        client.emitStreamError(client.starts[client.starts.length - 1].id, errorMessage, retryable);
      }
    }

    await harness.waitForState((s) => s.kind === expected.kind);
    expect(clock.scheduledDelays).toEqual(expectedDelays);
    expect(transport.getState()).toEqual(expectedState);
    expect(recording.getChunkCount()).toBe(1);

    if (!sealed && !retryable) {
      const startsBefore = client.starts.length;
      client.setConnectionState({ status: "disconnected" });
      client.setConnectionState({ status: "connected" });
      expect(client.starts.length).toBe(startsBefore);
      expect(transport.getState()).toEqual(expectedState);
    }
  });

  it.each([
    ["fixed prefix acks", () => 0],
    ["advancing acks past prior seqs", (attempt: number) => attempt - 1],
  ] as const)(
    "exhausts retries cleanly with %s while STT commits fail, and resets on reconnect",
    async (_label, ackSeqForAttempt) => {
      const harness = createHarness();
      const { client, clock, recording, transport } = harness;

      harness.startAndAttach([new Uint8Array([1, 2])]);
      await client.waitFor(() => client.chunksFor("d1").length === 1);

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const currentId = client.starts[client.starts.length - 1].id;
        client.emitAck(currentId, ackSeqForAttempt(attempt));
        client.emitStreamError(currentId, "STT commit failed", true);
        const retrying = await harness.waitForState((s) => s.kind === "retrying");
        expect(retrying).toEqual({
          kind: "retrying",
          attempt,
          maxAttempts: 3,
          reason: "STT commit failed",
        });
        recording.append(new Uint8Array([attempt + 1, attempt + 2]));
        clock.advanceBy([1000, 2000, 4000][attempt - 1]);
        await harness.waitForState((s) => s.kind === "streaming");
        await client.waitFor(() => client.chunksFor(`d${attempt + 1}`).length === attempt + 1);
      }

      const finalId = client.starts[client.starts.length - 1].id;
      client.emitAck(finalId, ackSeqForAttempt(4));
      client.emitStreamError(finalId, "STT commit failed", true);
      await harness.waitForState((s) => s.kind === "paused_after_retries");
      expect(clock.scheduledDelays).toEqual([1000, 2000, 4000]);
      expect(transport.getState()).toEqual({
        kind: "paused_after_retries",
        reason: "STT commit failed",
        retryable: true,
      });
      expect(recording.getChunkCount()).toBe(4);

      // Host reconnect grants a fresh retry budget.
      client.setConnectionState({ status: "connected" });
      await harness.waitForState((s) => s.kind === "streaming");
      const recoveredId = client.starts[client.starts.length - 1].id;
      client.emitStreamError(recoveredId, "Later transient blip", true);
      expect(transport.getState()).toEqual({
        kind: "retrying",
        attempt: 1,
        maxAttempts: 3,
        reason: "Later transient blip",
      });
    },
  );

  it.each([
    ["while recording", false, { kind: "paused_after_retries" }],
    ["after confirm", true, { kind: "failed", cause: "transcription" }],
  ] as const)(
    "exhausts retries when successive restarts replay the same partial %s",
    async (_label, sealed, expected) => {
      const harness = createHarness();
      const { client, clock, transport } = harness;
      const finishDeferreds: Array<Deferred<{ dictationId: string; text: string }>> = [];
      if (sealed) {
        client.finishHandler = () => {
          const deferred = createDeferred<{ dictationId: string; text: string }>();
          finishDeferreds.push(deferred);
          return deferred.promise;
        };
      }

      harness.startAndAttach([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);
      await harness.waitForState((s) => s.kind === "streaming");
      if (sealed) {
        harness.confirm();
        await client.waitFor(() => client.finishes.length === 1);
      }

      const failCurrent = (attemptIndex: number) => {
        const currentId = client.starts[client.starts.length - 1].id;
        client.emitPartial(currentId, "first segment");
        if (sealed) {
          finishDeferreds[attemptIndex].reject(
            new DictationStreamError("Later segment failed", { retryable: true }),
          );
          return;
        }
        client.emitStreamError(currentId, "Later segment failed", true);
      };

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        failCurrent(attempt - 1);
        const retrying = await harness.waitForState((s) => s.kind === "retrying");
        expect(retrying).toEqual({
          kind: "retrying",
          attempt,
          maxAttempts: 3,
          reason: "Later segment failed",
        });
        clock.advanceBy([1000, 2000, 4000][attempt - 1]);
        await harness.waitForState((s) => s.kind === (sealed ? "finalizing" : "streaming"));
        if (sealed) {
          await client.waitFor(() => client.finishes.length === attempt + 1);
        }
      }

      failCurrent(3);
      await harness.waitForState((s) => s.kind === expected.kind);
      expect(clock.scheduledDelays).toEqual([1000, 2000, 4000]);
      expect(transport.getState()).toEqual({
        ...expected,
        reason: "Later segment failed",
        retryable: true,
      });
    },
  );

  it("resets retry budget only on strictly longer active partials, not empty, whitespace, stale, or replayed partials", async () => {
    const harness = createHarness();
    const { client, clock, transport } = harness;

    harness.startAndAttach([new Uint8Array([1, 2])]);
    await harness.waitForState((s) => s.kind === "streaming");

    // Seed an initial partial and burn retry 1.
    client.emitPartial("d1", "hello");
    client.emitStreamError("d1", "Failure 1", true);
    await harness.waitForState((s) => s.kind === "retrying" && s.attempt === 1);
    clock.advanceBy(1000);
    await harness.waitForState((s) => s.kind === "streaming");

    // Stale, empty, whitespace, and equal-length replayed partials must not reset retryAttempt.
    client.emitPartial("d1", "stale longer words from d1");
    client.emitPartial("d2", "");
    client.emitPartial("d2", "   \n\t  ");
    client.emitPartial("d2", "hello");

    client.emitStreamError("d2", "Failure 2", true);
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 2,
      maxAttempts: 3,
      reason: "Failure 2",
    });
    clock.advanceBy(2000);
    await harness.waitForState((s) => s.kind === "streaming");

    // Strictly longer partial for active d3 resets retryAttempt back to 0.
    client.emitPartial("d3", " hello world ");
    client.emitStreamError("d3", "Later transient blip", true);
    expect(transport.getState()).toEqual({
      kind: "retrying",
      attempt: 1,
      maxAttempts: 3,
      reason: "Later transient blip",
    });
  });

  it("finishes the open stream when confirm lands during a retry", async () => {
    const harness = createHarness();
    const { client, clock } = harness;
    harness.startAndAttach();
    await harness.waitForState((s) => s.kind === "streaming");
    client.emitStreamError("d1", "Speech model crashed", true);
    clock.advanceBy(1000);
    await client.waitFor(() => client.chunksFor("d2").length === 1);

    harness.confirm();
    await harness.waitForState((s) => s.kind === "completed");
    expect(client.starts.map((s) => s.id)).toEqual(["d1", "d2"]);
    expect(client.finishes).toEqual([{ id: "d2", finalSeq: 0 }]);
  });

  it("handles offline start and confirm without burning retries, then auto-finalizes on reconnect", async () => {
    const harness = createHarness({ connected: false });
    harness.startAndAttach([]);
    expect(harness.transport.getState()).toEqual({ kind: "waiting_for_connection" });

    harness.recording.append(new Uint8Array([1, 2, 3]));
    harness.recording.append(new Uint8Array([4, 5, 6]));
    harness.confirm();

    expect(harness.transport.getState()).toEqual({ kind: "waiting_for_connection" });
    expect(harness.clock.scheduledDelays).toEqual([]);
    expect(harness.client.starts).toHaveLength(0);

    harness.client.setConnectionState({ status: "connected" });
    await harness.waitForState((s) => s.kind === "completed");

    expect(harness.transport.getState()).toEqual({ kind: "completed", text: "transcribed text" });
    expect(harness.client.chunks.map((c) => c.seq)).toEqual([0, 1]);
    expect(harness.client.finishes).toEqual([{ id: "d1", finalSeq: 1 }]);
  });

  it("treats disconnect errors (async reject or sync throw) as waiting_for_connection without burning retries", async () => {
    const harness = createHarness();
    let failStartOnce = true;
    let throwChunkOnce = true;

    harness.client.startHandler = () => {
      if (!failStartOnce) {
        return Promise.resolve();
      }
      failStartOnce = false;
      return Promise.reject(new FakeDisconnectError("Start disconnected"));
    };
    harness.client.chunkHandler = () => {
      if (!throwChunkOnce) {
        return Promise.resolve();
      }
      throwChunkOnce = false;
      throw new FakeDisconnectError("Chunk disconnected");
    };

    harness.startAndAttach();
    await harness.waitForState((s) => s.kind === "waiting_for_connection");

    harness.client.setConnectionState({ status: "connected" });
    await harness.client.waitFor(() => harness.client.starts.length === 2);
    await harness.waitForState((s) => s.kind === "waiting_for_connection");

    harness.client.setConnectionState({ status: "connected" });
    await harness.client.waitFor(() => harness.client.chunksFor("d3").length === 1);

    expect(harness.clock.scheduledDelays).toEqual([]);
    expect(harness.transport.getState()).toEqual({ kind: "streaming" });
    expect(harness.client.starts.map((s) => s.id)).toEqual(["d1", "d2", "d3"]);
  });

  it("recovers paused_after_retries via reconnect, fresh retry budget on confirm, manual retry after failed, and setClient swaps", async () => {
    const harness = createHarness();
    let shouldFailStart = true;
    harness.client.startHandler = () =>
      shouldFailStart
        ? Promise.reject(new DictationStreamError("Server unavailable", { retryable: true }))
        : Promise.resolve();

    harness.startAndAttach();
    for (const [index, delay] of [1000, 2000, 4000].entries()) {
      await harness.waitForState((s) => s.kind === "retrying" && s.attempt === index + 1);
      harness.clock.advanceBy(delay);
    }
    await harness.waitForState((s) => s.kind === "paused_after_retries");

    // Reconnect recovers retryable paused_after_retries.
    shouldFailStart = false;
    harness.client.setConnectionState({ status: "connected" });
    await harness.waitForState((s) => s.kind === "streaming");

    // Swapping client to null pauses, and swapping to a connected replacement resumes once.
    harness.transport.setClient(null);
    expect(harness.transport.getState()).toEqual({ kind: "waiting_for_connection" });
    const replacement = new FakeTransportClient(true);
    harness.transport.setClient(replacement);
    await replacement.waitFor(() => replacement.chunks.length === 1);
    expect(replacement.starts).toHaveLength(1);
    expect(harness.transport.getState()).toEqual({ kind: "streaming" });

    // Confirm gets a fresh 1 + 3 retry budget; exhausting transitions to failed; manual retry recovers.
    let shouldFailFinish = true;
    replacement.finishHandler = (id) =>
      shouldFailFinish
        ? Promise.reject(new DictationStreamError("Worker busy", { retryable: true }))
        : Promise.resolve({ dictationId: id, text: "recovered on manual retry" });

    harness.clock.scheduledDelays.length = 0;
    harness.confirm();
    for (const [index, delay] of [1000, 2000, 4000].entries()) {
      await harness.waitForState((s) => s.kind === "retrying" && s.attempt === index + 1);
      harness.clock.advanceBy(delay);
    }
    await harness.waitForState((s) => s.kind === "failed");
    expect(harness.clock.scheduledDelays).toEqual([1000, 2000, 4000]);

    shouldFailFinish = false;
    harness.transport.requestFinalizeWithFreshRetryBudget();
    await harness.waitForState((s) => s.kind === "completed");
    expect(harness.transport.getState()).toEqual({
      kind: "completed",
      text: "recovered on manual retry",
    });
  });

  it("yields between large replay batches and stops cleanly if cancelled mid-yield", async () => {
    const manyChunks = Array.from({ length: 140 }, (_, seq) => new Uint8Array([seq & 0xff]));
    const harness = createHarness({ connected: false });
    harness.startAndAttach(manyChunks);
    harness.client.setConnectionState({ status: "connected" });
    await harness.clock.waitForPendingCount(1);

    expect(harness.client.chunks).toHaveLength(128);
    harness.clock.advanceBy(0);
    await harness.client.waitFor(() => harness.client.chunks.length === 140);

    const cancelled = createHarness({ connected: false });
    cancelled.startAndAttach(manyChunks);
    cancelled.client.setConnectionState({ status: "connected" });
    await cancelled.clock.waitForPendingCount(1);

    cancelled.transport.cancel();
    expect(cancelled.clock.pendingCount).toBe(0);
    cancelled.clock.advanceBy(10);
    expect(cancelled.client.chunks).toHaveLength(128);
    expect(cancelled.transport.getState()).toEqual({ kind: "idle" });
  });

  it("handles zero-chunk confirm as empty(no-audio) and whitespace transcript as empty(no-transcript)", async () => {
    const zero = createHarness();
    zero.startAndAttach([]);
    await zero.waitForState((s) => s.kind === "streaming");
    zero.confirm();

    expect(zero.transport.getState()).toEqual({ kind: "empty", reason: "no-audio" });
    expect(zero.client.finishes).toEqual([]);
    expect(zero.client.cancels).toEqual(["d1"]);

    const emptyText = createHarness();
    let returnEmpty = true;
    emptyText.client.finishHandler = async (id) => ({
      dictationId: id,
      text: returnEmpty ? "   \n\t  " : "actual speech",
    });

    emptyText.startAndAttach([new Uint8Array([7, 8, 9])]);
    await emptyText.waitForState((s) => s.kind === "streaming");
    emptyText.confirm();
    await emptyText.waitForState((s) => s.kind === "empty");

    expect(emptyText.transport.getState()).toEqual({ kind: "empty", reason: "no-transcript" });
    expect(emptyText.recording.getChunkCount()).toBe(1);

    returnEmpty = false;
    emptyText.transport.requestFinalizeWithFreshRetryBudget();
    await emptyText.waitForState((s) => s.kind === "completed");
    expect(emptyText.transport.getState()).toEqual({ kind: "completed", text: "actual speech" });
  });

  it("cancels pending timers, ignores stale promises, and cleans up subscriptions on cancel/reset/dispose", async () => {
    const harness = createHarness();
    const startDeferred = createDeferred<void>();

    harness.client.startHandler = () =>
      Promise.reject(new DictationStreamError("Temporary error", { retryable: true }));
    harness.startAndAttach();
    await harness.clock.waitForPendingCount(1);

    harness.transport.cancel();
    expect(harness.transport.getState()).toEqual({ kind: "idle" });
    expect(harness.clock.pendingCount).toBe(0);

    const startsAfterCancel = harness.client.starts.length;
    harness.clock.advanceBy(10_000);
    expect(harness.client.starts.length).toBe(startsAfterCancel);

    harness.client.startHandler = () => startDeferred.promise;
    harness.transport.attach(harness.recording.asReader());
    await harness.client.waitFor(() => harness.client.starts.length === startsAfterCancel + 1);
    harness.transport.cancel();
    expect(harness.client.cancels).toContain("d2");

    const statesAfterCancel: TransportState["kind"][] = [];
    const unsubscribeStates = harness.transport.subscribe((next) =>
      statesAfterCancel.push(next.kind),
    );
    startDeferred.reject(new DictationStreamError("Stale failure", { retryable: false }));
    await startDeferred.promise.catch(() => undefined);
    expect(harness.transport.getState()).toEqual({ kind: "idle" });

    harness.client.startHandler = async () => undefined;
    harness.transport.attach(harness.recording.asReader());
    await harness.waitForState((s) => s.kind === "streaming");
    harness.confirm();
    await harness.waitForState((s) => s.kind === "completed");
    unsubscribeStates();
    expect(statesAfterCancel).toEqual(["starting", "streaming", "finalizing", "completed"]);

    const cancelsBeforeReset = harness.client.cancels.length;
    harness.transport.reset();
    expect(harness.transport.getState()).toEqual({ kind: "idle" });
    expect(harness.client.cancels.length).toBe(cancelsBeforeReset);

    expect(harness.client.listenerCounts).toEqual({ connection: 1, events: 1 });
    harness.transport.dispose();
    expect(harness.client.listenerCounts).toEqual({ connection: 0, events: 0 });
  });

  it("keeps usable partial text on empty final response and isolates partials across stream generations", async () => {
    const partialFallback = createHarness();
    const partials: string[] = [];
    partialFallback.transport.subscribePartial((text) => partials.push(text));
    partialFallback.client.finishHandler = async (id) => ({ dictationId: id, text: "" });

    partialFallback.startAndAttach([new Uint8Array([1, 2])]);
    await partialFallback.waitForState((s) => s.kind === "streaming");
    partialFallback.client.emitPartial("d1", " recognized words ");
    expect(partials).toEqual([" recognized words "]);

    partialFallback.confirm();
    await partialFallback.waitForState((s) => s.kind === "completed");
    expect(partialFallback.transport.getState()).toEqual({
      kind: "completed",
      text: "recognized words",
    });

    // Generation scoping: a partial from failed stream d1 must never leak into an empty stream d2.
    const scoped = createHarness();
    const scopedPartials: string[] = [];
    scoped.transport.subscribePartial((text) => scopedPartials.push(text));
    scoped.client.finishHandler = async (id) => ({ dictationId: id, text: "   " });

    scoped.startAndAttach([new Uint8Array([3, 4]), new Uint8Array([5, 6])]);
    await scoped.waitForState((s) => s.kind === "streaming");
    scoped.client.emitPartial("d1", "stale partial from d1");
    scoped.client.emitStreamError("d1", "Transient failure", true);
    await scoped.waitForState((s) => s.kind === "retrying");

    scoped.clock.advanceBy(1000);
    await scoped.waitForState((s) => s.kind === "streaming");
    // Late partial carrying old stream d1's id must be ignored while d2 is active.
    scoped.client.emitPartial("d1", "late stale partial from d1");
    expect(scopedPartials).toEqual(["stale partial from d1"]);

    scoped.confirm();
    await scoped.waitForState((s) => s.kind === "empty");
    expect(scoped.transport.getState()).toEqual({ kind: "empty", reason: "no-transcript" });
    expect(scoped.recording.getChunkCount()).toBe(2);

    // Repeated empty retries keep the recording intact until a retry finally returns text.
    scoped.transport.requestFinalizeWithFreshRetryBudget();
    await scoped.waitForState((s) => s.kind === "finalizing");
    await scoped.waitForState((s) => s.kind === "empty");
    expect(scoped.recording.getChunkCount()).toBe(2);

    scoped.client.finishHandler = async (id) => ({ dictationId: id, text: " recovered " });
    scoped.transport.requestFinalizeWithFreshRetryBudget();
    await scoped.waitForState((s) => s.kind === "completed");
    expect(scoped.transport.getState()).toEqual({ kind: "completed", text: "recovered" });
  });

  it("handles capture interruption with buffered audio via failCapture and retries on one unified path", async () => {
    const withAudio = createHarness();
    withAudio.client.finishHandler = async (id) => ({
      dictationId: id,
      text: "recovered after interruption",
    });

    withAudio.startAndAttach([new Uint8Array([1, 2]), new Uint8Array([3, 4])]);
    await withAudio.waitForState((s) => s.kind === "streaming");

    failDictationCapture(
      withAudio.recording,
      withAudio.transport,
      "Dictation was interrupted by another audio source.",
    );

    expect(withAudio.recording.getPhase()).toBe("stopped");
    expect(withAudio.client.cancels).toEqual(["d1"]);
    expect(withAudio.transport.getState()).toEqual({
      kind: "failed",
      cause: "capture",
      reason: "Dictation was interrupted by another audio source.",
      retryable: true,
    });
    expect(withAudio.recording.getChunkCount()).toBe(2);

    // Reconnect does not auto-retry an explicit capture failure; user Retry drives it.
    withAudio.client.setConnectionState({ status: "disconnected" });
    withAudio.client.setConnectionState({ status: "connected" });
    expect(withAudio.client.starts).toHaveLength(1);
    expect(withAudio.transport.getState().kind).toBe("failed");

    withAudio.transport.requestFinalizeWithFreshRetryBudget();
    await withAudio.waitForState((s) => s.kind === "completed");
    expect(withAudio.transport.getState()).toEqual({
      kind: "completed",
      text: "recovered after interruption",
    });
    expect(withAudio.client.chunksFor("d2").map((c) => c.seq)).toEqual([0, 1]);

    // Capture interruption with zero buffered chunks cancels active stream, discards recording, and returns to idle.
    const withoutAudio = createHarness();
    withoutAudio.startAndAttach([]);
    await withoutAudio.waitForState((s) => s.kind === "streaming");
    failDictationCapture(
      withoutAudio.recording,
      withoutAudio.transport,
      "Dictation was interrupted by another audio source.",
    );
    expect(withoutAudio.recording.getPhase()).toBe("idle");
    expect(withoutAudio.client.cancels).toEqual(["d1"]);
    expect(withoutAudio.transport.getState()).toEqual({ kind: "idle" });
  });
});
