import { describe, expect, it } from "vitest";
import type { AudioCaptureModule } from "@/audio/audio-capture-module";
import { createGpuiAudioEngine } from "@/audio/gpui-audio-engine";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "@/audio/native-audio-engine";
import { createDictationAudioSource } from "./audio-source.native";

type Listener<T> = (event: T) => void;

function createFakeTwoWayAudio() {
  let recording = false;
  let initialized = false;
  const listeners = {
    mic: new Set<Listener<{ data: Uint8Array }>>(),
    volume: new Set<Listener<{ data: number }>>(),
    interruption: new Set<Listener<{ data: string }>>(),
  };

  const native: NativeAudioEngineDeps["native"] = {
    initialize: async () => (initialized = true),
    tearDown: () => {
      initialized = false;
      recording = false;
    },
    toggleRecording: (value) => (recording = value),
    startDictation: () => (recording = true),
    releaseAudioSession: () => {},
    playPCMData: () => {},
    resumePlayback: () => {},
    stopPlayback: () => {},
    getMicrophonePermissionsAsync: async () => ({ granted: true }),
    requestMicrophonePermissionsAsync: async () => ({ granted: true }),
    addExpoTwoWayAudioEventListener(event, listener) {
      const byEvent = {
        onMicrophoneData: listeners.mic,
        onInputVolumeLevelData: listeners.volume,
        onAudioInterruption: listeners.interruption,
      };
      const target = byEvent[event];
      target.add(listener as never);
      return { remove: () => void target.delete(listener as never) };
    },
  };

  return {
    native,
    isRecording: () => recording,
    isInitialized: () => initialized,
    emitPcm: (data: Uint8Array) => listeners.mic.forEach((l) => l({ data })),
    emitVolume: (data: number) => listeners.volume.forEach((l) => l({ data })),
    emitInterruption: (data: string) => listeners.interruption.forEach((l) => l({ data })),
  };
}

function createFakeGpuiCapture() {
  let capturing = false;
  const dataListeners = new Set<Listener<{ data: string }>>();
  const volumeListeners = new Set<Listener<{ data: number }>>();
  const errorListeners = new Set<Listener<{ code: string; message: string }>>();

  const module: AudioCaptureModule = {
    getPermission: async () => "granted",
    requestPermission: async () => "granted",
    start: async () => void (capturing = true),
    stop: async () => void (capturing = false),
    onMicrophoneData: (l) => (dataListeners.add(l), { remove: () => void dataListeners.delete(l) }),
    onInputVolumeLevelData: (l) => (
      volumeListeners.add(l), { remove: () => void volumeListeners.delete(l) }
    ),
    onCaptureError: (l) => (errorListeners.add(l), { remove: () => void errorListeners.delete(l) }),
  };

  return {
    module,
    isCapturing: () => capturing,
    emitPcm: (pcm: Uint8Array) =>
      dataListeners.forEach((l) => l({ data: Buffer.from(pcm).toString("base64") })),
    emitVolume: (data: number) => volumeListeners.forEach((l) => l({ data })),
  };
}

describe("createDictationAudioSource (native: iOS/Android & GPUI)", () => {
  it("emits raw Uint8Array PCM chunks without base64 encoding across native iOS/Android capture", async () => {
    const fake = createFakeTwoWayAudio();
    const chunks: Uint8Array[] = [];
    const volumes: number[] = [];
    const pausedStates: boolean[] = [];
    let interruptions = 0;

    const source = createDictationAudioSource(
      {
        onPcmSegment: (pcm) => chunks.push(pcm),
        onVolumeChange: (level) => volumes.push(level),
        onPausedChange: (paused) => pausedStates.push(paused),
        onInterruption: () => void (interruptions += 1),
      },
      {
        createEngine: (callbacks, options) =>
          createNativeAudioEngine(
            { native: fake.native, playEncodedAudio: async () => 0 },
            callbacks,
            options,
          ),
      },
    );

    await source.start();
    fake.emitPcm(new Uint8Array([0x12, 0x34, 0x56, 0x78]));
    fake.emitVolume(0.65);
    fake.emitInterruption("capture_paused");
    fake.emitInterruption("capture_resumed");

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(chunks[0])).toEqual([0x12, 0x34, 0x56, 0x78]);
    expect(volumes).toEqual([0.65]);
    expect(pausedStates).toEqual([true, false]);

    fake.emitInterruption("blocked");
    expect(interruptions).toBe(1);

    await source.start();
    await source.stop();
    expect(fake.isRecording()).toBe(false);
    expect(volumes.at(-1)).toBe(0);

    await source.dispose();
    expect(fake.isInitialized()).toBe(false);
    fake.emitPcm(new Uint8Array([0xff, 0xee]));
    expect(chunks).toHaveLength(1);
    await expect(source.start()).rejects.toThrow("disposed");
  });

  it("emits raw Uint8Array PCM chunks from the GPUI audio capture adapter and cleans up on dispose", async () => {
    const gpuiCapture = createFakeGpuiCapture();
    const chunks: Uint8Array[] = [];
    const volumes: number[] = [];

    const source = createDictationAudioSource(
      {
        onPcmSegment: (pcm) => chunks.push(pcm),
        onVolumeChange: (level) => volumes.push(level),
      },
      {
        createEngine: (callbacks, options) =>
          createGpuiAudioEngine(() => gpuiCapture.module, callbacks, options),
      },
    );

    await source.start();
    const payload = Uint8Array.from([1, 2, 3, 4, 250, 251, 252, 253]);
    gpuiCapture.emitPcm(payload);
    gpuiCapture.emitVolume(0.3);

    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(chunks[0])).toEqual(Array.from(payload));
    expect(volumes).toEqual([0.3]);

    await source.dispose();
    expect(gpuiCapture.isCapturing()).toBe(false);
    gpuiCapture.emitPcm(new Uint8Array([9, 9]));
    expect(chunks).toHaveLength(1);
  });
});
