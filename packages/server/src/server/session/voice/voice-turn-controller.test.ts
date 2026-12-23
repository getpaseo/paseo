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

function createControllerHarness(options?: { sttLanguage?: string }) {
  const detector = new FakeTurnDetectionSession();
  const sttSessions: FakeSttSession[] = [];
  let lastSttLanguage: string | undefined;
  const stt = createFakeSttProvider(sttSessions, (language) => {
    lastSttLanguage = language;
  });
  const onSpeechStarted = vi.fn(async () => {});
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

  return {
    controller,
    detector,
    sttSessions,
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

  it.each([
    ["a cough rejected by recognition", "", true, 0],
    ["a cough heard as a filler", "hmm", false, 0],
    ["a cough heard as a stock phrase", "Thank you.", false, 0],
    ["a short spoken word", "Stop.", false, 1],
  ])("with a deferring detector: %s", async (_name, transcript, isLowConfidence, stops) => {
    const detector = Object.assign(new FakeTurnDetectionSession(), { deferBargeIn: true });
    const sessions: FakeSttSession[] = [];
    const onSpeechStarted = vi.fn(async () => {});
    const onFinalTranscript = vi.fn(async () => {});
    const controller = createVoiceTurnController({
      logger: pino({ level: "silent" }),
      turnDetection: createFakeTurnDetectionProvider(detector),
      stt: createFakeSttProvider(sessions),
      callbacks: {
        onSpeechStarted,
        onSpeechStopped: async () => {},
        onPartialTranscript: async () => {},
        onFinalTranscript,
        onError: () => {},
      },
    });

    await controller.start();
    const [sttSession] = sessions;
    detector.emit("speech_started");
    await settleSerialQueue();
    expect(onSpeechStarted).not.toHaveBeenCalled();
    detector.emit("speech_stopped");
    await settleSerialQueue();
    sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    sttSession.emitTranscript({
      segmentId: "segment-1",
      transcript,
      isFinal: true,
      isLowConfidence,
    });
    await settleSerialQueue();

    expect(onSpeechStarted).toHaveBeenCalledTimes(stops);
    expect(onFinalTranscript).toHaveBeenCalledTimes(stops);
    await controller.stop();
  });

  it("stops the reply while the user is still talking once the sound holds words", async () => {
    const detector = Object.assign(new FakeTurnDetectionSession(), { deferBargeIn: true });
    const sessions: FakeSttSession[] = [];
    const onSpeechStarted = vi.fn(async () => {});
    const controller = createVoiceTurnController({
      logger: pino({ level: "silent" }),
      turnDetection: createFakeTurnDetectionProvider(detector),
      stt: createFakeSttProvider(sessions),
      callbacks: {
        onSpeechStarted,
        onSpeechStopped: async () => {},
        onPartialTranscript: async () => {},
        onFinalTranscript: async () => {},
        onError: () => {},
      },
    });

    await controller.start();
    detector.emit("speech_started");
    await settleSerialQueue();
    detector.emit("speech_sustained");
    await settleSerialQueue();
    sessions[1]?.emitTranscript({ segmentId: "check", transcript: "no, the", isFinal: true });
    await settleSerialQueue();

    expect(onSpeechStarted).toHaveBeenCalledTimes(1);
    await controller.stop();
  });
});
