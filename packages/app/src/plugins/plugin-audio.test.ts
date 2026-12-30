import { describe, expect, it, vi } from "vitest";
import type { AudioEngine, AudioEngineCallbacks, AudioPlaybackSource } from "@/audio";
import { createAudioFocusCoordinator } from "@/audio/audio-focus";
import { createVoiceRuntime, type VoiceSessionAdapter } from "@/voice/voice-runtime";
import { createPluginAudioHost } from "./plugin-audio";

interface FakeEngine extends AudioEngine {
  callbacks: AudioEngineCallbacks;
  played: AudioPlaybackSource[];
  options?: { captureMode?: "conversation" | "dictation" };
}

function createFakeEngineFactory() {
  const engines: FakeEngine[] = [];
  const createEngine = vi.fn(
    (callbacks: AudioEngineCallbacks, options?: { captureMode?: "conversation" | "dictation" }) => {
      const engine: FakeEngine = {
        callbacks,
        played: [],
        options,
        initialize: vi.fn().mockResolvedValue(undefined),
        destroy: vi.fn().mockResolvedValue(undefined),
        startCapture: vi.fn().mockResolvedValue(undefined),
        stopCapture: vi.fn().mockResolvedValue(undefined),
        toggleMute: vi.fn().mockReturnValue(false),
        isMuted: vi.fn().mockReturnValue(false),
        play: vi.fn(async (source: AudioPlaybackSource) => {
          engine.played.push(source);
          return 0.1;
        }),
        stop: vi.fn(),
        clearQueue: vi.fn(),
        isPlaying: vi.fn().mockReturnValue(false),
      };
      engines.push(engine);
      return engine;
    },
  );
  return { createEngine, engines };
}

function createHost() {
  const focus = createAudioFocusCoordinator();
  const { createEngine, engines } = createFakeEngineFactory();
  const host = createPluginAudioHost({ createEngine, focus });
  return { host, focus, engines };
}

function createServerInfo() {
  return {
    serverId: "server-1",
    hostname: "host",
    version: "1.0.0",
    capabilities: {
      voice: { dictation: { enabled: true, reason: "" }, voice: { enabled: true, reason: "" } },
    },
  } as never;
}

function createSessionAdapter(): VoiceSessionAdapter {
  return {
    serverId: "server-1",
    setVoiceMode: vi.fn().mockResolvedValue(undefined),
    sendVoiceAudioChunk: vi.fn().mockResolvedValue(undefined),
    audioPlayed: vi.fn().mockResolvedValue(undefined),
    abortRequest: vi.fn().mockResolvedValue(undefined),
    setAssistantAudioPlaying: vi.fn(),
  };
}

