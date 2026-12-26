import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import pino from "pino";

import {
  DictationStreamManager,
  type DictationStreamOutboundMessage,
} from "./dictation-stream-manager.js";
import { loadPersistedConfig } from "../persisted-config.js";
import { resolveSpeechConfig } from "../speech/speech-config-resolver.js";
import type {
  SpeechToTextProvider,
  StreamingTranscriptionSession,
} from "../speech/speech-provider.js";

class FakeRealtimeSession extends EventEmitter implements StreamingTranscriptionSession {
  connected = false;
  appended: Buffer[] = [];
  commitCalls = 0;
  clearCalls = 0;
  closed = false;
  requiredSampleRate = 24000;

  async connect(): Promise<void> {
    this.connected = true;
  }

  appendPcm16(pcm16le: Buffer): void {
    this.appended.push(pcm16le);
  }

  commit(): void {
    this.commitCalls += 1;
  }

  clear(): void {
    this.clearCalls += 1;
  }

  close(): void {
    this.closed = true;
  }

  emitCommitted(segmentId: string): void {
    this.emit("committed", { segmentId, previousSegmentId: null });
  }

  emitTranscript(segmentId: string, transcript: string, isFinal: boolean): void {
    this.emit("transcript", { segmentId, transcript, isFinal });
  }

  emitError(message: string): void {
    this.emit("error", new Error(message));
  }
}

class FakeSttProvider implements SpeechToTextProvider {
  public readonly id = "fake";
  public lastLanguage?: string;
  public lastPrompt?: string;
  constructor(private readonly session: FakeRealtimeSession) {}
  createSession(
    params: Parameters<SpeechToTextProvider["createSession"]>[0],
  ): StreamingTranscriptionSession {
    this.lastLanguage = params.language;
    this.lastPrompt = params.prompt;
    return this.session;
  }
}

class SyncFinalSession extends FakeRealtimeSession {
  override commit(): void {
    this.commitCalls += 1;
    const segmentId = `seg-${this.commitCalls}`;
    this.emitCommitted(segmentId);
    this.emitTranscript(segmentId, `transcript ${this.commitCalls}`, true);
  }
}

const buildPcmBase64 = (sampleValue: number, sampleCount: number): string => {
  const samples = new Int16Array(sampleCount);
  samples.fill(sampleValue);
  return Buffer.from(samples.buffer).toString("base64");
};

const tick = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("DictationStreamManager (finish buffer-too-small tolerance)", () => {
  const env = {
    dictationDebug: process.env.PASEO_DICTATION_DEBUG,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    process.env.PASEO_DICTATION_DEBUG = "false";
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env.PASEO_DICTATION_DEBUG = env.dictationDebug;
  });

  it("treats buffer-too-small as benign and finalizes with existing transcripts", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d1", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d1",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.emitTranscript("seg-1", "hello world", true);

    await manager.handleFinish("d1", 0);
    await tick();

    session.emitError(
      "Error committing input audio buffer: buffer too small. Expected at least 100ms of audio, but buffer only has 0.00ms of audio.",
    );
    await tick();

    const final = emitted.find((msg) => msg.type === "dictation_stream_final");
    const error = emitted.find((msg) => msg.type === "dictation_stream_error");
    expect(error).toBeUndefined();
    expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello world");
    expect(session.closed).toBe(true);
  });

  it("restarts the finish timeout whenever a pending segment's final text arrives", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d-slow", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-slow",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });
    // Three committed segments are still waiting for their text, as on a busy machine.
    session.emitCommitted("seg-1");
    session.emitCommitted("seg-2");
    session.emitCommitted("seg-3");

    await manager.handleFinish("d-slow", 0);
    const accepted = emitted.find((msg) => msg.type === "dictation_stream_finish_accepted");
    if (!accepted) {
      throw new Error("Expected dictation_stream_finish_accepted");
    }
    const { timeoutMs } = accepted.payload as { timeoutMs: number };

    // Each segment takes 30 s, twice its 15 s share, so the whole recording
    // takes longer than the first deadline while still making steady progress.
    const perSegmentMs = 30_000;
    expect(perSegmentMs * 3).toBeGreaterThan(timeoutMs);
    for (const segmentId of ["seg-1", "seg-2", "seg-3"]) {
      await vi.advanceTimersByTimeAsync(perSegmentMs);
      session.emitTranscript(segmentId, segmentId, true);
      await tick();
    }
    // Finishing committed the tail audio as one more segment.
    session.emitCommitted("seg-tail");
    session.emitTranscript("seg-tail", "tail", true);
    await tick();

    expect(emitted.filter((msg) => msg.type === "dictation_stream_error")).toEqual([]);
    expect(emitted.find((msg) => msg.type === "dictation_stream_final")?.payload).toMatchObject({
      dictationId: "d-slow",
      text: "seg-1 seg-2 seg-3 tail",
    });
  });

  it("still fails the finish when transcription stops making progress", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d-stalled", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-stalled",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });
    session.emitCommitted("seg-1");
    session.emitCommitted("seg-2");

    await manager.handleFinish("d-stalled", 0);
    session.emitTranscript("seg-1", "first", true);
    await tick();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

    expect(emitted.find((msg) => msg.type === "dictation_stream_error")?.payload).toMatchObject({
      dictationId: "d-stalled",
      error: "Timed out waiting for final transcription",
      retryable: true,
    });
  });
});

