import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonServerInfo } from "@/stores/session-store";
import type { AudioEngine } from "@/audio";
import { createPlaybackQueue } from "@/audio/playback";
import { createVoiceRuntime, type VoiceSessionAdapter } from "@/voice/voice-runtime";
import { loadThinkingCue } from "@/voice/thinking-cue";
import { REALTIME_VOICE_VAD_CONFIG } from "@/voice/realtime-voice-config";

const CUE_MIME_TYPE = "audio/pcm;rate=16000;bits=16";
const THINKING_TONE_MIN_SILENCE_MS = 1500;
const SEGMENT_MIME_TYPE = "audio/pcm;rate=24000;bits=16";

// Resolved before fake timers install so cue loading never waits on real module IO.
const preloadedCue = await loadThinkingCue();
const loadPreloadedCue = async () => preloadedCue;

function createAudioEngineMock(): AudioEngine {
  return {
    initialize: vi.fn().mockResolvedValue(undefined),
    destroy: vi.fn().mockResolvedValue(undefined),
    startCapture: vi.fn().mockResolvedValue(undefined),
    stopCapture: vi.fn().mockResolvedValue(undefined),
    toggleMute: vi.fn().mockReturnValue(true),
    isMuted: vi.fn().mockReturnValue(false),
    play: vi.fn().mockResolvedValue(0.1),
    stop: vi.fn(),
    clearQueue: vi.fn(),
    isPlaying: vi.fn().mockReturnValue(false),
  };
}

function createSessionAdapter(serverId = "server-1"): VoiceSessionAdapter {
  return {
    serverId,
    setVoiceMode: vi.fn().mockResolvedValue(undefined),
    sendVoiceAudioChunk: vi.fn().mockResolvedValue(undefined),
    audioPlayed: vi.fn().mockResolvedValue(undefined),
    abortRequest: vi.fn().mockResolvedValue(undefined),
    setAssistantAudioPlaying: vi.fn(),
  };
}

function createAudioPayload(args: {
  id: string;
  groupId: string;
  chunkIndex: number;
  isLastChunk: boolean;
  isVoiceMode?: boolean;
}) {
  return {
    id: args.id,
    groupId: args.groupId,
    chunkIndex: args.chunkIndex,
    isLastChunk: args.isLastChunk,
    isVoiceMode: args.isVoiceMode ?? true,
    format: "pcm",
    audio: Buffer.from(`chunk-${args.chunkIndex}`).toString("base64"),
  } as const;
}

function createServerInfo(): DaemonServerInfo {
  return {
    serverId: "server-1",
    hostname: "host",
    version: "1.0.0",
    capabilities: {
      voice: {
        dictation: { enabled: true, reason: "" },
        voice: { enabled: true, reason: "" },
      },
    },
  };
}

function createRuntime(options?: {
  engine?: AudioEngine;
  getServerInfo?: (serverId: string) => DaemonServerInfo | null;
}) {
  const engine = options?.engine ?? createAudioEngineMock();
  const deactivateKeepAwake = vi.fn().mockResolvedValue(undefined);
  const runtime = createVoiceRuntime({
    engine,
    getServerInfo: options?.getServerInfo ?? (() => createServerInfo()),
    activateKeepAwake: vi.fn().mockResolvedValue(undefined),
    deactivateKeepAwake,
    loadThinkingCue: loadPreloadedCue,
  });

  return { runtime, engine, deactivateKeepAwake };
}

const PLUGIN_SOUND = { type: "audio/wav", size: 0, arrayBuffer: async () => new ArrayBuffer(0) };

