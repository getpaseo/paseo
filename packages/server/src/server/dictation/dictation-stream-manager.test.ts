import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import pino from "pino";
import { WSInboundMessageSchema } from "../messages.js";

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
  preferredAutoCommitSeconds?: number;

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

  it("treats OpenAI too-short error on a committed trailing segment as benign and returns prior transcript", async () => {
    const session = new FakeRealtimeSession();
    session.requiredSampleRate = 16000;
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 15,
    });

    await manager.handleStart("d-short-tail", "audio/pcm;rate=16000;bits=16");
    await manager.handleChunk({
      dictationId: "d-short-tail",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 16000 * 15),
      format: "audio/pcm;rate=16000;bits=16",
    });
    expect(session.commitCalls).toBe(1);
    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "hello world", true);

    // 50ms tail after the 15s boundary
    await manager.handleChunk({
      dictationId: "d-short-tail",
      seq: 1,
      audioBase64: buildPcmBase64(2000, 800),
      format: "audio/pcm;rate=16000;bits=16",
    });
    await manager.handleFinish("d-short-tail", 1);
    expect(session.commitCalls).toBe(2);

    // OpenAISTT emits committed synchronously before the HTTP upload fails with 400
    session.emitCommitted("seg-2");
    session.emitError(
      "STT transcription failed: 400 Audio file is too short. Minimum audio length is 0.1 seconds.",
    );
    await tick();

    expect(errorsFrom(emitted)).toEqual([]);
    expect(finalsFrom(emitted)).toEqual(["hello world"]);
    expect(session.closed).toBe(true);
  });

  it("treats OpenAI minimum audio length error when committed was not emitted yet", async () => {
    const session = new FakeRealtimeSession();
    session.requiredSampleRate = 16000;
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s1",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 0,
    });

    await manager.handleStart("d-min-len", "audio/pcm;rate=16000;bits=16");
    await manager.handleChunk({
      dictationId: "d-min-len",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 800),
      format: "audio/pcm;rate=16000;bits=16",
    });
    await manager.handleFinish("d-min-len", 0);
    session.emitError("Audio length does not meet minimum audio length");
    await tick();

    expect(errorsFrom(emitted)).toEqual([]);
    expect(finalsFrom(emitted)).toEqual([""]);
    expect(session.closed).toBe(true);
  });
});