describe("DictationStreamManager (provider-agnostic provider)", () => {
  function resolveDictationLanguage(params: {
    env?: NodeJS.ProcessEnv;
    persisted?: unknown;
  }): string | undefined {
    const home = mkdtempSync(path.join(tmpdir(), "stt-language-"));
    try {
      writeFileSync(path.join(home, "config.json"), JSON.stringify(params.persisted ?? {}));
      const result = resolveSpeechConfig({
        paseoHome: home,
        env: params.env ?? {},
        persisted: loadPersistedConfig(home),
      });
      return result.speech.sttLanguages.dictation;
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  async function startWithResolvedDictationLanguage(params: {
    env?: NodeJS.ProcessEnv;
    persisted?: unknown;
  }): Promise<FakeSttProvider> {
    const session = new FakeRealtimeSession();
    const sttProvider = new FakeSttProvider(session);
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: () => {},
      sessionId: "s1",
      stt: sttProvider,
      language: resolveDictationLanguage(params),
    });

    await manager.handleStart("d-lang", "audio/pcm;rate=24000;bits=16");
    return sttProvider;
  }

  it("lets the provider detect the language when dictation language is unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({});

    expect(sttProvider.lastLanguage).toBeUndefined();
  });

  it("uses PASEO_DICTATION_LANGUAGE when set", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "pt",
      } as NodeJS.ProcessEnv,
    });

    expect(sttProvider.lastLanguage).toBe("pt");
  });

  it("treats empty PASEO_DICTATION_LANGUAGE as unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "  ",
      } as NodeJS.ProcessEnv,
    });

    expect(sttProvider.lastLanguage).toBeUndefined();
  });

  it("uses settings dictation STT language when env var is unset", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      persisted: {
        features: {
          dictation: {
            stt: {
              language: "fr",
            },
          },
        },
      },
    });

    expect(sttProvider.lastLanguage).toBe("fr");
  });

  it("uses env dictation language over settings dictation STT language", async () => {
    const sttProvider = await startWithResolvedDictationLanguage({
      env: {
        PASEO_DICTATION_LANGUAGE: "pt",
      } as NodeJS.ProcessEnv,
      persisted: {
        features: {
          dictation: {
            stt: {
              language: "fr",
            },
          },
        },
      },
    });

    expect(sttProvider.lastLanguage).toBe("pt");
  });

  it("does not require OPENAI_API_KEY", async () => {
    const original = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;

    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
      });

      await manager.handleStart("d-local", "audio/pcm;rate=16000;bits=16");

      expect(session.connected).toBe(true);
      expect(emitted.find((msg) => msg.type === "dictation_stream_error")).toBeUndefined();
    } finally {
      if (original !== undefined) {
        process.env.OPENAI_API_KEY = original;
      } else {
        delete process.env.OPENAI_API_KEY;
      }
    }
  });

  it("auto-commits while streaming and assembles final transcript in segment order", async () => {
    const originalDebug = process.env.PASEO_DICTATION_DEBUG;
    process.env.PASEO_DICTATION_DEBUG = "false";

    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
        autoCommitSeconds: 1,
      });

      await manager.handleStart("d-segmented", "audio/pcm;rate=24000;bits=16");

      await manager.handleChunk({
        dictationId: "d-segmented",
        seq: 0,
        audioBase64: buildPcmBase64(2000, 24000),
        format: "audio/pcm;rate=24000;bits=16",
      });
      expect(session.commitCalls).toBe(1);

      session.emitCommitted("seg-1");
      session.emitTranscript("seg-1", "hello", true);

      await manager.handleChunk({
        dictationId: "d-segmented",
        seq: 1,
        audioBase64: buildPcmBase64(2000, 12000),
        format: "audio/pcm;rate=24000;bits=16",
      });

      await manager.handleFinish("d-segmented", 1);
      expect(session.commitCalls).toBe(2);

      session.emitCommitted("seg-2");
      session.emitTranscript("seg-2", "world", true);
      await tick();

      const final = emitted.find((msg) => msg.type === "dictation_stream_final");
      expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello world");
    } finally {
      if (originalDebug === undefined) {
        delete process.env.PASEO_DICTATION_DEBUG;
      } else {
        process.env.PASEO_DICTATION_DEBUG = originalDebug;
      }
    }
  });

  it("waits for an in-flight auto-commit before finalizing", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
    });

    await manager.handleStart("d-delayed-auto-commit", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-delayed-auto-commit",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    expect(session.commitCalls).toBe(1);

    await manager.handleFinish("d-delayed-auto-commit", 0);
    await tick();

    expect(emitted.find((message) => message.type === "dictation_stream_final")).toBeUndefined();
    expect(session.closed).toBe(false);

    session.emitCommitted("seg-tail");
    session.emitTranscript("seg-tail", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe("the final words");
    expect(session.closed).toBe(true);
  });

  it("commits tail audio appended while an auto-commit is in flight", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
    });

    await manager.handleStart("d-tail-during-commit", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-tail-during-commit",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleChunk({
      dictationId: "d-tail-during-commit",
      seq: 1,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.emitCommitted("seg-first");
    session.emitTranscript("seg-first", "the beginning", true);
    await manager.handleFinish("d-tail-during-commit", 1);

    expect(session.commitCalls).toBe(2);

    session.emitCommitted("seg-tail");
    session.emitTranscript("seg-tail", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe(
      "the beginning the final words",
    );
  });

  it("does not wait for an abandoned partial after clearing mid-stream silence", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (message) => emitted.push(message),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
    });

    await manager.handleStart("d-cleared-partial", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    session.emitCommitted("seg-first");
    session.emitTranscript("seg-first", "the beginning", true);

    session.emitTranscript("seg-abandoned", "quiet partial", false);
    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 1,
      audioBase64: buildPcmBase64(0, 24000),
      format: "audio/pcm;rate=24000;bits=16",
    });
    expect(session.clearCalls).toBe(1);

    await manager.handleChunk({
      dictationId: "d-cleared-partial",
      seq: 2,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleFinish("d-cleared-partial", 2);
    session.emitCommitted("seg-final");
    session.emitTranscript("seg-final", "the final words", true);
    await tick();

    const final = emitted.find((message) => message.type === "dictation_stream_final");
    expect((final?.payload as { text?: string } | undefined)?.text).toBe(
      "the beginning the final words",
    );
    expect(session.closed).toBe(true);
  });

  it("adapts finish timeout based on pending committed segments", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d-timeout", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-timeout",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    // Simulate a committed segment whose final transcript is still pending.
    session.emitCommitted("seg-pending");

    await manager.handleFinish("d-timeout", 0);

    const finishAccepted = emitted.find((msg) => msg.type === "dictation_stream_finish_accepted");
    expect(finishAccepted).toBeDefined();
    expect(
      (finishAccepted?.payload as { timeoutMs?: number } | undefined)?.timeoutMs,
    ).toBeGreaterThan(5000);
  });

  it("does not extend the finish timeout for abandoned non-final transcripts", async () => {
    const session = new FakeRealtimeSession();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 5000,
    });

    await manager.handleStart("d-uncommitted-timeout", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-uncommitted-timeout",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "hello", true);
    session.emitTranscript("seg-dangling", "hel", false);

    await manager.handleFinish("d-uncommitted-timeout", 0);

    const finishAccepted = emitted.find((msg) => msg.type === "dictation_stream_finish_accepted");
    expect(finishAccepted).toBeDefined();
    expect((finishAccepted?.payload as { timeoutMs?: number } | undefined)?.timeoutMs).toBe(20_000);
  });

  it("drops dangling uncommitted non-final transcripts when finishing after silence tail clear", async () => {
    vi.useFakeTimers();
    const previousDebug = process.env.PASEO_DICTATION_DEBUG;
    process.env.PASEO_DICTATION_DEBUG = "false";
    try {
      const session = new FakeRealtimeSession();
      const emitted: Array<{ type: string; payload: unknown }> = [];
      const manager = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emitted.push(msg),
        sessionId: "s1",
        stt: new FakeSttProvider(session),
        finalTimeoutMs: 5000,
        autoCommitSeconds: 1,
      });

      await manager.handleStart("d-clear-tail", "audio/pcm;rate=24000;bits=16");
      await manager.handleChunk({
        dictationId: "d-clear-tail",
        seq: 0,
        audioBase64: buildPcmBase64(2000, 24000),
        format: "audio/pcm;rate=24000;bits=16",
      });

      session.emitCommitted("seg-1");
      session.emitTranscript("seg-1", "hello", true);

      await manager.handleChunk({
        dictationId: "d-clear-tail",
        seq: 1,
        audioBase64: buildPcmBase64(0, 2400),
        format: "audio/pcm;rate=24000;bits=16",
      });
      session.emitTranscript("seg-dangling", "", false);

      await manager.handleFinish("d-clear-tail", 1);
      await tick();
      await vi.advanceTimersByTimeAsync(5_100);
      await tick();

      const final = emitted.find((msg) => msg.type === "dictation_stream_final");
      const error = emitted.find((msg) => msg.type === "dictation_stream_error");
      expect(session.clearCalls).toBeGreaterThan(0);
      expect(error).toBeUndefined();
      expect((final?.payload as { text?: string } | undefined)?.text).toBe("hello");
    } finally {
      process.env.PASEO_DICTATION_DEBUG = previousDebug;
      vi.useRealTimers();
    }
  });

  it("emits one final transcript when synchronous STT events re-enter finalization", async () => {
    const session = new SyncFinalSession();
    const idle = Promise.withResolvers<void>();
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      onIdle: idle.resolve,
      autoCommitSeconds: 0,
    });

    await manager.handleStart("d-sync-final", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-sync-final",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    await manager.handleFinish("d-sync-final", 0);
    await idle.promise;

    const finals = emitted.filter((msg) => msg.type === "dictation_stream_final");
    expect(finals).toHaveLength(1);
    expect((finals[0]?.payload as { text?: string } | undefined)?.text).toBe("transcript 1");
  });
});

const flushTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class GatedRealtimeSession extends FakeRealtimeSession {
  readonly connectGate = Promise.withResolvers<void>();
  private readonly connectPromise: Promise<void>;
  closeCalls = 0;

  constructor(
    private readonly options: {
      resolvedSampleRate?: number;
      connectError?: Error;
    } = {},
  ) {
    super();
    this.connectPromise = this.connectGate.promise.then(() => {
      if (this.options.connectError) {
        throw this.options.connectError;
      }
      if (this.options.resolvedSampleRate !== undefined) {
        this.requiredSampleRate = this.options.resolvedSampleRate;
      }
      this.connected = true;
      return undefined;
    });
  }

  override connect(): Promise<void> {
    return this.connectPromise;
  }

  async resolveAndFlush(): Promise<void> {
    this.connectGate.resolve();
    await this.connectPromise.catch(() => undefined);
    await flushTurn();
  }

  override close(): void {
    this.closeCalls += 1;
    super.close();
  }
}

it("cancellation during STT bootstrap closes the producer and emits no late ack or error", async () => {
  const session = new GatedRealtimeSession();
  const messages: DictationStreamOutboundMessage[] = [];
  const manager = new DictationStreamManager({
    logger: pino({ level: "silent" }),
    emit: (message) => messages.push(message),
    sessionId: "cancel-bootstrap",
    stt: new FakeSttProvider(session),
  });
  await manager.handleStart("dictation", "audio/pcm;rate=24000;bits=16");
  await manager.handleChunk({
    dictationId: "dictation",
    seq: 0,
    audioBase64: buildPcmBase64(2000, 120),
    format: "audio/pcm;rate=24000;bits=16",
  });
  manager.handleCancel("dictation");
  expect(session.closed).toBe(true);
  expect(session.closeCalls).toBe(1);
  await session.resolveAndFlush();
  expect(session.appended).toEqual([]);
  expect(messages).toEqual([
    { type: "dictation_stream_ack", payload: { dictationId: "dictation", ackSeq: -1 } },
    { type: "dictation_stream_ack", payload: { dictationId: "dictation", ackSeq: -1 } },
  ]);
  expect(session.closeCalls).toBe(1);
  manager.cleanupAll();
});