/** Voice Mode on a speaker that keeps playing a sound until the test ends it. */
async function startSpokenReply() {
  const log: string[] = [];
  let endSound = () => {};
  const output = createPlaybackQueue<Parameters<AudioEngine["play"]>[0]>(async (source, signal) => {
    let name = "sentence";
    if (source.type === CUE_MIME_TYPE) name = "thinking tone";
    if (source === PLUGIN_SOUND) name = "plugin sound";
    log.push(`play ${name}`);
    await new Promise<void>((resolve, reject) => {
      endSound = resolve;
      signal.addEventListener("abort", () => {
        log.push(`cut ${name}`);
        reject(new Error("Playback stopped"));
      });
    });
    return 0.1;
  });
  const runtime = createVoiceRuntime({
    engine: {
      initialize: async () => {},
      destroy: async () => output.destroy(),
      startCapture: async () => {},
      stopCapture: async () => {},
      toggleMute: () => false,
      isMuted: () => false,
      play: output.play,
      stop: output.stop,
      clearQueue: output.clearQueue,
      isPlaying: output.isPlaying,
    },
    getServerInfo: () => createServerInfo(),
    activateKeepAwake: async () => {},
    deactivateKeepAwake: async () => {},
    loadThinkingCue: loadPreloadedCue,
  });
  runtime.registerSession({
    serverId: "server-1",
    setVoiceMode: async () => {},
    sendVoiceAudioChunk: async () => {},
    audioPlayed: async (chunkId) => {
      log.push(`confirm ${chunkId}`);
    },
    abortRequest: async () => {
      log.push("abort agent");
    },
    setAssistantAudioPlaying: () => {},
  });
  await runtime.startVoice("server-1", "agent-1");
  runtime.onTurnEvent("server-1", "agent-1", "turn_started");

  const settle = () => vi.advanceTimersByTimeAsync(0);
  return {
    runtime,
    log,
    playPluginSound: () => output.play(PLUGIN_SOUND),
    async speak(sentence: string) {
      runtime.handleAudioOutput(
        "server-1",
        createAudioPayload({ id: sentence, groupId: sentence, chunkIndex: 0, isLastChunk: true }),
      );
      await settle();
    },
    async endSound() {
      endSound();
      await settle();
    },
    async stopReply() {
      runtime.stopSpokenReply();
      await settle();
    },
  };
}