describe("DictationStreamManager (provider-preferred auto-commit window)", () => {
  const originalAutoCommitEnv = process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS;
  const originalDebugEnv = process.env.PASEO_DICTATION_DEBUG;

  beforeEach(() => {
    vi.useFakeTimers();
    delete process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS;
    process.env.PASEO_DICTATION_DEBUG = "false";
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalAutoCommitEnv === undefined) {
      delete process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS;
    } else {
      process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS = originalAutoCommitEnv;
    }
    if (originalDebugEnv === undefined) {
      delete process.env.PASEO_DICTATION_DEBUG;
    } else {
      process.env.PASEO_DICTATION_DEBUG = originalDebugEnv;
    }
  });

  it("does not slice a 45s recording at 15s when the provider prefers a 600s batch window", async () => {
    const session = new FakeRealtimeSession();
    session.requiredSampleRate = 16000;
    session.preferredAutoCommitSeconds = 600;
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s-batch",
      stt: new FakeSttProvider(session),
    });

    await manager.handleStart("d-batch-45s", "audio/pcm;rate=16000;bits=16");
    for (let seq = 0; seq < 9; seq += 1) {
      await manager.handleChunk({
        dictationId: "d-batch-45s",
        seq,
        audioBase64: buildPcmBase64(2000, 16000 * 5),
        format: "audio/pcm;rate=16000;bits=16",
      });
    }
    expect(session.commitCalls).toBe(0);

    await manager.handleFinish("d-batch-45s", 8);
    expect(session.commitCalls).toBe(1);

    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "full forty five second transcript", true);
    await tick();

    expect(errorsFrom(emitted)).toEqual([]);
    expect(finalsFrom(emitted)).toEqual(["full forty five second transcript"]);
  });

  it("still auto-commits at 15s for a provider preferring 15s", async () => {
    const session = new FakeRealtimeSession();
    session.requiredSampleRate = 16000;
    session.preferredAutoCommitSeconds = 15;
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: () => {},
      sessionId: "s-local",
      stt: new FakeSttProvider(session),
    });

    await manager.handleStart("d-local-45s", "audio/pcm;rate=16000;bits=16");
    for (let seq = 0; seq < 9; seq += 1) {
      await manager.handleChunk({
        dictationId: "d-local-45s",
        seq,
        audioBase64: buildPcmBase64(2000, 16000 * 5),
        format: "audio/pcm;rate=16000;bits=16",
      });
    }

    expect(session.commitCalls).toBe(3);
    manager.cleanupAll();
  });

  it("lets PASEO_DICTATION_AUTO_COMMIT_SECONDS override the provider window", async () => {
    process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS = "15";
    const session = new FakeRealtimeSession();
    session.requiredSampleRate = 16000;
    session.preferredAutoCommitSeconds = 600;
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: () => {},
      sessionId: "s-env-override",
      stt: new FakeSttProvider(session),
    });

    await manager.handleStart("d-env-override", "audio/pcm;rate=16000;bits=16");
    await manager.handleChunk({
      dictationId: "d-env-override",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 16000 * 15),
      format: "audio/pcm;rate=16000;bits=16",
    });

    expect(session.commitCalls).toBe(1);
    manager.cleanupAll();
  });

  it("lets PASEO_DICTATION_AUTO_COMMIT_SECONDS=0 disable auto-commit even when provider sets 15s", async () => {
    process.env.PASEO_DICTATION_AUTO_COMMIT_SECONDS = "0";
    const session = new FakeRealtimeSession();
    session.requiredSampleRate = 16000;
    session.preferredAutoCommitSeconds = 15;
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: () => {},
      sessionId: "s-env-zero",
      stt: new FakeSttProvider(session),
    });

    await manager.handleStart("d-env-zero", "audio/pcm;rate=16000;bits=16");
    await manager.handleChunk({
      dictationId: "d-env-zero",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 16000 * 20),
      format: "audio/pcm;rate=16000;bits=16",
    });

    expect(session.commitCalls).toBe(0);
    manager.cleanupAll();
  });

  it("scales finish timeout and inactivity watchdog for a large single batch commit", async () => {
    const session = new FakeRealtimeSession();
    session.requiredSampleRate = 16000;
    session.preferredAutoCommitSeconds = 600;
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "s-batch-timeout",
      stt: new FakeSttProvider(session),
    });

    await manager.handleStart("d-batch-120s", "audio/pcm;rate=16000;bits=16");
    await manager.handleChunk({
      dictationId: "d-batch-120s",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 16000 * 120),
      format: "audio/pcm;rate=16000;bits=16",
    });

    await manager.handleFinish("d-batch-120s", 0);
    const finishAccepted = emitted.find((msg) => msg.type === "dictation_stream_finish_accepted");
    const timeoutMs =
      finishAccepted?.type === "dictation_stream_finish_accepted"
        ? finishAccepted.payload.timeoutMs
        : 0;
    // 10_000 base + 15_000 (1 segment) + 120 * 1_500 (audio duration) = 205_000ms (> 90s idle default)
    expect(timeoutMs).toBeGreaterThanOrEqual(205_000);

    // Must NOT time out at 90s while the single HTTP upload is still in flight
    await vi.advanceTimersByTimeAsync(150_000);
    expect(errorsFrom(emitted)).toEqual([]);

    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "two minute dictation", true);
    await tick();

    expect(errorsFrom(emitted)).toEqual([]);
    expect(finalsFrom(emitted)).toEqual(["two minute dictation"]);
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
      finalIdleTimeoutMs: 5000,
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
    // 5000 base + 15000 (1 pending committed segment) + 1500 (0.1s rounded up to 1s)
    expect((finishAccepted?.payload as { timeoutMs?: number } | undefined)?.timeoutMs).toBe(21_500);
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

