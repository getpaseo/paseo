import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import type { VoiceSpeakHandler } from "../../voice-types.js";
import { EventEmitter } from "node:events";
import pino from "pino";
import { describe, expect, test, vi } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../../../test-utils/temp-dir.js";

import { VoiceSession, type VoiceSessionHost } from "./voice-session.js";
import type { ManagedAgent } from "../../agent/agent-manager.js";
import type { AgentPermissionRequest, AgentSessionConfig } from "../../agent/agent-sdk-types.js";
import { answerFromToolPolicy } from "../../agent/tool-policy.js";
import { buildVoiceModeToolPolicy } from "../../voice-config.js";
import type { ToolPolicy } from "@getpaseo/protocol/agent-types";
import type { SessionOutboundMessage } from "../../messages.js";
import type {
  SpeechToTextProvider,
  TextToSpeechProvider,
  StreamingTranscriptionCommittedEvent,
  StreamingTranscriptionEvent,
  StreamingTranscriptionSession,
} from "../../speech/speech-provider.js";
import type {
  TurnDetectionProvider,
  TurnDetectionSession,
} from "../../speech/turn-detection-provider.js";

const VOICE_AGENT_ID = "11111111-1111-4111-8111-111111111111";

class FakeVoiceTurnDetectionSession extends EventEmitter implements TurnDetectionSession {
  public readonly requiredSampleRate = 16000;

  async connect(): Promise<void> {}

  appendPcm16(_chunk: Buffer): void {}

  flush(): void {}
  reset(): void {}
  close(): void {}
}

class FakeVoiceSttSession extends EventEmitter implements StreamingTranscriptionSession {
  public readonly requiredSampleRate = 16000;
  public commitCount = 0;

  async connect(): Promise<void> {}

  appendPcm16(_pcm16le: Buffer): void {}

  commit(): void {
    this.commitCount += 1;
  }

  clear(): void {}
  close(): void {}

  emitCommitted(event: StreamingTranscriptionCommittedEvent): void {
    this.emit("committed", event);
  }

  emitTranscript(event: StreamingTranscriptionEvent): void {
    this.emit("transcript", event);
  }
}

interface FakeVoiceHost extends VoiceSessionHost {
  readonly emitted: SessionOutboundMessage[];
  readonly spokenInput: Array<{ agentId: string; text: string }>;
  readonly reloadCount: number;
  pauseNextReload(): {
    readonly started: Promise<void>;
    resolve(): void;
    reject(error: Error): void;
  };
}

function createFakeHost(): FakeVoiceHost {
  const emitted: SessionOutboundMessage[] = [];
  const spokenInput: Array<{ agentId: string; text: string }> = [];
  let reloadCount = 0;
  let pendingReloadGate: {
    markStarted: () => void;
    wait: Promise<void>;
  } | null = null;
  return {
    emitted,
    spokenInput,
    get reloadCount() {
      return reloadCount;
    },
    pauseNextReload() {
      let markStarted = () => {};
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      let resolveGate = () => {};
      let rejectGate = (_error: Error) => {};
      const wait = new Promise<void>((resolve, reject) => {
        resolveGate = resolve;
        rejectGate = reject;
      });
      pendingReloadGate = { markStarted, wait };
      return {
        started,
        resolve: resolveGate,
        reject: rejectGate,
      };
    },
    emit: (msg) => {
      emitted.push(msg);
    },
    loadAgent: async (agentId) =>
      ({ id: agentId, config: { systemPrompt: undefined } }) as unknown as ManagedAgent,
    reloadAgentSession: async (agentId) => {
      reloadCount += 1;
      const gate = pendingReloadGate;
      pendingReloadGate = null;
      if (gate) {
        gate.markStarted();
        await gate.wait;
      }
      return { id: agentId } as unknown as ManagedAgent;
    },
    rewriteClosedAgentConfig: async () => {},
    sendSpokenInput: async (agentId, text) => {
      spokenInput.push({ agentId, text });
    },
    interruptAgentIfRunning: async () => {},
    hasActiveAgentRun: () => false,
  };
}

