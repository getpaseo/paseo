import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import pino from "pino";

import type {
  SpeechToTextProvider,
  StreamingTranscriptionCommittedEvent,
  StreamingTranscriptionEvent,
  StreamingTranscriptionSession,
} from "../../speech/speech-provider.js";
import type {
  TurnDetectionProvider,
  TurnDetectionSession,
} from "../../speech/turn-detection-provider.js";
import { createVoiceTurnController } from "./voice-turn-controller.js";

class FakeTurnDetectionSession extends EventEmitter implements TurnDetectionSession {
  public readonly requiredSampleRate = 16000;
  public readonly appendedChunks: Buffer[] = [];

  async connect(): Promise<void> {}

  appendPcm16(chunk: Buffer): void {
    this.appendedChunks.push(chunk);
  }

  flush(): void {}
  reset(): void {}
  close(): void {}
}

class FakeSttSession extends EventEmitter implements StreamingTranscriptionSession {
  public readonly requiredSampleRate: number;
  public readonly appendedChunks: Buffer[] = [];
  public connectCount = 0;
  public closeCount = 0;
  public commitCount = 0;

  constructor(requiredSampleRate = 16000) {
    super();
    this.requiredSampleRate = requiredSampleRate;
  }

  async connect(): Promise<void> {
    this.connectCount += 1;
  }

  appendPcm16(chunk: Buffer): void {
    this.appendedChunks.push(chunk);
  }

  commit(): void {
    this.commitCount += 1;
  }

  clear(): void {}

  close(): void {
    this.closeCount += 1;
  }

  emitTranscript(event: StreamingTranscriptionEvent): void {
    this.emit("transcript", event);
  }

  emitCommitted(event: StreamingTranscriptionCommittedEvent): void {
    this.emit("committed", event);
  }

  emitError(error: unknown): void {
    this.emit("error", error);
  }
}

function createFakeTurnDetectionProvider(session: FakeTurnDetectionSession): TurnDetectionProvider {
  return {
    id: "local",
    createSession() {
      return session;
    },
  };
}

function createFakeSttProvider(
  sessions: FakeSttSession[],
  captureLanguage?: (language: string | undefined) => void,
): SpeechToTextProvider {
  return {
    id: "local",
    createSession(params) {
      captureLanguage?.(params.language);
      const session = new FakeSttSession();
      sessions.push(session);
      return session;
    },
  };
}

