import { describe, expect, it, vi } from "vitest";
import { createGpuiAudioEngine } from "@/audio/gpui-audio-engine";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "@/audio/native-audio-engine";
import { fakeAudioCapture, fakeTwoWayAudio } from "@/test-utils/fake-native-audio";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import { createDictationAudioSource } from "./audio-source.native";
import type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
} from "./audio-source.types";

function createNativeSource(
  native: NativeAudioEngineDeps["native"],
  config: DictationAudioSourceConfig,
): DictationAudioSourceController {
  return createDictationAudioSource(config, {
    createEngine: (callbacks, options) =>
      createNativeAudioEngine({ native, playEncodedAudio: async () => 0 }, callbacks, options),
  });
}

function createGpuiSource(
  module: ReturnType<typeof fakeAudioCapture>["module"],
  config: DictationAudioSourceConfig,
): DictationAudioSourceController {
  return createDictationAudioSource(config, {
    createEngine: (callbacks, options) => createGpuiAudioEngine(() => module, callbacks, options),
  });
}

async function stopThroughGate(
  source: DictationAudioSourceController,
  gate: { nextStopBegins(): Promise<void>; finishStop(): void },
): Promise<void> {
  const stopBegins = gate.nextStopBegins();
  const stopPromise = source.stop();
  await stopBegins;
  gate.finishStop();
  await stopPromise;
}

describe("createDictationAudioSource (native)", () => {
  it("emits raw Uint8Array PCM segments and reuses one AudioEngine until destroy()", async () => {
    const fake = fakeTwoWayAudio();
    const segments: Uint8Array[] = [];
    const volumes: number[] = [];
    const pausedStates: boolean[] = [];
    const source = createNativeSource(fake.native, {
      onPcmSegment: (pcm16) => segments.push(pcm16),
      onVolumeChange: (level) => volumes.push(level),
      onPausedChange: (paused) => pausedStates.push(paused),
    });

    await source.start();
    fake.emitChunk(new Uint8Array([0x10, 0x00, 0x20, 0x00]));
    fake.emitVolume(0.6);
    fake.emitInterruption("capture_paused");
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(segments[0])).toEqual([0x10, 0x00, 0x20, 0x00]);
    expect(source.getVolume()).toBe(0.6);
    expect(source.isPaused()).toBe(true);

    await source.stop();
    expect(source.getVolume()).toBe(0);
    expect(source.isPaused()).toBe(false);
    expect(fake.calls).toEqual({ initialize: 1, tearDown: 0 });

    await source.start();
    fake.emitChunk(new Uint8Array([0x30, 0x00, 0x40, 0x00]));
    await source.stop();
    expect(Array.from(segments[1])).toEqual([0x30, 0x00, 0x40, 0x00]);
    expect(fake.calls).toEqual({ initialize: 1, tearDown: 0 });

    await source.destroy();
    expect(fake.calls).toEqual({ initialize: 1, tearDown: 1 });
    expect(fake.hasEngine()).toBe(false);
    expect(volumes.at(-1)).toBe(0);
    expect(pausedStates.at(-1)).toBe(false);
  });

  it("serializes stopCapture() -> startCapture() and drops Recording A late frames when Recording B starts", async () => {
    const fake = fakeTwoWayAudio({ holdStop: true });
    const segments: Uint8Array[] = [];
    const source = createNativeSource(fake.native, {
      onPcmSegment: (pcm16) => segments.push(pcm16),
    });

    await source.start();
    const stopBegins = fake.nextStopBegins();
    const stopA = source.stop();
    await stopBegins;

    const startB = source.start();
    fake.emitChunk(new Uint8Array([0xaa, 0xbb]));
    expect(segments).toEqual([]);
    await Promise.resolve();
    expect(fake.isRecording()).toBe(true);

    fake.finishStop();
    await Promise.all([stopA, startB]);

    fake.emitChunk(new Uint8Array([0x01, 0x02]));
    expect(segments).toHaveLength(1);
    expect(Array.from(segments[0])).toEqual([0x01, 0x02]);

    await stopThroughGate(source, fake);
    await source.destroy();
  });

  it("rejects cancelled start() with AttemptCancelledError on both discard and non-discard stop()", async () => {
    for (const discard of [false, true]) {
      const fake = fakeTwoWayAudio({ holdStart: true });
      const source = createNativeSource(fake.native, { onPcmSegment: () => {} });

      const startBegins = fake.nextStartBegins();
      const startPromise = source.start();
      await startBegins;

      await source.stop({ discard });
      fake.finishStart();

      await expect(startPromise).rejects.toThrow(AttemptCancelledError);
      expect(fake.isRecording()).toBe(false);
      await source.destroy();
    }
  });

  it("ignores late volume and availability events during non-discard stop() and fires interruption once", async () => {
    const fake = fakeTwoWayAudio({ holdStop: true });
    const onInterruption = vi.fn();
    const source = createNativeSource(fake.native, { onPcmSegment: () => {}, onInterruption });

    await source.start();
    fake.emitVolume(0.75);
    fake.emitInterruption("capture_paused");

    const stopBegins = fake.nextStopBegins();
    const stopPromise = source.stop();
    await stopBegins;

    fake.emitVolume(0.95);
    fake.emitInterruption("capture_paused");
    expect(source.getVolume()).toBe(0);
    expect(source.isPaused()).toBe(false);

    fake.finishStop();
    await stopPromise;

    await source.start();
    fake.emitVolume(0.5);
    fake.emitInterruption("blocked");
    expect(source.getVolume()).toBe(0);
    expect(source.isPaused()).toBe(false);
    expect(onInterruption).toHaveBeenCalledTimes(1);
    await source.destroy();
  });
});

describe("createDictationAudioSource (GPUI)", () => {
  it("emits raw Uint8Array segments, serializes stop -> start, and cancels pending start cleanly", async () => {
    const fake = fakeAudioCapture({ holdStop: true });
    const segments: Uint8Array[] = [];
    const source = createGpuiSource(fake.module, {
      onPcmSegment: (pcm16) => segments.push(pcm16),
    });

    await source.start();
    fake.emitChunk(new Uint8Array([0x05, 0x06, 0x07, 0x08]));
    expect(segments[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(segments[0])).toEqual([0x05, 0x06, 0x07, 0x08]);

    const stopBegins = fake.nextStopBegins();
    const stopA = source.stop();
    await stopBegins;

    const startB = source.start();
    await Promise.resolve();
    expect(fake.log).toEqual(["start:begin", "start:end", "stop:begin"]);

    fake.finishStop();
    await Promise.all([stopA, startB]);
    expect(fake.log).toEqual([
      "start:begin",
      "start:end",
      "stop:begin",
      "stop",
      "start:begin",
      "start:end",
    ]);

    await stopThroughGate(source, fake);
    await source.destroy();

    const holdStartFake = fakeAudioCapture({ holdStart: true });
    const cancelSource = createGpuiSource(holdStartFake.module, { onPcmSegment: () => {} });
    const startBegins = holdStartFake.nextStartBegins();
    const startPromise = cancelSource.start();
    await startBegins;

    await cancelSource.stop();
    holdStartFake.finishStart();

    await expect(startPromise).rejects.toThrow(AttemptCancelledError);
    expect(holdStartFake.isCapturing()).toBe(false);
    await cancelSource.destroy();
  });
});