function createVoiceSession(tts: TextToSpeechProvider | null = null) {
  let speakHandler: VoiceSpeakHandler | undefined;
  const detector = new FakeVoiceTurnDetectionSession();
  const sttSession = new FakeVoiceSttSession();
  const stt: SpeechToTextProvider = {
    id: "local",
    createSession: vi.fn(() => sttSession),
  };
  const turnDetection: TurnDetectionProvider = {
    id: "local",
    createSession: vi.fn(() => detector),
  };
  const host = createFakeHost();
  const voiceSession = new VoiceSession({
    host,
    logger: pino({ level: "silent" }),
    sessionId: "voice-session-test",
    sttLanguage: "en",
    tts,
    voiceBridge: {
      registerVoiceSpeakHandler: (_id, handler) => {
        speakHandler = handler;
      },
    },
    stt,
    voice: { turnDetection },
  });
  return {
    voiceSession,
    detector,
    sttSession,
    host,
    speak: (args: Parameters<VoiceSpeakHandler>[0]) => {
      if (!speakHandler) throw new Error("Voice speak handler not registered");
      return speakHandler(args);
    },
  };
}

function isAudioOutput(message: SessionOutboundMessage): boolean {
  return message.type === "audio_output";
}

async function waitForAudioOutput(host: FakeVoiceHost): Promise<void> {
  await vi.waitFor(() =>
    expect(host.emitted.filter(isAudioOutput).length).toBeGreaterThanOrEqual(1),
  );
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("VoiceSession streaming transcription", () => {
  test("interrupts playback and the agent on speech detection without partial transcripts", async () => {
    const tts: TextToSpeechProvider = {
      id: "fake",
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, detector, host, speak } = createVoiceSession(tts);
    const interrupted: string[] = [];
    async function recordInterruption(agentId: string) {
      interrupted.push(agentId);
    }
    host.interruptAgentIfRunning = recordInterruption;
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    const playback = speak({ text: "A spoken response." });
    try {
      await waitForAudioOutput(host);
      detector.emit("speech_started");
      await settle();
      expect(host.emitted).toContainEqual({
        type: "voice_input_state",
        payload: { isSpeaking: true },
      });
      expect(interrupted).toEqual([VOICE_AGENT_ID]);
      await playback;
    } finally {
      await voiceSession.cleanup();
      await playback.catch(() => {});
    }
  });

  test("session abort stops later audio even when the speak tool supplies its own signal", async () => {
    const tts: TextToSpeechProvider = {
      id: "fake",
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, host, speak } = createVoiceSession(tts);
    const external = new AbortController();
    let abortRequested = false;
    const emit = host.emit;
    function acknowledgeLaterAudio(message: SessionOutboundMessage) {
      emit(message);
      if (message.type === "audio_output" && abortRequested)
        voiceSession.handleAudioPlayed(message.payload.id);
    }
    host.emit = acknowledgeLaterAudio;
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    const playback = speak({
      text: "First sentence. Second sentence. Third sentence.",
      signal: external.signal,
    });
    try {
      await waitForAudioOutput(host);
      abortRequested = true;
      // Voice mode sends the next sentence ahead of the confirmation, so a second segment may
      // already be out when the abort arrives. Nothing may be emitted after it.
      const emittedAtAbort = host.emitted.filter(isAudioOutput).length;
      await voiceSession.handleAbort();
      await playback;
      expect(host.emitted.filter(isAudioOutput)).toHaveLength(emittedAtAbort);
      expect(emittedAtAbort).toBeLessThanOrEqual(2);
      expect(external.signal.aborted).toBe(false);
    } finally {
      external.abort();
      await voiceSession.cleanup();
      await playback.catch(() => {});
    }
  });

  test("applies voice mode switches in request order when turning on is slow", async () => {
    const { voiceSession, host } = createVoiceSession();
    const reload = host.pauseNextReload();

    const on = voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-on");
    await reload.started;
    const off = voiceSession.handleSetVoiceMode(false, VOICE_AGENT_ID, "req-off");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(host.emitted.filter((m) => m.type === "set_voice_mode_response")).toEqual([]);
    reload.resolve();
    await Promise.all([on, off]);

    const responses = host.emitted.flatMap((message) =>
      message.type === "set_voice_mode_response"
        ? [[message.payload.requestId, message.payload.enabled]]
        : [],
    );
    expect(responses).toEqual([
      ["req-on", true],
      ["req-off", false],
    ]);
    expect(voiceSession.isActiveForAgent(VOICE_AGENT_ID)).toBe(false);
    expect(host.reloadCount).toBe(2);
    await voiceSession.cleanup();
  });

  test("continues processing queued voice mode switches after an earlier switch rejects", async () => {
    const { voiceSession, host } = createVoiceSession();
    const reload = host.pauseNextReload();

    const first = voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    await reload.started;
    const retry = voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-retry");

    reload.reject(new Error("reload failed"));
    await expect(first).rejects.toThrow("reload failed");
    await retry;

    expect(voiceSession.isActiveForAgent(VOICE_AGENT_ID)).toBe(true);
    expect(host.emitted).toContainEqual({
      type: "set_voice_mode_response",
      payload: {
        requestId: "req-retry",
        enabled: true,
        agentId: VOICE_AGENT_ID,
        accepted: true,
        error: null,
      },
    });
    await voiceSession.cleanup();
  });

  test("skips a queued voice mode enable after cancel closes the session mid-reload", async () => {
    const { voiceSession, host } = createVoiceSession();
    const loadAgent = vi.fn(host.loadAgent);
    host.loadAgent = loadAgent;
    const reload = host.pauseNextReload();

    const first = voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-on-1");
    await reload.started;
    const queued = voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);

    voiceSession.cancel();
    reload.resolve();
    await Promise.all([first, queued]);

    expect(loadAgent).toHaveBeenCalledTimes(1);
    expect(host.reloadCount).toBe(2);
    expect(voiceSession.isActiveForAgent(VOICE_AGENT_ID)).toBe(false);
    expect(host.emitted.filter((m) => m.type === "set_voice_mode_response")).toEqual([]);
    await voiceSession.cleanup();
  });

  test("surfaces a refused voice-mode agent interruption", async () => {
    const { voiceSession, host } = createVoiceSession();
    host.interruptAgentIfRunning = vi.fn(async () => {
      throw new Error("active run cancellation was not acknowledged");
    });

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);

    await expect(voiceSession.handleAbort()).rejects.toThrow(
      "active run cancellation was not acknowledged",
    );
    expect(host.interruptAgentIfRunning).toHaveBeenCalledWith(VOICE_AGENT_ID);
    expect(host.emitted).toContainEqual(
      expect.objectContaining({
        type: "activity_log",
        payload: expect.objectContaining({
          type: "error",
          content: "Voice interruption failed: active run cancellation was not acknowledged",
          metadata: { voiceAbortFailed: true },
        }),
      }),
    );

    await voiceSession.cleanup();
  });

  test("delivers the streaming final transcript to the agent exactly once", async () => {
    const { voiceSession, detector, sttSession, host } = createVoiceSession();

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();
    detector.emit("speech_stopped");
    await settle();
    sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    sttSession.emitTranscript({
      segmentId: "segment-1",
      transcript: "ship the streaming final",
      isFinal: true,
      language: "en",
      avgLogprob: -0.1,
      isLowConfidence: false,
    });
    await settle();

    expect(sttSession.commitCount).toBe(1);
    expect(host.spokenInput).toEqual([
      { agentId: VOICE_AGENT_ID, text: "ship the streaming final" },
    ]);
    expect(host.emitted).toContainEqual(
      expect.objectContaining({
        type: "transcription_result",
        payload: expect.objectContaining({
          text: "ship the streaming final",
          language: "en",
          avgLogprob: -0.1,
        }),
      }),
    );

    await voiceSession.cleanup();
  });

  test("emits an empty transcript on finalization timeout without submitting to the agent", async () => {
    vi.useFakeTimers();
    try {
      const { voiceSession, detector, sttSession, host } = createVoiceSession();

      await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
      detector.emit("speech_started");
      await settle();
      detector.emit("speech_stopped");
      await settle();
      sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });

      await vi.advanceTimersByTimeAsync(10_000);
      await settle();

      expect(host.spokenInput).toEqual([]);
      expect(host.emitted).toContainEqual(
        expect.objectContaining({
          type: "transcription_result",
          payload: expect.objectContaining({ text: "" }),
        }),
      );

      await voiceSession.cleanup();
    } finally {
      vi.useRealTimers();
    }
  });

  test("filters a low-confidence streaming final without submitting to the agent", async () => {
    const { voiceSession, detector, sttSession, host } = createVoiceSession();

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();
    detector.emit("speech_stopped");
    await settle();
    sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
    sttSession.emitTranscript({
      segmentId: "segment-1",
      transcript: "background noise",
      isFinal: true,
      avgLogprob: -2.5,
      isLowConfidence: true,
    });
    await settle();

    expect(host.spokenInput).toEqual([]);
    expect(host.emitted).toContainEqual(
      expect.objectContaining({
        type: "transcription_result",
        payload: expect.objectContaining({
          text: "",
          avgLogprob: -2.5,
          isLowConfidence: true,
        }),
      }),
    );

    await voiceSession.cleanup();
  });

  test("plays a speak call made after a turn that ended with an empty transcript", async () => {
    vi.useFakeTimers();
    try {
      const tts: TextToSpeechProvider = {
        id: "fake",
        async synthesizeSpeech() {
          return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
        },
      };
      const { voiceSession, detector, sttSession, host, speak } = createVoiceSession(tts);
      await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
      detector.emit("speech_started");
      await settle();
      detector.emit("speech_stopped");
      await settle();
      sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      await vi.advanceTimersByTimeAsync(10_000);
      await settle();

      const playback = speak({ text: "A worker report." });
      try {
        await vi.waitFor(() => expect(host.emitted.filter(isAudioOutput)).toHaveLength(1));
      } finally {
        await voiceSession.cleanup();
        await playback.catch(() => {});
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test("holds a speak call that arrives while the user is talking until the turn ends", async () => {
    const tts: TextToSpeechProvider = {
      id: "fake",
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, detector, sttSession, host, speak } = createVoiceSession(tts);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();

    const playback = speak({ text: "A worker report." });
    try {
      await settle();
      expect(host.emitted.filter(isAudioOutput)).toHaveLength(0);

      detector.emit("speech_stopped");
      await settle();
      sttSession.emitCommitted({ segmentId: "segment-1", previousSegmentId: null });
      sttSession.emitTranscript({
        segmentId: "segment-1",
        transcript: "what did the worker find",
        isFinal: true,
        language: "en",
        avgLogprob: -0.1,
        isLowConfidence: false,
      });

      await vi.waitFor(() => expect(host.emitted.filter(isAudioOutput)).toHaveLength(1));
    } finally {
      await voiceSession.cleanup();
      await playback.catch(() => {});
    }
  });

  test("drops a held speak call when voice mode is turned off during the user's turn", async () => {
    const tts: TextToSpeechProvider = {
      id: "fake",
      async synthesizeSpeech() {
        return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
      },
    };
    const { voiceSession, detector, host, speak } = createVoiceSession(tts);
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();

    const playback = speak({ text: "A late report." });
    try {
      await settle();
      await voiceSession.handleSetVoiceMode(false, VOICE_AGENT_ID);
      await playback.catch(() => {});
      await settle();

      expect(host.emitted.filter(isAudioOutput)).toHaveLength(0);
    } finally {
      await voiceSession.cleanup();
    }
  });

  test("a held speak call returns when its own signal aborts, without waiting for the turn to end", async () => {
    const { voiceSession, detector, host, speak } = createVoiceSession();
    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
    detector.emit("speech_started");
    await settle();

    const cancel = new AbortController();
    const playback = speak({ text: "A cancelled report.", signal: cancel.signal });
    try {
      await settle();
      cancel.abort();
      await playback;
      expect(host.emitted.filter(isAudioOutput)).toHaveLength(0);
    } finally {
      await voiceSession.cleanup();
    }
  });

  test("rejects set_voice_mode and cleans up voice bridge when speak capability check fails", async () => {
    const events: string[] = [];
    const host = createFakeHost();
    const reloadOptions: Array<unknown> = [];
    host.reloadAgentSession = async (_agentId, _overrides, options) => {
      reloadOptions.push(options);
      throw new Error(
        "Voice mode is unavailable for provider 'pi': the session does not expose Paseo's 'speak' tool",
      );
    };
    const voiceSession = new VoiceSession({
      host,
      logger: pino({ level: "silent" }),
      sessionId: "voice-capability-reject-test",
      sttLanguage: "en",
      tts: null,
      stt: { id: "local", createSession: vi.fn(() => new FakeVoiceSttSession()) },
      voice: {
        turnDetection: {
          id: "local",
          createSession: vi.fn(() => new FakeVoiceTurnDetectionSession()),
        },
      },
      voiceBridge: {
        registerVoiceSpeakHandler: (id) => events.push(`register-speak:${id}`),
        unregisterVoiceSpeakHandler: (id) => events.push(`unregister-speak:${id}`),
        registerVoiceCallerContext: (id) => events.push(`register-ctx:${id}`),
        unregisterVoiceCallerContext: (id) => events.push(`unregister-ctx:${id}`),
      },
    });

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-voice-1");

    expect(reloadOptions).toEqual([{ requireVoiceSpeak: true }]);
    expect(events).toEqual([
      `register-speak:${VOICE_AGENT_ID}`,
      `register-ctx:${VOICE_AGENT_ID}`,
      `unregister-speak:${VOICE_AGENT_ID}`,
      `unregister-ctx:${VOICE_AGENT_ID}`,
    ]);
    expect(voiceSession.isActiveForAgent(VOICE_AGENT_ID)).toBe(false);
    expect(host.emitted).toContainEqual({
      type: "set_voice_mode_response",
      payload: {
        requestId: "req-voice-1",
        enabled: false,
        agentId: null,
        accepted: false,
        error:
          "Voice mode is unavailable for provider 'pi': the session does not expose Paseo's 'speak' tool",
      },
    });
  });

  test("unregisters voice bridge before reloading when disabling voice mode", async () => {
    const order: string[] = [];
    const host = createFakeHost();
    host.reloadAgentSession = async (agentId) => {
      order.push(`reload:${agentId}`);
      return { id: agentId } as unknown as ManagedAgent;
    };
    const voiceSession = new VoiceSession({
      host,
      logger: pino({ level: "silent" }),
      sessionId: "voice-disable-order-test",
      sttLanguage: "en",
      tts: null,
      stt: { id: "local", createSession: vi.fn(() => new FakeVoiceSttSession()) },
      voice: {
        turnDetection: {
          id: "local",
          createSession: vi.fn(() => new FakeVoiceTurnDetectionSession()),
        },
      },
      voiceBridge: {
        registerVoiceSpeakHandler: () => order.push("register-speak"),
        unregisterVoiceSpeakHandler: () => order.push("unregister-speak"),
        registerVoiceCallerContext: () => order.push("register-ctx"),
        unregisterVoiceCallerContext: () => order.push("unregister-ctx"),
      },
    });

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-on");
    order.length = 0;

    await voiceSession.handleSetVoiceMode(false, VOICE_AGENT_ID, "req-off");

    expect(order).toEqual(["unregister-speak", "unregister-ctx", `reload:${VOICE_AGENT_ID}`]);
  });

  const ownPolicy: ToolPolicy = {
    // The caller's own speak approval has to survive voice mode.
    preapproved: [
      { kind: "mcp", server: "paseo", tool: "speak" },
      { kind: "tool", name: "Read" },
    ],
    unmatched: "deny",
  };

  test.each([
    ["its own policy", ownPolicy],
    ["a policy left over from an unfinished voice session", buildVoiceModeToolPolicy(ownPolicy)],
  ])("preapproves speak during voice mode and restores an agent with %s", async (_, stored) => {
    const reloads: Array<Partial<AgentSessionConfig> | undefined> = [];
    const { voiceSession, host } = createVoiceSession();
    host.loadAgent = async (agentId) =>
      ({ id: agentId, config: { toolPolicy: stored } }) as unknown as ManagedAgent;
    host.reloadAgentSession = async (agentId, overrides) => {
      reloads.push(overrides);
      return { id: agentId } as unknown as ManagedAgent;
    };
    const request = (input: Partial<AgentPermissionRequest>): AgentPermissionRequest => ({
      id: "permission",
      provider: "claude",
      kind: "tool",
      name: "speak",
      ...input,
    });

    await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID, "req-on");
    const voicePolicy = reloads[0]?.toolPolicy;

    const speakRequests = [
      request({ name: "mcp__paseo__speak", mcp: { server: "paseo", tool: "speak" } }),
      request({ name: "speak" }),
      request({ name: "paseo_speak" }),
    ];
    for (const speak of speakRequests) {
      expect(answerFromToolPolicy(voicePolicy, speak)).toEqual({ behavior: "allow" });
    }
    expect(
      answerFromToolPolicy(
        voicePolicy,
        request({ name: "mcp__other__speak", mcp: { server: "other", tool: "speak" } }),
      ),
    ).toMatchObject({ behavior: "deny" });

    await voiceSession.handleSetVoiceMode(false, VOICE_AGENT_ID, "req-off");

    expect(reloads[1]?.toolPolicy).toEqual(ownPolicy);
  });
});

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createPcmChunkMessage(bytes = 64) {
  return {
    type: "voice_audio_chunk" as const,
    audio: Buffer.alloc(bytes).toString("base64"),
    format: "audio/pcm;rate=16000;bits=16",
    isLast: true,
  };
}

function createLogCapture(level: "error" | "warn") {
  const entries: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level },
    {
      write(chunk: string) {
        entries.push(JSON.parse(chunk) as Record<string, unknown>);
      },
    },
  );
  return {
    logger,
    entries,
    hasErrorMessage(message: string) {
      return entries.some(
        (entry) =>
          typeof entry.err === "object" &&
          entry.err !== null &&
          (entry.err as { message?: string }).message === message,
      );
    },
    hasMessage(message: string) {
      return entries.some((entry) => entry.msg === message);
    },
  };
}