async function settleSerialQueue(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function createControllerHarness(options?: {
  sttLanguage?: string;
  onSpeechStarted?: () => Promise<void>;
}) {
  const detector = new FakeTurnDetectionSession();
  const sttSessions: FakeSttSession[] = [];
  let lastSttLanguage: string | undefined;
  const stt = createFakeSttProvider(sttSessions, (language) => {
    lastSttLanguage = language;
  });
  const onSpeechStarted = vi.fn(options?.onSpeechStarted ?? (async () => {}));
  const onSpeechStopped = vi.fn(async () => {});
  const onPartialTranscript = vi.fn(
    async (_input: { segmentId: string; transcript: string }) => {},
  );
  const onFinalTranscript = vi.fn(
    async (_input: {
      segmentId: string;
      transcript: string;
      language?: string;
      avgLogprob?: number;
      isLowConfidence?: boolean;
      durationMs: number;
    }) => {},
  );
  const onError = vi.fn();

  const controller = createVoiceTurnController({
    logger: pino({ level: "silent" }),
    turnDetection: createFakeTurnDetectionProvider(detector),
    stt,
    sttLanguage: options?.sttLanguage,
    callbacks: {
      onSpeechStarted,
      onSpeechStopped,
      onPartialTranscript,
      onFinalTranscript,
      onError,
    },
  });

  const flushQueue = async () => {
    await controller.appendClientChunk({
      audioBase64: "",
      format: "audio/pcm;rate=16000;bits=16",
    });
  };

  return {
    controller,
    detector,
    sttSessions,
    flushQueue,
    getLastSttLanguage: () => lastSttLanguage,
    onSpeechStarted,
    onSpeechStopped,
    onPartialTranscript,
    onFinalTranscript,
    onError,
  };
}

describe("voice turn controller", () => {
  it("passes configured language to streaming STT", async () => {
    const harness = createControllerHarness({ sttLanguage: "pt" });

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();

    expect(harness.getLastSttLanguage()).toBe("pt");
  });

  it("forwards audio to the detector and streaming STT without submitting buffered utterances", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    await harness.controller.appendClientChunk({
      audioBase64: Buffer.from([1, 2, 3, 4]).toString("base64"),
      format: "audio/pcm;rate=16000;bits=16",
    });
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    await harness.controller.appendClientChunk({
      audioBase64: Buffer.from([5, 6, 7, 8]).toString("base64"),
      format: "audio/pcm;rate=16000;bits=16",
    });
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();

    expect(harness.detector.appendedChunks).toEqual([
      Buffer.from([1, 2, 3, 4]),
      Buffer.from([5, 6, 7, 8]),
    ]);
    expect(harness.sttSessions[0]?.appendedChunks).toEqual([
      Buffer.from([1, 2, 3, 4]),
      Buffer.from([5, 6, 7, 8]),
    ]);
    expect(harness.onSpeechStarted).toHaveBeenCalledTimes(1);
    expect(harness.onSpeechStopped).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it("does not barge in on silence-only chunks", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    await harness.controller.appendClientChunk({
      audioBase64: Buffer.from([0, 0, 0, 0]).toString("base64"),
      format: "audio/pcm;rate=16000;bits=16",
    });
    await harness.controller.appendClientChunk({
      audioBase64: Buffer.from([0, 0, 0, 0]).toString("base64"),
      format: "audio/pcm;rate=16000;bits=16",
    });
    await settleSerialQueue();

    expect(harness.detector.appendedChunks).toEqual([
      Buffer.from([0, 0, 0, 0]),
      Buffer.from([0, 0, 0, 0]),
    ]);
    expect(harness.onSpeechStarted).not.toHaveBeenCalled();
    expect(harness.onSpeechStopped).not.toHaveBeenCalled();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();
    expect(harness.onError).not.toHaveBeenCalled();
  });

  it("fires onPartialTranscript exactly once for the first non-empty partial in a turn", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "hello",
      isFinal: false,
    });
    await settleSerialQueue();
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "hello again",
      isFinal: false,
    });
    await settleSerialQueue();

    expect(harness.onPartialTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onPartialTranscript).toHaveBeenCalledWith({
      segmentId: "segment-1",
      transcript: "hello",
    });
  });

  it("does not fire onPartialTranscript for filler-only partials, but fires once the partial grows past the filler", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();

    for (const transcript of ["uh", "uh,", "Um", "uh um", "hmm"]) {
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript,
        isFinal: false,
      });
      await settleSerialQueue();
    }

    expect(harness.onPartialTranscript).not.toHaveBeenCalled();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "uh hello",
      isFinal: false,
    });
    await settleSerialQueue();

    expect(harness.onPartialTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onPartialTranscript).toHaveBeenCalledWith({
      segmentId: "segment-1",
      transcript: "uh hello",
    });
  });

  it("does not fire onPartialTranscript for empty or whitespace-only partials", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "",
      isFinal: false,
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "   ",
      isFinal: false,
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "ignored final",
      isFinal: true,
    });
    await settleSerialQueue();

    expect(harness.onPartialTranscript).not.toHaveBeenCalled();
  });

  it("does not fire onPartialTranscript from VAD speech_started alone", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();

      await vi.advanceTimersByTimeAsync(5_000);
      await settleSerialQueue();

      expect(harness.onSpeechStarted).toHaveBeenCalledTimes(1);
      expect(harness.onPartialTranscript).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("commits the streaming STT segment when speech stops", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();

    expect(harness.sttSessions[0]?.commitCount).toBe(1);
  });

  it("fires onFinalTranscript after speech stop, commit, and final transcript", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();

    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "  hello there  ",
      isFinal: true,
      language: "en",
      avgLogprob: -0.2,
      isLowConfidence: false,
    });
    await settleSerialQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        segmentId: "segment-1",
        transcript: "hello there",
        language: "en",
        avgLogprob: -0.2,
        durationMs: expect.any(Number),
      }),
    );
  });

  it("assembles multiple committed final transcripts in commit order", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();

    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-2",
      previousSegmentId: "segment-1",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: " world ",
      isFinal: true,
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: " hello ",
      isFinal: true,
    });
    await settleSerialQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        segmentId: "segment-1",
        transcript: "hello world",
      }),
    );
  });

  it("fires the finalization timeout with whatever finals arrived", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      harness.detector.emit("speech_stopped");
      await settleSerialQueue();

      harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      harness.sttSessions[0]?.emitCommitted({
        segmentId: "segment-2",
        previousSegmentId: "segment-1",
      });
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript: "hello",
        isFinal: true,
      });

      await vi.advanceTimersByTimeAsync(10_000);
      await settleSerialQueue();

      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          segmentId: "segment-1",
          transcript: "hello",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not include stale uncommitted finals once committed segments are known", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      harness.detector.emit("speech_stopped");
      await settleSerialQueue();

      harness.sttSessions[0]?.emitTranscript({
        segmentId: "stale-segment",
        transcript: "stale text",
        isFinal: true,
      });
      harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      harness.sttSessions[0]?.emitCommitted({
        segmentId: "segment-2",
        previousSegmentId: "segment-1",
      });
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript: "fresh text",
        isFinal: true,
      });

      await vi.advanceTimersByTimeAsync(10_000);
      await settleSerialQueue();

      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          segmentId: "segment-1",
          transcript: "fresh text",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("fires the finalization timeout with an empty transcript when a turn only has a partial", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await settleSerialQueue();
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript: "hello",
        isFinal: false,
      });
      await settleSerialQueue();
      harness.detector.emit("speech_stopped");
      await settleSerialQueue();
      harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

      await vi.advanceTimersByTimeAsync(10_000);
      await settleSerialQueue();

      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({
          segmentId: "segment-1",
          transcript: "",
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports STT errors and attempts one reconnect", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    const firstSession = harness.sttSessions[0];
    firstSession?.emitError(new Error("stream failed"));
    await settleSerialQueue();

    expect(harness.onError).toHaveBeenCalledTimes(1);
    expect(harness.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "stream failed" }),
    );
    expect(firstSession?.closeCount).toBe(1);
    expect(harness.sttSessions).toHaveLength(2);
    expect(harness.sttSessions[1]?.connectCount).toBe(1);
  });

  it("keeps a transcript that is still pending when the user goes on talking", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();
    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

    // The user goes on before the first transcript is back.
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "look at the start page",
      isFinal: true,
    });
    await settleSerialQueue();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    harness.detector.emit("speech_stopped");
    await settleSerialQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-2",
      previousSegmentId: "segment-1",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: "and make the button bigger",
      isFinal: true,
    });
    await settleSerialQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        transcript: "look at the start page and make the button bigger",
      }),
    );
  });

  it("waits for a pending earlier transcript that arrives after the later one", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();
    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    harness.detector.emit("speech_started");
    await settleSerialQueue();
    harness.detector.emit("speech_stopped");
    await settleSerialQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-2",
      previousSegmentId: "segment-1",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: "two",
      isFinal: true,
    });
    await settleSerialQueue();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "one",
      isFinal: true,
    });
    await settleSerialQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ transcript: "one two" }),
    );
  });

  it("keeps a pending turn whose committed event arrives after speech resumes and still fires partials for the new speech", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();

    // User resumes talking before async STT worker IPC delivers segment-1's committed event.
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    expect(harness.onSpeechStarted).toHaveBeenCalledTimes(2);

    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: "and make",
      isFinal: false,
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "look at the start page",
      isFinal: true,
    });
    await harness.flushQueue();

    expect(harness.onPartialTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onPartialTranscript).toHaveBeenCalledWith({
      segmentId: "segment-2",
      transcript: "and make",
    });
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    // Stopping Turn B must still wait for segment-2's committed event before firing.
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-2",
      previousSegmentId: "segment-1",
    });
    await harness.flushQueue();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: "and make the button bigger",
      isFinal: true,
    });
    await harness.flushQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        segmentId: "segment-1",
        transcript: "look at the start page and make the button bigger",
      }),
    );
  });

  it("drops low-confidence hallucination segments when another carried segment is confident, and marks all-low-confidence turns", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();

    // Case 1: confident Turn A followed by low-confidence Turn B hallucination.
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "look at the start page",
      isFinal: true,
      language: "en",
      avgLogprob: -0.2,
      isLowConfidence: false,
    });
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-2",
      previousSegmentId: "segment-1",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: "Thank you.",
      isFinal: true,
      avgLogprob: -1.8,
      isLowConfidence: true,
    });
    await harness.flushQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({
        transcript: "look at the start page",
        language: "en",
        avgLogprob: -0.2,
      }),
    );
    expect(harness.onFinalTranscript.mock.calls[0]?.[0]?.isLowConfidence).toBeUndefined();

    // Case 2: low-confidence Turn A followed by confident Turn B.
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-3",
      previousSegmentId: "segment-2",
    });
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-3",
      transcript: "Thank you.",
      isFinal: true,
      avgLogprob: -1.7,
      isLowConfidence: true,
    });
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-4",
      previousSegmentId: "segment-3",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-4",
      transcript: "make the button bigger",
      isFinal: true,
      language: "en",
      avgLogprob: -0.15,
      isLowConfidence: false,
    });
    await harness.flushQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(2);
    expect(harness.onFinalTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({
        transcript: "make the button bigger",
        language: "en",
        avgLogprob: -0.15,
      }),
    );
    expect(harness.onFinalTranscript.mock.calls[1]?.[0]?.isLowConfidence).toBeUndefined();

    // Case 3: both carried and resumed turns are low-confidence.
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-5",
      previousSegmentId: "segment-4",
    });
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-5",
      transcript: "Thank you.",
      isFinal: true,
      isLowConfidence: true,
    });
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-6",
      previousSegmentId: "segment-5",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-6",
      transcript: "Bye.",
      isFinal: true,
      isLowConfidence: true,
    });
    await harness.flushQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(3);
    expect(harness.onFinalTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({
        isLowConfidence: true,
      }),
    );
  });

  it("holds a pending transcript that arrives while onSpeechStarted barge-in is awaiting", async () => {
    let speechStartCount = 0;
    let resolveSecondSpeechStarted!: () => void;
    const secondSpeechStartedEntered = new Promise<void>((resolve) => {
      resolveSecondSpeechStarted = resolve;
    });
    let releaseSecondSpeechStart: (() => void) | null = null;
    const harness = createControllerHarness({
      onSpeechStarted: async () => {
        speechStartCount += 1;
        if (speechStartCount === 2) {
          resolveSecondSpeechStarted();
          await new Promise<void>((resolve) => {
            releaseSecondSpeechStart = resolve;
          });
        }
      },
    });

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

    harness.detector.emit("speech_started");
    await secondSpeechStartedEntered;
    expect(releaseSecondSpeechStart).not.toBeNull();

    // Segment-1's final transcript arrives while onSpeechStarted is still awaiting.
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "first part",
      isFinal: true,
    });
    releaseSecondSpeechStart?.();
    await harness.flushQueue();

    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({
      segmentId: "segment-2",
      previousSegmentId: "segment-1",
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: "second part",
      isFinal: true,
    });
    await harness.flushQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ transcript: "first part second part" }),
    );
  });

  it("pauses the finalization timeout while the user resumes speaking and re-arms it after speech stops", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await harness.flushQueue();
      harness.detector.emit("speech_stopped");
      await harness.flushQueue();
      harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

      await vi.advanceTimersByTimeAsync(2_000);
      harness.detector.emit("speech_started");
      await harness.flushQueue();

      // Long continuation well past Turn A's original 10s deadline.
      await vi.advanceTimersByTimeAsync(15_000);
      await harness.flushQueue();
      expect(harness.onFinalTranscript).not.toHaveBeenCalled();

      harness.detector.emit("speech_stopped");
      await harness.flushQueue();
      harness.sttSessions[0]?.emitCommitted({
        segmentId: "segment-2",
        previousSegmentId: "segment-1",
      });
      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-2",
        transcript: "second part",
        isFinal: true,
      });
      await harness.flushQueue();
      expect(harness.onFinalTranscript).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(10_000);
      await harness.flushQueue();

      expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
      expect(harness.onFinalTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ transcript: "second part" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("merges three overlapping bursts in spoken order when finals arrive out of order and skips empty segments", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    for (const [index, segmentId] of ["segment-1", "segment-2", "segment-3"].entries()) {
      harness.detector.emit("speech_started");
      await harness.flushQueue();
      harness.detector.emit("speech_stopped");
      await harness.flushQueue();
      harness.sttSessions[0]?.emitCommitted({
        segmentId,
        previousSegmentId: index === 0 ? null : `segment-${index}`,
      });
    }

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-3",
      transcript: "three",
      isFinal: true,
    });
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-2",
      transcript: "   ",
      isFinal: true,
    });
    await harness.flushQueue();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "one",
      isFinal: true,
    });
    await harness.flushQueue();

    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({
        segmentId: "segment-1",
        transcript: "one three",
      }),
    );
  });

  it("discards carried pending turns on stop and ignores late transcripts", async () => {
    vi.useFakeTimers();
    try {
      const harness = createControllerHarness();

      await harness.controller.start();
      harness.detector.emit("speech_started");
      await harness.flushQueue();
      harness.detector.emit("speech_stopped");
      await harness.flushQueue();
      harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      harness.detector.emit("speech_started");
      await harness.flushQueue();

      await harness.controller.stop();

      harness.sttSessions[0]?.emitTranscript({
        segmentId: "segment-1",
        transcript: "late text",
        isFinal: true,
      });
      await vi.advanceTimersByTimeAsync(15_000);
      await harness.flushQueue();

      expect(harness.onFinalTranscript).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers an already-completed carried segment immediately when the resumed commit fails", async () => {
    const harness = createControllerHarness();

    await harness.controller.start();
    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

    harness.detector.emit("speech_started");
    await harness.flushQueue();
    harness.sttSessions[0]?.emitTranscript({
      segmentId: "segment-1",
      transcript: "first part",
      isFinal: true,
    });
    await harness.flushQueue();
    expect(harness.onFinalTranscript).not.toHaveBeenCalled();

    const session = harness.sttSessions[0]!;
    session.commit = () => {
      throw new Error("commit failed");
    };

    harness.detector.emit("speech_stopped");
    await harness.flushQueue();
    // Flush the onFinalTranscript callback queued inside handleSpeechStopped -> handleSttError.
    await harness.flushQueue();

    expect(harness.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "commit failed" }),
    );
    expect(harness.onFinalTranscript).toHaveBeenCalledTimes(1);
    expect(harness.onFinalTranscript).toHaveBeenCalledWith(
      expect.objectContaining({ transcript: "first part" }),
    );
  });
});