function acksFrom(emitted: DictationStreamOutboundMessage[]): number[] {
  return emitted.flatMap((msg) =>
    msg.type === "dictation_stream_ack" ? [msg.payload.ackSeq] : [],
  );
}

function finalsFrom(emitted: DictationStreamOutboundMessage[]): string[] {
  return emitted.flatMap((msg) =>
    msg.type === "dictation_stream_final" ? [msg.payload.text] : [],
  );
}

function errorsFrom(
  emitted: DictationStreamOutboundMessage[],
): Array<Extract<DictationStreamOutboundMessage, { type: "dictation_stream_error" }>["payload"]> {
  return emitted.flatMap((msg) => (msg.type === "dictation_stream_error" ? [msg.payload] : []));
}

describe("DictationStreamManager (non-blocking start)", () => {
  beforeEach(() => {
    process.env.PASEO_DICTATION_DEBUG = "false";
  });

  afterEach(() => {
    delete process.env.PASEO_DICTATION_DEBUG;
  });

  it("rejects explicit invalid sample rates before creating an STT session", async () => {
    let createCalls = 0;
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "invalid-rate",
      stt: {
        id: "counting",
        createSession: () => {
          createCalls += 1;
          return new FakeRealtimeSession();
        },
      },
    });

    for (const format of [
      "audio/pcm;rate=;bits=16",
      "audio/pcm;rate=0;bits=16",
      "audio/pcm;rate=-16000;bits=16",
      "audio/pcm;rate=abc;bits=16",
    ]) {
      await manager.handleStart(`d-${format}`, format);
    }

    expect(createCalls).toBe(0);
    expect(emitted).toEqual([
      {
        type: "dictation_stream_error",
        payload: {
          dictationId: "d-audio/pcm;rate=;bits=16",
          error: "Invalid dictation input rate in format: audio/pcm;rate=;bits=16",
          retryable: false,
        },
      },
      {
        type: "dictation_stream_error",
        payload: {
          dictationId: "d-audio/pcm;rate=0;bits=16",
          error: "Invalid dictation input rate in format: audio/pcm;rate=0;bits=16",
          retryable: false,
        },
      },
      {
        type: "dictation_stream_error",
        payload: {
          dictationId: "d-audio/pcm;rate=-16000;bits=16",
          error: "Invalid dictation input rate in format: audio/pcm;rate=-16000;bits=16",
          retryable: false,
        },
      },
      {
        type: "dictation_stream_error",
        payload: {
          dictationId: "d-audio/pcm;rate=abc;bits=16",
          error: "Invalid dictation input rate in format: audio/pcm;rate=abc;bits=16",
          retryable: false,
        },
      },
    ]);
    expect(manager.hasDemand).toBe(false);

    // An omitted rate parameter still defaults to 16 kHz.
    await manager.handleStart("d-omitted", "audio/pcm;bits=16");
    expect(createCalls).toBe(1);
    expect(emitted.at(-1)).toEqual({
      type: "dictation_stream_ack",
      payload: { dictationId: "d-omitted", ackSeq: -1 },
    });
    manager.cleanupAll();
  });

  it("emits dictation_stream_ack(-1) immediately before a slow stt.connect() resolves", async () => {
    const session = new GatedRealtimeSession();
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "slow-start",
      stt: new FakeSttProvider(session),
    });

    await manager.handleStart("d-slow", "audio/pcm;rate=24000;bits=16");

    expect(session.connected).toBe(false);
    expect(manager.hasDemand).toBe(true);
    expect(emitted).toEqual([
      { type: "dictation_stream_ack", payload: { dictationId: "d-slow", ackSeq: -1 } },
    ]);

    session.connectGate.resolve();
    await vi.waitFor(() => {
      expect(session.connected).toBe(true);
    });

    expect(emitted.filter((msg) => msg.type === "dictation_stream_error")).toEqual([]);
    manager.cleanupAll();
  });

  it("buffers out-of-order early chunks while stt.connect() is pending and flushes in seq order using resolved sample rate", async () => {
    const session = new GatedRealtimeSession({ resolvedSampleRate: 24000 });
    session.requiredSampleRate = 16000;
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "early-chunks",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 0,
    });

    await manager.handleStart("d-early", "audio/pcm;rate=24000;bits=16");

    // Arrive out of order while connect() is still pending.
    await manager.handleChunk({
      dictationId: "d-early",
      seq: 1,
      audioBase64: buildPcmBase64(2000, 120),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleChunk({
      dictationId: "d-early",
      seq: 0,
      audioBase64: buildPcmBase64(1000, 120),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleChunk({
      dictationId: "d-early",
      seq: 2,
      audioBase64: buildPcmBase64(3000, 120),
      format: "audio/pcm;rate=24000;bits=16",
    });

    expect(session.appended).toEqual([]);
    expect(acksFrom(emitted)).toEqual([-1, -1, -1, -1]);

    session.connectGate.resolve();
    await vi.waitFor(() => {
      expect(acksFrom(emitted).at(-1)).toBe(2);
    });

    // Since inputRate (24000) matches resolved requiredSampleRate (24000), samples pass through unresampled in seq order.
    expect(session.appended.map((buf) => buf.readInt16LE(0))).toEqual([1000, 2000, 3000]);

    await manager.handleFinish("d-early", 2);
    expect(session.commitCalls).toBe(1);
    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "early audio preserved", true);

    await vi.waitFor(() => {
      expect(finalsFrom(emitted)).toEqual(["early audio preserved"]);
    });
  });

  it("fails only the affected stream without unhandled rejection when a buffered early chunk has malformed PCM16 bytes", async () => {
    const session = new GatedRealtimeSession({ resolvedSampleRate: 24000 });
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "odd-pcm-chunk",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 0,
    });

    await manager.handleStart("d-odd", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-odd",
      seq: 0,
      audioBase64: Buffer.from([1, 2, 3]).toString("base64"),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.connectGate.resolve();
    await vi.waitFor(() => {
      const errors = errorsFrom(emitted);
      expect(errors).toHaveLength(1);
      expect(errors[0].dictationId).toBe("d-odd");
      expect(errors[0].error).toMatch(/even/i);
    });
    expect(session.closed).toBe(true);
    expect(manager.hasDemand).toBe(false);
  });

  it("waits for pending stt.connect() on handleFinish before flushing, committing, and returning transcript", async () => {
    const session = new GatedRealtimeSession();
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "finish-during-connect",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 0,
    });

    await manager.handleStart("d-finish-early", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-finish-early",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 1200),
      format: "audio/pcm;rate=24000;bits=16",
    });

    let finishSettled = false;
    const finishPromise = manager.handleFinish("d-finish-early", 0).then(() => {
      finishSettled = true;
      return undefined;
    });
    await Promise.resolve();

    expect(finishSettled).toBe(false);
    expect(session.appended).toHaveLength(0);
    expect(session.commitCalls).toBe(0);
    expect(emitted.find((msg) => msg.type === "dictation_stream_finish_accepted")).toBeUndefined();

    session.connectGate.resolve();
    await finishPromise;

    expect(session.appended).toHaveLength(1);
    expect(session.commitCalls).toBe(1);
    expect(emitted.find((msg) => msg.type === "dictation_stream_finish_accepted")).toBeDefined();

    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "finished after connect", true);

    await vi.waitFor(() => {
      expect(finalsFrom(emitted)).toEqual(["finished after connect"]);
      expect(session.closed).toBe(true);
      expect(manager.hasDemand).toBe(false);
    });
  });

  it("still splits a recording that was finished while stt.connect() was pending", async () => {
    const session = new GatedRealtimeSession();
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      finalTimeoutMs: 1000,
      autoCommitSeconds: 1,
    });

    // Three seconds and a half of audio, all of it received before the model is loaded.
    await manager.handleStart("d-long", "audio/pcm;rate=24000;bits=16");
    for (let seq = 0; seq < 7; seq += 1) {
      await manager.handleChunk({
        dictationId: "d-long",
        seq,
        audioBase64: buildPcmBase64(5000, 12000),
        format: "audio/pcm;rate=24000;bits=16",
      });
    }
    const finish = manager.handleFinish("d-long", 6);
    await session.resolveAndFlush();
    await finish;

    expect(session.commitCalls).toBe(4);
    const accepted = emitted.find((msg) => msg.type === "dictation_stream_finish_accepted");
    expect(accepted?.payload).toEqual({ dictationId: "d-long", timeoutMs: 1000 + 4 * 15_000 });

    for (let index = 0; index < 4; index += 1) {
      session.emitCommitted(`seg-${index}`);
      session.emitTranscript(`seg-${index}`, `part${index}`, true);
    }
    await vi.waitFor(() => expect(finalsFrom(emitted)).toEqual(["part0 part1 part2 part3"]));
  });

  it("unblocks pending handleFinish immediately on cancel without hanging or emitting late errors", async () => {
    const session = new GatedRealtimeSession();
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "cancel-finish-wait",
      stt: new FakeSttProvider(session),
    });

    await manager.handleStart("d-cancel-finish", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-cancel-finish",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 1200),
      format: "audio/pcm;rate=24000;bits=16",
    });

    const finishPromise = manager.handleFinish("d-cancel-finish", 0);
    manager.handleCancel("d-cancel-finish");
    await finishPromise;

    await session.resolveAndFlush();

    expect(session.appended).toEqual([]);
    expect(session.closeCalls).toBe(1);
    expect(session.commitCalls).toBe(0);
    expect(emitted.filter((msg) => msg.type !== "dictation_stream_ack")).toEqual([]);
    expect(manager.hasDemand).toBe(false);
  });

  it("emits retryable dictation_stream_error and cleans up when stt.connect() rejects", async () => {
    const session = new GatedRealtimeSession({
      connectError: new Error("Local speech worker failed to load model"),
    });
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "connect-fail",
      stt: new FakeSttProvider(session),
    });

    await manager.handleStart("d-fail", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-fail",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 1200),
      format: "audio/pcm;rate=24000;bits=16",
    });

    session.connectGate.resolve();
    await vi.waitFor(() => {
      expect(emitted).toContainEqual({
        type: "dictation_stream_error",
        payload: {
          dictationId: "d-fail",
          error: "Local speech worker failed to load model",
          retryable: true,
        },
      });
    });

    expect(emitted[0]).toEqual({
      type: "dictation_stream_ack",
      payload: { dictationId: "d-fail", ackSeq: -1 },
    });
    expect(session.closed).toBe(true);
    expect(manager.hasDemand).toBe(false);
  });

  it("ignores a replaced pending STT session without affecting the replacement stream", async () => {
    const first = new GatedRealtimeSession();
    const second = new FakeRealtimeSession();
    const sessions = [first, second];
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "replace-pending",
      stt: { id: "controlled", createSession: () => sessions.shift()! },
    });

    await manager.handleStart("d-same", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-same",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 120),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleStart("d-same", "audio/pcm;rate=24000;bits=16");
    await first.resolveAndFlush();

    expect(first.appended).toEqual([]);
    expect(first.closeCalls).toBe(1);
    expect(second.closed).toBe(false);
    expect(manager.hasDemand).toBe(true);
    expect(emitted.filter((msg) => msg.type === "dictation_stream_error")).toEqual([]);
    manager.cleanupAll();
  });
});