function createBufferedTimeoutSttFixture() {
  const firstSttStarted = createDeferred();
  const firstSttGate = createDeferred();
  let firstSessionCreated = false;
  let nextConnectionError: Error | null = null;

  const provider: SpeechToTextProvider = {
    id: "local",
    createSession: vi.fn(() => {
      if (!firstSessionCreated) {
        firstSessionCreated = true;
        const session = new FakeVoiceSttSession();
        session.connect = async () => {
          firstSttStarted.resolve();
          await firstSttGate.promise;
        };
        session.commit = () => {
          session.commitCount += 1;
          session.emitCommitted({ segmentId: "seg-1" });
          session.emitTranscript({
            segmentId: "seg-1",
            transcript: "first utterance",
            isFinal: true,
          });
        };
        return session;
      }
      if (nextConnectionError) {
        const failure = nextConnectionError;
        const failingSession = new FakeVoiceSttSession();
        failingSession.connect = async () => {
          throw failure;
        };
        return failingSession;
      }
      return new FakeVoiceSttSession();
    }),
  };

  return {
    provider,
    firstSttStarted: firstSttStarted.promise,
    releaseFirstSession() {
      firstSttGate.resolve();
    },
    failNewConnections(error: Error) {
      nextConnectionError = error;
    },
  };
}