describe("voice runtime", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts voice when adapter is ready", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");

    expect(engine.initialize).toHaveBeenCalled();
    expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-1");
    expect(engine.startCapture).toHaveBeenCalled();
    expect(runtime.getSnapshot()).toMatchObject({
      phase: "listening",
      isVoiceMode: true,
      activeServerId: "server-1",
      activeAgentId: "agent-1",
    });
  });

  it("streams continuous PCM chunks and waits after receiving a transcript", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.handleCapturePcm(new Uint8Array(32000));
    expect(runtime.getSnapshot().phase).toBe("listening");

    expect(adapter.sendVoiceAudioChunk).toHaveBeenLastCalledWith(
      expect.any(String),
      "audio/pcm;rate=16000;bits=16",
    );

    runtime.onTranscriptionResult("server-1", "hello");
    expect(runtime.getSnapshot().phase).toBe("waiting");
  });

  it("moves from listening to playing on the first assistant audio", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine: _engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onAssistantAudioStarted("server-1");

    expect(runtime.getSnapshot().phase).toBe("playing");
    expect(adapter.setAssistantAudioPlaying).toHaveBeenCalledWith(true);
  });

  it("starts playback on the first chunk before isLastChunk arrives", async () => {
    const adapter = createSessionAdapter();
    let resolvePlay!: (duration: number) => void;
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolvePlay = resolve;
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );

    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
      expect(runtime.getSnapshot().phase).toBe("playing");
      expect(adapter.audioPlayed).not.toHaveBeenCalled();
    });

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    expect(engine.play).toHaveBeenCalledTimes(1);
    resolvePlay(0.1);

    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-0");
      expect(engine.play).toHaveBeenCalledTimes(2);
    });
  });

  it("acknowledges chunks only after they are consumed and finishes after the final chunk", async () => {
    const adapter = createSessionAdapter();
    const playResolvers: Array<(duration: number) => void> = [];
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          playResolvers.push(resolve);
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();
    playResolvers.length = 0;

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
    });
    expect(adapter.audioPlayed).not.toHaveBeenCalled();

    playResolvers.shift()!(0.1);
    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-0");
      expect(engine.play).toHaveBeenCalledTimes(2);
    });

    playResolvers.shift()!(0.1);
    await vi.waitFor(() => {
      expect(adapter.audioPlayed).toHaveBeenCalledWith("chunk-1");
      expect(runtime.getSnapshot().phase).toBe("waiting");
    });
  });

  it("leaves playback phase unchanged after assistant playback while the turn is still active", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    runtime.onAssistantAudioStarted("server-1");
    runtime.onAssistantAudioFinished("server-1");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    expect(engine.play).toHaveBeenCalled();
  });

  it("starts the thinking tone once the wait for a reply outlasts an inter-segment gap", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS - 1);
    expect(engine.play).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(engine.play).toHaveBeenCalled();
  });

  it("does not restart the thinking tone from local detection jitter while waiting", async () => {
    const adapter = createSessionAdapter();
    let resolvePlay!: (duration: number) => void;
    const engine = createAudioEngineMock();
    vi.mocked(engine.play).mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          resolvePlay = resolve;
        }),
    );
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    expect(runtime.getSnapshot().phase).toBe("waiting");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    expect(engine.play).toHaveBeenCalledTimes(1);
    vi.mocked(engine.stop).mockClear();
    vi.mocked(engine.clearQueue).mockClear();

    runtime.handleCaptureVolume(REALTIME_VOICE_VAD_CONFIG.volumeThreshold + 0.05);
    runtime.handleCaptureVolume(0);

    expect(engine.stop).not.toHaveBeenCalled();
    expect(engine.clearQueue).not.toHaveBeenCalled();
    expect(engine.play).toHaveBeenCalledTimes(1);

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stop).not.toHaveBeenCalled();
    expect(engine.clearQueue).not.toHaveBeenCalled();
    expect(vi.mocked(engine.play).mock.calls[0][1]?.aborted).toBe(true);

    resolvePlay(0.1);
  });

  it("does not play the thinking tone in the gap between two segments of one reply", async () => {
    const adapter = createSessionAdapter();
    const engine = createAudioEngineMock();
    const played: string[] = [];
    vi.mocked(engine.play).mockImplementation(async (source: { type: string }) => {
      played.push(source.type);
      return 0.1;
    });
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "seg-1-chunk-0",
        groupId: "seg-1",
        chunkIndex: 0,
        isLastChunk: true,
      }),
    );
    await vi.waitFor(() => {
      expect(runtime.getSnapshot().phase).toBe("waiting");
    });

    await vi.advanceTimersByTimeAsync(400);

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "seg-2-chunk-0",
        groupId: "seg-2",
        chunkIndex: 0,
        isLastChunk: true,
      }),
    );
    await vi.waitFor(() => {
      expect(played).toContain(SEGMENT_MIME_TYPE);
    });

    const replyStart = played.indexOf(SEGMENT_MIME_TYPE);
    expect(replyStart).toBeGreaterThanOrEqual(0);
    expect(played.slice(replyStart).filter((type) => type === CUE_MIME_TYPE)).toEqual([]);
  });

  it("ends a queued thinking tone without cutting a plugin's own sound", async () => {
    const voice = await startSpokenReply();
    const pluginSound = voice.playPluginSound();
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);

    await voice.speak("one");
    await voice.endSound();

    await expect(pluginSound).resolves.toBe(0.1);
    expect(voice.log).toEqual(["play plugin sound", "play sentence"]);
  });

  it("returns to listening after assistant playback once the turn is complete", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS);
    runtime.onAssistantAudioStarted("server-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_completed");
    runtime.onAssistantAudioFinished("server-1");

    expect(runtime.getSnapshot().phase).toBe("listening");
    expect(engine.play).toHaveBeenCalled();
  });

  it("keeps local volume alone non-authoritative for playback interruption", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    runtime.onAssistantAudioStarted("server-1");
    vi.mocked(engine.stop).mockClear();
    vi.mocked(engine.clearQueue).mockClear();

    runtime.handleCaptureVolume(0.5);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(false);
    expect(adapter.abortRequest).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("playing");
  });

  it("keeps the meter white state driven by server speech detection", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.handleCaptureVolume(0.7);

    expect(runtime.getTelemetrySnapshot()).toMatchObject({
      volume: expect.any(Number),
      isSpeaking: false,
    });

    runtime.onServerSpeechStateChanged("server-1", true);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(true);

    runtime.onServerSpeechStateChanged("server-1", false);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(false);
  });

  it("stops assistant playback immediately when server speech starts", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onAssistantAudioStarted("server-1");

    runtime.onServerSpeechStateChanged("server-1", true);

    expect(engine.stop).toHaveBeenCalled();
    expect(engine.clearQueue).toHaveBeenCalled();
    expect(adapter.setAssistantAudioPlaying).toHaveBeenCalledWith(false);
    expect(runtime.getTelemetrySnapshot().isSpeaking).toBe(true);
  });

  it("drops queued voice chunks that arrive after server speech interrupts playback", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    vi.mocked(engine.play).mockClear();

    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-0",
        groupId: "group-1",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );
    await vi.waitFor(() => {
      expect(engine.play).toHaveBeenCalledTimes(1);
    });

    runtime.onServerSpeechStateChanged("server-1", true);
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "chunk-1",
        groupId: "group-1",
        chunkIndex: 1,
        isLastChunk: true,
      }),
    );

    expect(engine.stop).toHaveBeenCalled();
    expect(engine.clearQueue).toHaveBeenCalled();
    expect(vi.mocked(adapter.audioPlayed).mock.calls.flat()).not.toContain("chunk-1");
  });

  it("keeps the composer in voice mode until cleanup completes", async () => {
    const { runtime } = createRuntime();
    runtime.registerSession(createSessionAdapter());
    await runtime.startVoice("server-1", "agent-1");

    const stopping = runtime.stopVoice();
    expect(runtime.isVoiceModeForAgent("server-1", "agent-1")).toBe(true);
    await stopping;
    expect(runtime.isVoiceModeForAgent("server-1", "agent-1")).toBe(false);
  });

  it("clears speech telemetry as soon as shutdown begins", async () => {
    const { runtime } = createRuntime();
    runtime.registerSession(createSessionAdapter());
    await runtime.startVoice("server-1", "agent-1");
    runtime.onServerSpeechStateChanged("server-1", true);

    const stopping = runtime.stopVoice();
    runtime.onServerSpeechStateChanged("server-1", false);
    runtime.handleCaptureVolume(0.7);
    expect(runtime.getTelemetrySnapshot()).toMatchObject({
      isSpeaking: false,
      segmentDuration: 0,
      volume: 0,
    });
    await stopping;
  });

  it("ignores reconnect completion during shutdown", async () => {
    const { runtime } = createRuntime();
    const adapter = createSessionAdapter();
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");
    const reconnect = Promise.withResolvers<void>();
    const disable = Promise.withResolvers<void>();
    adapter.setVoiceMode = (enabled) => (enabled ? reconnect.promise : disable.promise);
    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);

    const stopping = runtime.stopVoice();
    reconnect.resolve();
    await vi.advanceTimersByTimeAsync(0);
    runtime.handleCapturePcm(new Uint8Array(32));
    expect(adapter.sendVoiceAudioChunk).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().isVoiceSwitching).toBe(true);
    disable.resolve();
    await stopping;
  });

  it("acknowledges audio without playing it during shutdown", async () => {
    const { runtime, engine } = createRuntime();
    const adapter = createSessionAdapter();
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    const stopping = runtime.stopVoice();
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "late",
        groupId: "group",
        chunkIndex: 0,
        isLastChunk: false,
      }),
    );
    await stopping;
    expect(adapter.audioPlayed).toHaveBeenCalledWith("late");
    expect(engine.play).not.toHaveBeenCalled();

    await runtime.startVoice("server-1", "agent-1");
    runtime.handleAudioOutput(
      "server-1",
      createAudioPayload({
        id: "next",
        groupId: "next",
        chunkIndex: 0,
        isLastChunk: true,
      }),
    );
    await vi.waitFor(() => expect(adapter.audioPlayed).toHaveBeenCalledWith("next"));
  });

  it("keeps the thinking tone silent when events arrive during shutdown", async () => {
    const { runtime, engine } = createRuntime();
    runtime.registerSession(createSessionAdapter());
    await runtime.startVoice("server-1", "agent-1");

    const stopping = runtime.stopVoice();
    runtime.onTranscriptionResult("server-1", "hello");
    runtime.onTurnEvent("server-1", "agent-1", "turn_started");
    await stopping;

    expect(runtime.getSnapshot().phase).toBe("disabled");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(engine.play).not.toHaveBeenCalled();
  });

  it("authoritatively stops and suppresses later voice audio", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    await runtime.stopVoice();

    expect(adapter.setVoiceMode).toHaveBeenLastCalledWith(false);
    expect(engine.stopCapture).toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("disabled");
    expect(runtime.shouldPlayVoiceAudio("server-1")).toBe(false);
  });

  it("releases the microphone and wake lock when the daemon rejects stopping voice mode", async () => {
    const adapter = createSessionAdapter();
    const { runtime, engine, deactivateKeepAwake } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    vi.mocked(adapter.setVoiceMode).mockRejectedValue(new Error("socket closed"));

    await expect(runtime.stopVoice()).rejects.toThrow("socket closed");

    expect(engine.stopCapture).toHaveBeenCalled();
    expect(deactivateKeepAwake).toHaveBeenCalled();
    expect(runtime.getSnapshot().phase).toBe("disabled");
  });

  it("rolls daemon voice mode back when capture fails after enabling it", async () => {
    const adapter = createSessionAdapter();
    const engine = createAudioEngineMock();
    vi.mocked(engine.startCapture).mockRejectedValue(new Error("audio focus unavailable"));
    const { runtime } = createRuntime({ engine });
    runtime.registerSession(adapter);

    await expect(runtime.startVoice("server-1", "agent-1")).rejects.toThrow(
      "audio focus unavailable",
    );

    expect(adapter.setVoiceMode).toHaveBeenNthCalledWith(1, true, "agent-1");
    expect(adapter.setVoiceMode).toHaveBeenNthCalledWith(2, false);
    expect(runtime.getSnapshot().phase).toBe("disabled");
  });

  it("returns an explicit not-ready error when the adapter is missing", async () => {
    const { runtime } = createRuntime();
    await expect(runtime.startVoice("server-1", "agent-1")).rejects.toThrow(
      "Voice runtime is not ready for host server-1",
    );
  });

  it("resyncs voice mode after connection recovers", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);

    await runtime.startVoice("server-1", "agent-1");
    vi.mocked(adapter.setVoiceMode).mockClear();

    runtime.updateSessionConnection("server-1", false);
    runtime.updateSessionConnection("server-1", true);
    await Promise.resolve();

    expect(adapter.setVoiceMode).toHaveBeenCalledWith(true, "agent-1");
  });

  describe("stopping a spoken reply", () => {
    it("cuts the spoken reply and confirms the rest of it unplayed, so the agent is not left waiting", async () => {
      const voice = await startSpokenReply();
      await voice.speak("one");
      await voice.speak("two");

      await voice.stopReply();
      await voice.speak("three");

      expect(voice.log).toEqual([
        "play sentence",
        "cut sentence",
        "confirm one",
        "confirm two",
        "confirm three",
      ]);
      expect(voice.runtime.getSnapshot()).toMatchObject({ isVoiceMode: true, phase: "waiting" });
    });

    it("stops a reply that is between two sentences, without a thinking tone in its place", async () => {
      const voice = await startSpokenReply();
      await voice.speak("one");
      await voice.endSound();

      await voice.stopReply();
      await vi.advanceTimersByTimeAsync(THINKING_TONE_MIN_SILENCE_MS * 2);
      await voice.speak("two");

      expect(voice.log).toEqual(["play sentence", "confirm one", "confirm two"]);
    });

    it("speaks the next turn's reply", async () => {
      const voice = await startSpokenReply();
      await voice.speak("one");
      await voice.stopReply();
      voice.runtime.onTurnEvent("server-1", "agent-1", "turn_completed");
      expect(voice.runtime.getSnapshot().phase).toBe("listening");

      voice.runtime.onTurnEvent("server-1", "agent-1", "turn_started");
      await voice.speak("two");
      await voice.endSound();

      expect(voice.log).toEqual([
        "play sentence",
        "cut sentence",
        "confirm one",
        "play sentence",
        "confirm two",
      ]);
    });

    it("keeps a reply that has not begun, and a plugin's own sound", async () => {
      const voice = await startSpokenReply();
      const pluginSound = voice.playPluginSound();

      await voice.stopReply();
      await voice.endSound();
      await expect(pluginSound).resolves.toBe(0.1);
      await voice.speak("one");

      expect(voice.log).toEqual(["play plugin sound", "play sentence"]);
    });
  });

  it("does not emit when the snapshot is unchanged", async () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);
    await runtime.startVoice("server-1", "agent-1");

    const listener = vi.fn();
    const unsubscribe = runtime.subscribe(listener);

    runtime.handleCaptureVolume(0);
    runtime.handleCaptureVolume(0);

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("shows voice mode on for an agent armed on another device until it is disarmed", () => {
    const adapter = createSessionAdapter();
    const { runtime } = createRuntime();
    runtime.registerSession(adapter);
    const listener = vi.fn();
    runtime.subscribe(listener);

    expect(runtime.isVoiceModeForAgent("server-1", "agent-1")).toBe(false);
    runtime.onVoiceModeState("server-1", "agent-1", true);
    expect(runtime.isVoiceModeForAgent("server-1", "agent-1")).toBe(true);
    expect(runtime.isVoiceModeForAgent("server-1", "agent-2")).toBe(false);
    expect(runtime.getSnapshot().activeVoiceAgentKeys).toEqual(["server-1:agent-1"]);
    expect(listener).toHaveBeenCalledTimes(1);

    runtime.onVoiceModeState("server-1", "agent-1", true);
    expect(listener).toHaveBeenCalledTimes(1);

    runtime.onVoiceModeState("server-1", "agent-1", false);
    expect(runtime.isVoiceModeForAgent("server-1", "agent-1")).toBe(false);
    expect(runtime.getSnapshot().activeVoiceAgentKeys).toEqual([]);
  });

  it("keeps remote voice status apart from voice this client owns", async () => {
    const { runtime } = createRuntime();
    runtime.registerSession(createSessionAdapter());
    await runtime.startVoice("server-1", "agent-1");
    runtime.onVoiceModeState("server-1", "agent-2", true);

    expect(runtime.ownsVoiceForAgent("server-1", "agent-1")).toBe(true);
    expect(runtime.ownsVoiceForAgent("server-1", "agent-2")).toBe(false);
    expect(runtime.isVoiceModeForAgent("server-1", "agent-2")).toBe(true);
    expect(runtime.isVoiceModeForAgent("server-1", "agent-1")).toBe(true);
  });

  it("keeps another device's voice ownership when local voice stops", async () => {
    const { runtime } = createRuntime();
    runtime.registerSession(createSessionAdapter());
    runtime.onVoiceModeState("server-1", "agent-b", true);
    await runtime.startVoice("server-1", "agent-a");

    await runtime.stopVoice();

    expect(runtime.getSnapshot().isVoiceMode).toBe(false);
    expect(runtime.getSnapshot().activeVoiceAgentKeys).toEqual(["server-1:agent-b"]);
    expect(runtime.isVoiceModeForAgent("server-1", "agent-b")).toBe(true);
    expect(runtime.ownsVoiceForAgent("server-1", "agent-b")).toBe(false);
  });

  it("replaces cached voice ownership for one server when a snapshot reconciles", () => {
    const { runtime } = createRuntime();
    runtime.onVoiceModeState("server-1", "agent-stale", true);
    runtime.onVoiceModeState("server-2", "agent-other", true);

    runtime.onVoiceModeSnapshot("server-1");

    expect(runtime.isVoiceModeForAgent("server-1", "agent-stale")).toBe(false);
    expect(runtime.isVoiceModeForAgent("server-2", "agent-other")).toBe(true);
    runtime.onVoiceModeState("server-1", "agent-live", true);
    expect(runtime.getSnapshot().activeVoiceAgentKeys).toEqual([
      "server-2:agent-other",
      "server-1:agent-live",
    ]);
  });
});