describe("plugin audio host", () => {
  it("starts capture, forwards capture data and volume, and unsubscribes", async () => {
    const { host, engines } = createHost();
    const session = await host.open({ captureMode: "dictation" });
    expect(session.sampleRate).toBe(16000);
    expect(engines[0].options).toEqual({ captureMode: "dictation" });

    const received: Uint8Array[] = [];
    const volumes: number[] = [];
    const offData = session.onCaptureData((pcm) => received.push(pcm));
    session.onVolume((level) => volumes.push(level));

    await session.startCapture();
    expect(engines[0].initialize).toHaveBeenCalled();
    expect(engines[0].startCapture).toHaveBeenCalled();

    engines[0].callbacks.onCaptureData(new Uint8Array([1, 2, 3]));
    engines[0].callbacks.onVolumeLevel(0.5);
    offData();
    engines[0].callbacks.onCaptureData(new Uint8Array([4]));

    expect(received).toEqual([new Uint8Array([1, 2, 3])]);
    expect(volumes).toEqual([0.5]);

    await session.stopCapture();
    expect(engines[0].stopCapture).toHaveBeenCalled();
  });

  it("releases focus when startCapture fails", async () => {
    const { host, focus, engines } = createHost();
    const session = await host.open();
    vi.mocked(engines[0].startCapture).mockRejectedValue(new Error("mic busy"));
    await expect(session.startCapture()).rejects.toThrow("mic busy");
    expect(focus.hasPluginCapture()).toBe(false);

    const second = await host.open();
    await second.startCapture();
    expect(focus.hasPluginCapture()).toBe(true);
  });

  it("emits interruption events from the engine", async () => {
    const { host, engines } = createHost();
    const session = await host.open();
    const reasons: string[] = [];
    session.onInterruption((reason) => reasons.push(reason));
    await session.startCapture();
    engines[0].callbacks.onInterruption?.();
    expect(reasons).toEqual(["interruption"]);
  });

  it("plays PCM through the engine playback queue with the requested rate", async () => {
    const { host, engines } = createHost();
    const session = await host.open();
    await session.playPcm(new Uint8Array([1, 0, 2, 0]), { sampleRate: 24000 });
    await session.playPcm(new Uint8Array([3, 0]), { sampleRate: 16000 });
    expect(engines[0].played.map((source) => source.type)).toEqual([
      "audio/pcm;rate=24000;bits=16",
      "audio/pcm;rate=16000;bits=16",
    ]);
    expect(engines[0].played[0].size).toBe(4);
    const bytes = new Uint8Array(await engines[0].played[0].arrayBuffer());
    expect(bytes).toEqual(new Uint8Array([1, 0, 2, 0]));
    await expect(session.playPcm(new Uint8Array([1]), { sampleRate: 0 })).rejects.toThrow(
      "positive sampleRate",
    );
  });

  it("clears playback", async () => {
    const { host, engines } = createHost();
    const session = await host.open();
    session.clearPlayback();
    expect(engines[0].stop).toHaveBeenCalled();
    expect(engines[0].clearQueue).toHaveBeenCalled();
  });

  it("close destroys the engine, stops capture, and is idempotent", async () => {
    const { host, focus, engines } = createHost();
    const session = await host.open();
    await session.startCapture();
    await session.close();
    await session.close();
    expect(engines[0].stopCapture).toHaveBeenCalled();
    expect(engines[0].destroy).toHaveBeenCalledTimes(1);
    expect(focus.hasPluginCapture()).toBe(false);
    await expect(session.startCapture()).rejects.toThrow("closed");
  });

  it("closes sessions when the installation lifetime aborts", async () => {
    const controller = new AbortController();
    const { createEngine, engines } = createFakeEngineFactory();
    const host = createPluginAudioHost({
      createEngine,
      focus: createAudioFocusCoordinator(),
      lifetimeSignal: controller.signal,
    });
    const session = await host.open();
    await session.startCapture();
    controller.abort();
    await vi.waitFor(() => expect(engines[0].destroy).toHaveBeenCalled());
  });

  it("suspends a plugin capture with an audio-focus interruption when voice claims focus", async () => {
    const { host, focus, engines } = createHost();
    const session = await host.open();
    const reasons: string[] = [];
    session.onInterruption((reason) => reasons.push(reason));
    await session.startCapture();

    await focus.claimVoice();

    expect(reasons).toEqual(["audio-focus"]);
    expect(engines[0].stopCapture).toHaveBeenCalledWith({ discard: true });
    expect(focus.hasPluginCapture()).toBe(false);
  });

  it("suspends built-in voice before plugin capture starts", async () => {
    const coordinator = createAudioFocusCoordinator();
    const { createEngine, engines: pluginEngines } = createFakeEngineFactory();
    const pluginHost = createPluginAudioHost({ createEngine, focus: coordinator });
    const suspendVoice = vi.fn().mockResolvedValue(undefined);
    coordinator.registerVoiceSuspend(suspendVoice);
    await coordinator.claimVoice();

    const session = await pluginHost.open();
    await session.startCapture();

    expect(suspendVoice).toHaveBeenCalledTimes(1);
    expect(pluginEngines[0].startCapture).toHaveBeenCalled();
  });

  it("arbitrates between a real voice runtime and a plugin capture in both directions", async () => {
    const coordinator = createAudioFocusCoordinator();
    const { createEngine, engines } = createFakeEngineFactory();
    const pluginHost = createPluginAudioHost({ createEngine, focus: coordinator });

    const voiceEngine = {
      initialize: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn().mockResolvedValue(undefined),
      startCapture: vi.fn().mockResolvedValue(undefined),
      stopCapture: vi.fn().mockResolvedValue(undefined),
      toggleMute: vi.fn().mockReturnValue(false),
      isMuted: vi.fn().mockReturnValue(false),
      play: vi.fn().mockResolvedValue(0.1),
      stop: vi.fn(),
      clearQueue: vi.fn(),
      isPlaying: vi.fn().mockReturnValue(false),
    } satisfies AudioEngine;
    const runtime = createVoiceRuntime({
      engine: voiceEngine,
      getServerInfo: () => createServerInfo(),
      activateKeepAwake: vi.fn().mockResolvedValue(undefined),
      deactivateKeepAwake: vi.fn().mockResolvedValue(undefined),
      loadThinkingCue: async () => ({
        durationMs: 0,
        source: {
          size: 0,
          type: "audio/pcm;rate=16000;bits=16",
          arrayBuffer: async () => new ArrayBuffer(0),
        },
      }),
      audioFocus: coordinator,
    });
    coordinator.registerVoiceSuspend(() => runtime.stopVoice());
    const adapter = createSessionAdapter();
    runtime.registerSession(adapter);

    // Voice first, then plugin capture suspends voice.
    await runtime.startVoice("server-1", "agent-1");
    expect(runtime.getSnapshot().isVoiceMode).toBe(true);
    const session = await pluginHost.open();
    await session.startCapture();
    expect(runtime.getSnapshot().isVoiceMode).toBe(false);
    expect(voiceEngine.stopCapture).toHaveBeenCalled();

    // Plugin capturing, then voice start suspends the plugin capture.
    const reasons: string[] = [];
    session.onInterruption((reason) => reasons.push(reason));
    await runtime.startVoice("server-1", "agent-1");
    expect(reasons).toEqual(["audio-focus"]);
    expect(engines[0].stopCapture).toHaveBeenCalledWith({ discard: true });
    expect(runtime.getSnapshot().isVoiceMode).toBe(true);
    await runtime.stopVoice();
    await session.close();
  });
});