it("closes every dictation stream when one provider cleanup fails", async () => {
  class FailingCloseSession extends FakeRealtimeSession {
    override close(): void {
      super.close();
      throw new Error("provider cleanup failed");
    }
  }
  const first = new FailingCloseSession();
  const second = new FakeRealtimeSession();
  const sessions = [first, second];
  const manager = new DictationStreamManager({
    logger: pino({ level: "silent" }),
    sessionId: "cleanup-failure",
    emit: () => {},
    stt: { id: "controlled", createSession: () => sessions.shift()! },
  });
  await manager.handleStart("first", "audio/pcm;rate=24000;bits=16");
  await manager.handleStart("second", "audio/pcm;rate=24000;bits=16");
  expect(() => manager.cleanupAll()).toThrow();
  expect(first.closed).toBe(true);
  expect(second.closed).toBe(true);
  expect(manager.hasDemand).toBe(false);
});

describe("DictationStreamManager (transcription prompt)", () => {
  const originalPromptEnv = process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT;

  afterEach(() => {
    if (originalPromptEnv === undefined) {
      delete process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT;
    } else {
      process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT = originalPromptEnv;
    }
  });

  const startDictation = async (
    options: { language?: string } = {},
  ): Promise<{ provider: FakeSttProvider; manager: DictationStreamManager }> => {
    const session = new FakeRealtimeSession();
    const provider = new FakeSttProvider(session);
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: () => {},
      sessionId: "prompt",
      stt: provider,
      ...(options.language ? { language: options.language } : {}),
    });
    await manager.handleStart("d1", "audio/pcm;rate=24000;bits=16");
    manager.cleanupAll();
    return { provider, manager };
  };

  it("sends no prompt by default", async () => {
    delete process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT;
    const { provider } = await startDictation();
    expect(provider.lastPrompt).toBeUndefined();
  });

  it("sends no prompt for non-English dictation by default", async () => {
    delete process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT;
    const { provider } = await startDictation({ language: "zh" });
    expect(provider.lastLanguage).toBe("zh");
    expect(provider.lastPrompt).toBeUndefined();
  });

  it("passes an explicit prompt override through", async () => {
    process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT =
      "  Vocabulary: Paseo, Dokploy, Kubernetes.  ";
    const { provider } = await startDictation();
    expect(provider.lastPrompt).toBe("Vocabulary: Paseo, Dokploy, Kubernetes.");
  });

  it.each(["", "   "])("treats a blank override (%j) as no prompt", async (value) => {
    process.env.PASEO_DICTATION_TRANSCRIPTION_PROMPT = value;
    const { provider } = await startDictation();
    expect(provider.lastPrompt).toBeUndefined();
  });
});
