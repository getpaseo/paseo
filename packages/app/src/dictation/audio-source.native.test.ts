import { describe, expect, it } from "vitest";
import {
  createAudioCaptureTwoWayAudio,
  type AudioCaptureModule,
} from "@/audio/audio-capture-module";
import type {
  AudioEngine,
  AudioEngineCallbacks,
  AudioEngineOptions,
} from "@/audio/audio-engine-types";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "@/audio/native-audio-engine";
import { createDeferred, type Deferred } from "@/test-utils/deferred";
import { createNativeDictationAudioSource } from "./audio-source.native";

type Listener<T> = (event: T) => void;

function createFakeTwoWayAudio() {
  const listeners = {
    mic: new Set<Listener<{ data: Uint8Array }>>(),
    volume: new Set<Listener<{ data: number }>>(),
    interruption: new Set<Listener<{ data: string }>>(),
  };
  let engine: { recording: boolean; sessionActive: boolean } | null = null;
  let initializeCount = 0;
  let tearDownCount = 0;

  const native: NativeAudioEngineDeps["native"] = {
    async initialize() {
      initializeCount += 1;
      engine ??= { recording: false, sessionActive: false };
      return true;
    },
    tearDown() {
      tearDownCount += 1;
      engine = null;
    },
    toggleRecording(value: boolean) {
      if (!engine) return false;
      engine.recording = value;
      if (value) engine.sessionActive = true;
      return value;
    },
    startDictation() {
      if (!engine) return false;
      engine.recording = true;
      engine.sessionActive = true;
      return true;
    },
    releaseAudioSession() {
      if (engine && !engine.recording) engine.sessionActive = false;
    },
    playPCMData() {},
    resumePlayback() {},
    stopPlayback() {},
    async getMicrophonePermissionsAsync() {
      return { granted: true };
    },
    async requestMicrophonePermissionsAsync() {
      return { granted: true };
    },
    addExpoTwoWayAudioEventListener(event: string, listener: unknown) {
      let set: Set<unknown>;
      if (event === "onMicrophoneData") {
        set = listeners.mic;
      } else if (event === "onInputVolumeLevelData") {
        set = listeners.volume;
      } else {
        set = listeners.interruption;
      }
      set.add(listener);
      return { remove: () => void set.delete(listener) };
    },
  };

  return {
    native,
    hasEngine: () => engine !== null,
    isRecording: () => engine?.recording ?? false,
    listenerCount: () => listeners.mic.size + listeners.volume.size + listeners.interruption.size,
    initializeCount: () => initializeCount,
    tearDownCount: () => tearDownCount,
    emitMic: (data: Uint8Array) => listeners.mic.forEach((l) => l({ data })),
    emitVolume: (data: number) => listeners.volume.forEach((l) => l({ data })),
    emitInterruption: (data: string) => listeners.interruption.forEach((l) => l({ data })),
  };
}

function createFakeGpuiCaptureModule() {
  const listeners = {
    data: new Set<Listener<{ data: string }>>(),
    volume: new Set<Listener<{ data: number }>>(),
    error: new Set<Listener<{ code: string; message: string }>>(),
  };
  let capturing = false;

  const module: AudioCaptureModule = {
    async getPermission() {
      return "granted";
    },
    async requestPermission() {
      return "granted";
    },
    async start() {
      capturing = true;
    },
    async stop() {
      capturing = false;
    },
    onMicrophoneData(listener) {
      listeners.data.add(listener);
      return { remove: () => void listeners.data.delete(listener) };
    },
    onInputVolumeLevelData(listener) {
      listeners.volume.add(listener);
      return { remove: () => void listeners.volume.delete(listener) };
    },
    onCaptureError(listener) {
      listeners.error.add(listener);
      return { remove: () => void listeners.error.delete(listener) };
    },
  };

  return {
    module,
    isCapturing: () => capturing,
    listenerCount: () => listeners.data.size + listeners.volume.size + listeners.error.size,
    emitChunk: (pcm: Uint8Array) =>
      listeners.data.forEach((l) => l({ data: Buffer.from(pcm).toString("base64") })),
    emitVolume: (level: number) => listeners.volume.forEach((l) => l({ data: level })),
    emitError: (code: string) => listeners.error.forEach((l) => l({ code, message: code })),
  };
}

interface FakeEngineHandle {
  callbacks: AudioEngineCallbacks;
  options: AudioEngineOptions | undefined;
  startGate: Deferred<void> | null;
  stopGate: Deferred<void> | null;
  stopped: boolean;
  destroyed: boolean;
}