function restoreEnvVar(name: string, previous: string | undefined): void {
  if (previous === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = previous;
}

function autoAcknowledgeAudio(host: FakeVoiceHost, onPlayed: (audioId: string) => void): void {
  const emit = host.emit;
  host.emit = (message) => {
    emit(message);
    if (message.type === "audio_output") {
      onPlayed(message.payload.id);
    }
  };
}

describe("VoiceSession buffered audio timeout", () => {
  test("handles STT failure inside buffer timeout without unhandled rejection and reports the error", async () => {
    vi.useFakeTimers();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const sttFixture = createBufferedTimeoutSttFixture();
    const spokenInputStarted = createDeferred();
    const spokenInputGate = createDeferred();
    const logs = createLogCapture("error");

    const host = createFakeHost();
    host.sendSpokenInput = async (agentId, text) => {
      host.spokenInput.push({ agentId, text });
      spokenInputStarted.resolve();
      await spokenInputGate.promise;
    };

    const voiceSession = new VoiceSession({
      host,
      logger: logs.logger,
      sessionId: "voice-buffer-timeout-error-test",
      sttLanguage: "en",
      tts: null,
      stt: sttFixture.provider,
      voice: {
        turnDetection: {
          id: "local",
          createSession: vi.fn(() => new FakeVoiceTurnDetectionSession()),
        },
      },
    });

    const firstChunk = voiceSession.handleAudioChunk(createPcmChunkMessage());
    try {
      await sttFixture.firstSttStarted;

      // Buffer a second audio segment while the first is still transcribing (arms 10s bufferTimeout).
      await voiceSession.handleAudioChunk(createPcmChunkMessage());

      // Enable voice mode so completing the first transcript pauses in sendSpokenInput while phase is idle.
      await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
      sttFixture.releaseFirstSession();
      await spokenInputStarted.promise;

      // Fail any STT connection opened after the first transcript hands off to sendSpokenInput.
      sttFixture.failNewConnections(new Error("STT provider crashed"));

      // Trigger the 10s buffer timeout; the buffered segment's STT call fails.
      await vi.advanceTimersByTimeAsync(10_000);

      spokenInputGate.resolve();
      await firstChunk;

      expect(unhandledRejections).toEqual([]);
      expect(host.emitted).toContainEqual(
        expect.objectContaining({
          type: "activity_log",
          payload: expect.objectContaining({
            type: "error",
            content: "Transcription error: STT provider crashed",
          }),
        }),
      );
      expect(logs.hasErrorMessage("STT provider crashed")).toBe(true);
    } finally {
      sttFixture.releaseFirstSession();
      spokenInputGate.resolve();
      await voiceSession.cleanup();
      await firstChunk.catch(() => {});
      process.off("unhandledRejection", onUnhandledRejection);
      vi.useRealTimers();
    }
  });

  test("does not arm or run buffer timeout after cancel()", async () => {
    vi.useFakeTimers();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const firstSttStarted = createDeferred();
    const firstSttGate = createDeferred();
    const createSession = vi.fn(() => {
      const session = new FakeVoiceSttSession();
      session.connect = async () => {
        firstSttStarted.resolve();
        await firstSttGate.promise;
      };
      return session;
    });

    const host = createFakeHost();
    const voiceSession = new VoiceSession({
      host,
      logger: pino({ level: "silent" }),
      sessionId: "voice-buffer-timeout-closed-test",
      sttLanguage: "en",
      tts: null,
      stt: { id: "local", createSession },
    });

    const firstChunk = voiceSession.handleAudioChunk(createPcmChunkMessage());
    try {
      await firstSttStarted.promise;
      await voiceSession.handleAudioChunk(createPcmChunkMessage());

      voiceSession.cancel();

      // A late audio chunk arriving after cancel() must not re-arm the buffer timeout.
      await voiceSession.handleAudioChunk(createPcmChunkMessage());

      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(20_000);

      expect(createSession).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(unhandledRejections).toEqual([]);
    } finally {
      firstSttGate.reject(new Error("cancelled"));
      await firstChunk.catch(() => {});
      process.off("unhandledRejection", onUnhandledRejection);
      vi.useRealTimers();
    }
  });

  test("unrefs the buffer timeout so pending buffered audio does not pin the event loop", async () => {
    const firstSttStarted = createDeferred();
    const firstSttGate = createDeferred();
    const stt: SpeechToTextProvider = {
      id: "local",
      createSession: vi.fn(() => {
        const session = new FakeVoiceSttSession();
        session.connect = async () => {
          firstSttStarted.resolve();
          await firstSttGate.promise;
        };
        return session;
      }),
    };

    const host = createFakeHost();
    const voiceSession = new VoiceSession({
      host,
      logger: pino({ level: "silent" }),
      sessionId: "voice-buffer-timeout-unref-test",
      sttLanguage: "en",
      tts: null,
      stt,
    });

    const firstChunk = voiceSession.handleAudioChunk(createPcmChunkMessage());
    try {
      await firstSttStarted.promise;
      const refdTimeoutsBefore = process
        .getActiveResourcesInfo()
        .filter((resource) => resource === "Timeout").length;

      await voiceSession.handleAudioChunk(createPcmChunkMessage());

      const refdTimeoutsAfter = process
        .getActiveResourcesInfo()
        .filter((resource) => resource === "Timeout").length;

      expect(refdTimeoutsAfter).toBe(refdTimeoutsBefore);
    } finally {
      voiceSession.cancel();
      firstSttGate.reject(new Error("cancelled"));
      await firstChunk.catch(() => {});
    }
  });

  test("logs TTS debug write failures without an unhandled rejection while still delivering playback audio", async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const tempDir = createTempDirSync("voice-tts-debug-blocked-");
    const blockingFile = join(tempDir, "not-a-directory");
    writeFileSync(blockingFile, "blocked");
    const previousDebugDir = process.env.TTS_DEBUG_AUDIO_DIR;
    process.env.TTS_DEBUG_AUDIO_DIR = blockingFile;
    vi.resetModules();

    let voiceSession: VoiceSession | null = null;
    try {
      const { VoiceSession: ReloadedVoiceSession } = await import("./voice-session.js");
      let speakHandler: VoiceSpeakHandler | undefined;
      const logs = createLogCapture("warn");
      const host = createFakeHost();
      const tts: TextToSpeechProvider = {
        id: "fake",
        async synthesizeSpeech() {
          return { stream: Readable.from([Buffer.from("audio")]), format: "pcm;rate=24000" };
        },
      };
      voiceSession = new ReloadedVoiceSession({
        host,
        logger: logs.logger,
        sessionId: "voice-tts-debug-write-failure-test",
        sttLanguage: "en",
        tts,
        stt: { id: "local", createSession: vi.fn(() => new FakeVoiceSttSession()) },
        voice: {
          turnDetection: {
            id: "local",
            createSession: vi.fn(() => new FakeVoiceTurnDetectionSession()),
          },
        },
        voiceBridge: {
          registerVoiceSpeakHandler: (_id, handler) => {
            speakHandler = handler;
          },
        },
      });
      autoAcknowledgeAudio(host, (id) => voiceSession?.handleAudioPlayed(id));

      await voiceSession.handleSetVoiceMode(true, VOICE_AGENT_ID);
      await speakHandler!({ text: "Audio playback survives debug write failure." });

      await vi.waitFor(() => {
        expect(logs.hasMessage("Failed to persist TTS debug audio")).toBe(true);
      });

      expect(host.emitted.filter(isAudioOutput).length).toBeGreaterThanOrEqual(1);
      expect(unhandledRejections).toEqual([]);
    } finally {
      await voiceSession?.cleanup();
      restoreEnvVar("TTS_DEBUG_AUDIO_DIR", previousDebugDir);
      vi.resetModules();
      removeTempDirSync(tempDir);
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });
});