describe("DictationStreamManager (progress-resetting watchdog and debug audio gating)", () => {
  const originalDebugEnv = process.env.PASEO_DICTATION_DEBUG;
  const originalDebugDirEnv = process.env.DICTATION_DEBUG_AUDIO_DIR;

  afterEach(() => {
    vi.useRealTimers();
    if (originalDebugEnv === undefined) {
      delete process.env.PASEO_DICTATION_DEBUG;
    } else {
      process.env.PASEO_DICTATION_DEBUG = originalDebugEnv;
    }
    if (originalDebugDirEnv === undefined) {
      delete process.env.DICTATION_DEBUG_AUDIO_DIR;
    } else {
      process.env.DICTATION_DEBUG_AUDIO_DIR = originalDebugDirEnv;
    }
  });

  it("keeps finalization alive past idle timeout and 5-minute ceiling while segments keep committing and producing transcripts", async () => {
    vi.useFakeTimers();
    process.env.PASEO_DICTATION_DEBUG = "false";

    const session = new FakeRealtimeSession();
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "watchdog-progress",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 1,
    });

    await manager.handleStart("d-long", "audio/pcm;rate=24000;bits=16");
    // Queue 8 one-second segments (8 auto-commits in flight)
    for (let seq = 0; seq < 8; seq += 1) {
      await manager.handleChunk({
        dictationId: "d-long",
        seq,
        audioBase64: buildPcmBase64(2000, 24000),
        format: "audio/pcm;rate=24000;bits=16",
      });
    }
    expect(session.commitCalls).toBe(8);

    await manager.handleFinish("d-long", 7);

    // Advance 60s per segment (480s = 8 minutes total — past both 90s idle and old 5m ceiling)
    for (let seg = 1; seg <= 8; seg += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      session.emitCommitted(`seg-${seg}`);
      await vi.advanceTimersByTimeAsync(1_000);
      session.emitTranscript(`seg-${seg}`, `part${seg}`, true);
    }
    await tick();

    expect(errorsFrom(emitted)).toEqual([]);
    expect(finalsFrom(emitted)).toEqual(["part1 part2 part3 part4 part5 part6 part7 part8"]);
    expect(session.closed).toBe(true);
  });

  it("resets the finalization inactivity watchdog when late chunks are forwarded", async () => {
    vi.useFakeTimers();
    process.env.PASEO_DICTATION_DEBUG = "false";

    const session = new FakeRealtimeSession();
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "watchdog-chunk-progress",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 0,
    });

    await manager.handleStart("d-late-chunks", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-late-chunks",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    // Finish arrives while seq 1 and seq 2 are still in transit
    await manager.handleFinish("d-late-chunks", 2);

    await vi.advanceTimersByTimeAsync(60_000);
    await manager.handleChunk({
      dictationId: "d-late-chunks",
      seq: 1,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });

    // 120s elapsed total (> 90s idle timeout) — still alive because seq 1 reset watchdog
    await vi.advanceTimersByTimeAsync(60_000);
    expect(errorsFrom(emitted)).toEqual([]);

    await manager.handleChunk({
      dictationId: "d-late-chunks",
      seq: 2,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });
    session.emitCommitted("seg-1");
    session.emitTranscript("seg-1", "late chunks delivered", true);
    await tick();

    expect(errorsFrom(emitted)).toEqual([]);
    expect(finalsFrom(emitted)).toEqual(["late chunks delivered"]);
  });

  it("times out stalled finalization after inactivity timeout", async () => {
    vi.useFakeTimers();
    process.env.PASEO_DICTATION_DEBUG = "false";

    const session = new FakeRealtimeSession();
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "watchdog-stalled",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 0,
    });

    await manager.handleStart("d-stall", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-stall",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleFinish("d-stall", 0);

    // Default idle timeout is 90s
    await vi.advanceTimersByTimeAsync(89_999);
    expect(errorsFrom(emitted)).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await tick();
    expect(errorsFrom(emitted)).toEqual([
      {
        dictationId: "d-stall",
        error: "Timed out waiting for final transcription",
        retryable: true,
      },
    ]);
    expect(session.closed).toBe(true);
  });

  it("enforces the hard ceiling even when progress events continue arriving", async () => {
    vi.useFakeTimers();
    process.env.PASEO_DICTATION_DEBUG = "false";

    const session = new FakeRealtimeSession();
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "watchdog-hard-ceiling",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 0,
    });

    await manager.handleStart("d-ceiling", "audio/pcm;rate=24000;bits=16");
    await manager.handleChunk({
      dictationId: "d-ceiling",
      seq: 0,
      audioBase64: buildPcmBase64(2000, 2400),
      format: "audio/pcm;rate=24000;bits=16",
    });
    await manager.handleFinish("d-ceiling", 0);

    // Keep emitting non-final progress every 60s across 29 minutes -> stays alive
    for (let minute = 1; minute <= 29; minute += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      session.emitTranscript("seg-endless", `progress ${minute}`, false);
    }
    expect(errorsFrom(emitted)).toEqual([]);

    // 30-minute hard ceiling fires
    await vi.advanceTimersByTimeAsync(60_000);
    await tick();
    expect(errorsFrom(emitted)).toEqual([
      {
        dictationId: "d-ceiling",
        error: "Timed out waiting for final transcription",
        retryable: true,
      },
    ]);
    expect(session.closed).toBe(true);
  });

  it("buffers debugAudioChunks only when PASEO_DICTATION_DEBUG is enabled", async () => {
    const debugDir = mkdtempSync(path.join(tmpdir(), "dictation-debug-gating-"));
    try {
      process.env.DICTATION_DEBUG_AUDIO_DIR = debugDir;

      // 1. Debug disabled during chunk ingestion: chunks must not be retained in RAM
      process.env.PASEO_DICTATION_DEBUG = "false";
      const sessionDisabled = new SyncFinalSession();
      const emittedDisabled: DictationStreamOutboundMessage[] = [];
      const managerDisabled = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emittedDisabled.push(msg),
        sessionId: "debug-off",
        stt: new FakeSttProvider(sessionDisabled),
        autoCommitSeconds: 0,
      });

      await managerDisabled.handleStart("d-off", "audio/pcm;rate=24000;bits=16");
      await managerDisabled.handleChunk({
        dictationId: "d-off",
        seq: 0,
        audioBase64: buildPcmBase64(2000, 2400),
        format: "audio/pcm;rate=24000;bits=16",
      });

      // Flip debug on right before finish: if debugAudioChunks was gated during chunk ingestion,
      // nothing was retained so no WAV file is persisted.
      process.env.PASEO_DICTATION_DEBUG = "true";
      await managerDisabled.handleFinish("d-off", 0);
      await vi.waitFor(() => {
        expect(finalsFrom(emittedDisabled)).toHaveLength(1);
      });
      const finalDisabled = emittedDisabled.find((msg) => msg.type === "dictation_stream_final");
      expect(
        finalDisabled?.type === "dictation_stream_final"
          ? finalDisabled.payload.debugRecordingPath
          : undefined,
      ).toBeUndefined();

      // 2. Debug enabled during chunk ingestion: chunks ARE retained and persisted
      process.env.PASEO_DICTATION_DEBUG = "true";
      const sessionEnabled = new SyncFinalSession();
      const emittedEnabled: DictationStreamOutboundMessage[] = [];
      const managerEnabled = new DictationStreamManager({
        logger: pino({ level: "silent" }),
        emit: (msg) => emittedEnabled.push(msg),
        sessionId: "debug-on",
        stt: new FakeSttProvider(sessionEnabled),
        autoCommitSeconds: 0,
      });

      await managerEnabled.handleStart("d-on", "audio/pcm;rate=24000;bits=16");
      await managerEnabled.handleChunk({
        dictationId: "d-on",
        seq: 0,
        audioBase64: buildPcmBase64(2000, 2400),
        format: "audio/pcm;rate=24000;bits=16",
      });
      await managerEnabled.handleFinish("d-on", 0);
      await vi.waitFor(() => {
        expect(finalsFrom(emittedEnabled)).toHaveLength(1);
      });
      const finalEnabled = emittedEnabled.find((msg) => msg.type === "dictation_stream_final");
      expect(
        finalEnabled?.type === "dictation_stream_final"
          ? finalEnabled.payload.debugRecordingPath
          : undefined,
      ).toEqual(expect.stringMatching(/combined\.wav$/));
    } finally {
      rmSync(debugDir, { recursive: true, force: true });
    }
  });

  it("auto-commits buffered replay chunks in segments even when handleFinish arrives before stt.connect() resolves", async () => {
    process.env.PASEO_DICTATION_DEBUG = "false";

    const session = new GatedRealtimeSession({ resolvedSampleRate: 16000 });
    const emitted: DictationStreamOutboundMessage[] = [];
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => emitted.push(msg),
      sessionId: "replay-autocommit",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 2,
    });

    await manager.handleStart("d-replay-seg", "audio/pcm;rate=16000;bits=16");
    // Buffer 5 seconds of audio (5 x 1s chunks) + finish BEFORE stt.connect() finishes
    for (let seq = 0; seq < 5; seq += 1) {
      await manager.handleChunk({
        dictationId: "d-replay-seg",
        seq,
        audioBase64: buildPcmBase64(2000, 16000),
        format: "audio/pcm;rate=16000;bits=16",
      });
    }
    const finishPromise = manager.handleFinish("d-replay-seg", 4);
    await Promise.resolve();

    session.connectGate.resolve();
    await finishPromise;

    // 5s with 2s auto-commit must produce 3 segments (2s + 2s + 1s tail), not 1 giant 5s commit
    expect(session.commitCalls).toBe(3);

    for (let seg = 1; seg <= 3; seg += 1) {
      session.emitCommitted(`seg-${seg}`);
      session.emitTranscript(`seg-${seg}`, `chunk${seg}`, true);
    }
    await vi.waitFor(() => {
      expect(finalsFrom(emitted)).toEqual(["chunk1 chunk2 chunk3"]);
    });
  });

  it("advertises at least the server idle budget so the SDK does not abandon a valid 35-second final decode", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"],
    });
    process.env.PASEO_DICTATION_DEBUG = "false";
    const session = new FakeRealtimeSession();
    let onInboundMessage: ((raw: string) => void) | null = null;
    let triggerOpen: (() => void) | null = null;
    const manager = new DictationStreamManager({
      logger: pino({ level: "silent" }),
      emit: (msg) => {
        if (msg.type === "activity_log") {
          return;
        }
        onInboundMessage?.(JSON.stringify({ type: "session", message: msg }));
      },
      sessionId: "sdk-manager-joint",
      stt: new FakeSttProvider(session),
      autoCommitSeconds: 15,
    });

    const client = new DaemonClient({
      url: "ws://test",
      clientId: "clsk_joint_test",
      logger: pino({ level: "silent" }),
      reconnect: { enabled: false },
      livenessHeartbeat: false,
      transportFactory: () => ({
        send(raw: string | Uint8Array | ArrayBuffer) {
          if (typeof raw !== "string") return;
          const envelope = WSInboundMessageSchema.parse(JSON.parse(raw));
          if (envelope.type !== "session") return;
          const msg = envelope.message;
          if (msg.type === "dictation_stream_start") {
            void manager.handleStart(msg.dictationId, msg.format);
          } else if (msg.type === "dictation_stream_chunk") {
            void manager.handleChunk({
              dictationId: msg.dictationId,
              seq: msg.seq,
              audioBase64: msg.audio,
              format: msg.format,
            });
          } else if (msg.type === "dictation_stream_finish") {
            void manager.handleFinish(msg.dictationId, msg.finalSeq);
          }
        },
        close() {},
        onMessage(cb) {
          onInboundMessage = (data) => cb(data, false);
          return () => {};
        },
        onOpen(cb) {
          triggerOpen = cb;
          return () => {};
        },
        onClose() {
          return () => {};
        },
        onError() {
          return () => {};
        },
      }),
    });

    try {
      const connectPromise = client.connect();
      triggerOpen?.();
      onInboundMessage?.(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_joint_test",
              hostname: null,
              version: null,
              features: {},
            },
          },
        }),
      );
      await connectPromise;
      await client.startDictationStream("d-slow-decode", "audio/pcm;rate=24000;bits=16");
      await client.sendDictationStreamChunk(
        "d-slow-decode",
        0,
        buildPcmBase64(2000, 2400),
        "audio/pcm;rate=24000;bits=16",
      );

      const finishPromise = client.finishDictationStream("d-slow-decode", 0);
      // 35 seconds elapse with zero mid-segment partials (commit-only decoding) — past the old 30s SDK timeout
      await vi.advanceTimersByTimeAsync(35_000);
      session.emitCommitted("seg-final");
      session.emitTranscript("seg-final", "completed after 35 seconds", true);

      await expect(finishPromise).resolves.toEqual({
        dictationId: "d-slow-decode",
        text: "completed after 35 seconds",
      });
    } finally {
      await client.close();
      manager.cleanupAll();
    }
  });
});