function createControlledEngineFactory() {
  const engines: FakeEngineHandle[] = [];

  const createEngine = (
    callbacks: AudioEngineCallbacks,
    options?: AudioEngineOptions,
  ): AudioEngine => {
    const handle: FakeEngineHandle = {
      callbacks,
      options,
      startGate: null,
      stopGate: null,
      stopped: false,
      destroyed: false,
    };
    engines.push(handle);

    return {
      async initialize() {},
      async destroy() {
        handle.destroyed = true;
      },
      async startCapture() {
        if (handle.startGate) {
          await handle.startGate.promise;
        }
      },
      async stopCapture() {
        handle.stopped = true;
        if (handle.stopGate) {
          await handle.stopGate.promise;
        }
      },
      toggleMute: () => false,
      isMuted: () => false,
      play: async () => 0,
      stop() {},
      clearQueue() {},
      isPlaying: () => false,
    };
  };

  return { engines, createEngine };
}

describe("createNativeDictationAudioSource", () => {
  it("emits raw Uint8Array PCM16 segments without base64 roundtrip on TwoWayAudio", async () => {
    const fake = createFakeTwoWayAudio();
    const segments: Uint8Array[] = [];
    const volumes: number[] = [];

    const source = createNativeDictationAudioSource(
      {
        onPcmSegment: (pcm) => segments.push(pcm),
        onVolumeChange: (v) => volumes.push(v),
      },
      (callbacks, options) =>
        createNativeAudioEngine(
          { native: fake.native, playEncodedAudio: async () => 0 },
          callbacks,
          options,
        ),
    );

    await source.start();
    const raw = Uint8Array.from([1, 2, 3, 4, 250, 255]);
    fake.emitMic(raw);
    fake.emitVolume(0.6);

    expect(segments).toHaveLength(1);
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    // Same Uint8Array reference passes through without re-encoding.
    expect(segments[0]).toBe(raw);
    expect(Array.from(segments[0])).toEqual([1, 2, 3, 4, 250, 255]);
    expect(source.getVolume()).toBe(0.6);
    expect(volumes).toEqual([0.6]);

    await source.stop();
    expect(source.getVolume()).toBe(0);
    expect(fake.isRecording()).toBe(false);
    expect(fake.listenerCount()).toBe(0);
    expect(fake.hasEngine()).toBe(false);
  });

  it("emits raw Uint8Array PCM16 segments cleanly through GPUI audio-capture adapter", async () => {
    const capture = createFakeGpuiCaptureModule();
    const twoWay = createAudioCaptureTwoWayAudio(capture.module);
    const segments: Uint8Array[] = [];

    const source = createNativeDictationAudioSource(
      {
        onPcmSegment: (pcm) => segments.push(pcm),
      },
      (callbacks, options) =>
        createNativeAudioEngine(
          { native: twoWay, playEncodedAudio: async () => 0 },
          callbacks,
          options,
        ),
    );

    await source.start();
    expect(capture.isCapturing()).toBe(true);

    const pcm = Uint8Array.from({ length: 64 }, (_, i) => i * 3);
    capture.emitChunk(pcm);

    expect(segments).toHaveLength(1);
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(segments[0])).toEqual(Array.from(pcm));

    await source.stop();
    expect(capture.isCapturing()).toBe(false);
    expect(capture.listenerCount()).toBe(0);
  });

  it("delivers in-flight drain frames on normal stop and drops them on stop({ discard: true })", async () => {
    const factory = createControlledEngineFactory();
    const segments: Uint8Array[] = [];

    const source = createNativeDictationAudioSource(
      { onPcmSegment: (pcm) => segments.push(pcm) },
      factory.createEngine,
    );

    // 1. Normal stop keeps the current generation open while stopCapture() resolves.
    await source.start();
    const engineA = factory.engines[0];
    expect(engineA.options).toEqual({ captureMode: "dictation" });
    engineA.stopGate = createDeferred<void>();

    const normalStop = source.stop();
    const drainChunk = Uint8Array.from([10, 20, 30, 40]);
    engineA.callbacks.onCaptureData(drainChunk);
    engineA.stopGate.resolve();
    await normalStop;

    expect(segments).toHaveLength(1);
    expect(Array.from(segments[0])).toEqual([10, 20, 30, 40]);
    expect(engineA.destroyed).toBe(true);

    // 2. Discard during an in-flight non-discard stop drops subsequent drain frames.
    segments.length = 0;
    await source.start();
    const engineB = factory.engines[1];
    engineB.stopGate = createDeferred<void>();

    const inFlightStop = source.stop();
    await source.stop({ discard: true });
    engineB.callbacks.onCaptureData(Uint8Array.from([99, 98]));
    engineB.stopGate.resolve();
    await inFlightStop;

    expect(segments).toEqual([]);
    expect(engineB.destroyed).toBe(true);

    // 3. Direct stop({ discard: true }) drops frames emitted while stopCapture() resolves.
    segments.length = 0;
    await source.start();
    const engineC = factory.engines[2];
    engineC.stopGate = createDeferred<void>();

    const discardStop = source.stop({ discard: true });
    engineC.callbacks.onCaptureData(Uint8Array.from([77, 76]));
    engineC.stopGate.resolve();
    await discardStop;

    expect(segments).toEqual([]);
    expect(engineC.destroyed).toBe(true);
  });

  it("isolates capture generations so delayed callbacks from Recording A never reach Recording B", async () => {
    const factory = createControlledEngineFactory();
    const segments: Uint8Array[] = [];
    const volumes: number[] = [];
    const pausedChanges: boolean[] = [];
    let interruptions = 0;

    const source = createNativeDictationAudioSource(
      {
        onPcmSegment: (pcm) => segments.push(pcm),
        onVolumeChange: (v) => volumes.push(v),
        onPausedChange: (p) => pausedChanges.push(p),
        onInterruption: () => {
          interruptions += 1;
        },
      },
      factory.createEngine,
    );

    // Start Recording A and begin a non-discard stop whose native close is held open.
    await source.start();
    const engineA = factory.engines[0];
    engineA.callbacks.onVolumeLevel(0.4);
    engineA.stopGate = createDeferred<void>();
    const stopA = source.stop();

    // Start Recording B before Recording A finishes stopping.
    await source.start();
    const engineB = factory.engines[1];
    engineB.callbacks.onVolumeLevel(0.8);
    expect(source.getVolume()).toBe(0.8);

    // Delayed callbacks from Recording A must be ignored completely.
    engineA.callbacks.onCaptureData(Uint8Array.from([1, 1, 1]));
    engineA.callbacks.onVolumeLevel(0.1);
    engineA.callbacks.onCaptureAvailabilityChange?.(false);
    engineA.callbacks.onInterruption?.();

    expect(segments).toEqual([]);
    expect(source.getVolume()).toBe(0.8);
    expect(source.isPaused()).toBe(false);
    expect(interruptions).toBe(0);

    // Recording B's own frames and state updates work normally.
    engineB.callbacks.onCaptureData(Uint8Array.from([2, 2, 2]));
    engineB.callbacks.onCaptureAvailabilityChange?.(false);
    expect(segments).toHaveLength(1);
    expect(Array.from(segments[0])).toEqual([2, 2, 2]);
    expect(source.isPaused()).toBe(true);

    // Finishing Recording A's stop must not disturb Recording B.
    engineA.stopGate.resolve();
    await stopA;
    expect(engineA.destroyed).toBe(true);
    expect(engineB.destroyed).toBe(false);
    expect(source.getVolume()).toBe(0.8);
    expect(source.isPaused()).toBe(true);

    // Clean stop of Recording B resets volume and paused.
    await source.stop();
    expect(engineB.destroyed).toBe(true);
    expect(source.getVolume()).toBe(0);
    expect(source.isPaused()).toBe(false);
    expect(volumes).toEqual([0.4, 0, 0.8, 0]);
    expect(pausedChanges).toEqual([true, false]);
  });

  it("handles external interruption once, destroys capture, and ignores late interruptions", async () => {
    const fake = createFakeTwoWayAudio();
    const segments: Uint8Array[] = [];
    let interruptions = 0;

    const source = createNativeDictationAudioSource(
      {
        onPcmSegment: (pcm) => segments.push(pcm),
        onInterruption: () => {
          interruptions += 1;
        },
      },
      (callbacks, options) =>
        createNativeAudioEngine(
          { native: fake.native, playEncodedAudio: async () => 0 },
          callbacks,
          options,
        ),
    );

    await source.start();
    fake.emitVolume(0.5);
    fake.emitInterruption("blocked");
    fake.emitInterruption("blocked");
    fake.emitMic(Uint8Array.from([5, 6, 7]));

    await Promise.resolve();

    expect(interruptions).toBe(1);
    expect(source.getVolume()).toBe(0);
    expect(segments).toEqual([]);
    expect(fake.listenerCount()).toBe(0);
    expect(fake.hasEngine()).toBe(false);
  });

  it("cleans up on multiple start/stop cycles and destroy()", async () => {
    const fake = createFakeTwoWayAudio();
    const segments: Uint8Array[] = [];

    const source = createNativeDictationAudioSource(
      { onPcmSegment: (pcm) => segments.push(pcm) },
      (callbacks, options) =>
        createNativeAudioEngine(
          { native: fake.native, playEncodedAudio: async () => 0 },
          callbacks,
          options,
        ),
    );

    for (let i = 0; i < 3; i += 1) {
      await source.start();
      fake.emitMic(Uint8Array.from([i, i + 1]));
      await source.stop();
    }

    expect(segments).toHaveLength(3);
    expect(segments.map((s) => Array.from(s))).toEqual([
      [0, 1],
      [1, 2],
      [2, 3],
    ]);
    expect(fake.listenerCount()).toBe(0);
    expect(fake.hasEngine()).toBe(false);
    expect(fake.initializeCount()).toBe(3);
    expect(fake.tearDownCount()).toBe(3);

    await source.start();
    await source.destroy();
    expect(fake.listenerCount()).toBe(0);
    expect(fake.hasEngine()).toBe(false);
    expect(fake.isRecording()).toBe(false);
  });
});
