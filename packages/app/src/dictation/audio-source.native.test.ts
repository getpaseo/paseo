import { describe, expect, it, vi } from "vitest";
import type { AudioEngineCallbacks } from "@/audio";
import { createGpuiAudioEngine } from "@/audio/gpui-audio-engine";
import { createNativeAudioEngine, type NativeAudioEngineDeps } from "@/audio/native-audio-engine";
import { createDeferred } from "@/test-utils/deferred";
import { fakeAudioCapture, fakeTwoWayAudio } from "@/test-utils/fake-native-audio";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import { createDictationAudioSource } from "./audio-source.native";
import type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
} from "./audio-source.types";

function createNativeHarness(
  native: NativeAudioEngineDeps["native"],
  config: DictationAudioSourceConfig,
) {
  let engineCallbacks: AudioEngineCallbacks | null = null;
  const source = createDictationAudioSource(config, {
    createEngine: (callbacks, options) => {
      engineCallbacks = callbacks;
      return createNativeAudioEngine(
        { native, playEncodedAudio: async () => 0 },
        callbacks,
        options,
      );
    },
  });
  return {
    source,
    callbacks: () => {
      if (!engineCallbacks) throw new Error("Expected engine to be created");
      return engineCallbacks;
    },
  };
}

function createGpuiSource(
  module: ReturnType<typeof fakeAudioCapture>["module"],
  config: DictationAudioSourceConfig,
): DictationAudioSourceController {
  return createDictationAudioSource(config, {
    createEngine: (callbacks, options) => createGpuiAudioEngine(() => module, callbacks, options),
  });
}

describe("createDictationAudioSource (native)", () => {
  it("emits raw Uint8Array PCM segments and reuses one AudioEngine until destroy()", async () => {
    const fake = fakeTwoWayAudio();
    const segments: Uint8Array[] = [];
    const volumes: number[] = [];
    const pausedStates: boolean[] = [];
    const { source } = createNativeHarness(fake.native, {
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

  it("serializes stopCapture() -> startCapture(), drains until superseded, and ignores late telemetry during stop", async () => {
    const fake = fakeTwoWayAudio({ holdStop: true });
    const segments: Uint8Array[] = [];
    const onInterruption = vi.fn();
    const { source, callbacks } = createNativeHarness(fake.native, {
      onPcmSegment: (pcm16) => segments.push(pcm16),
      onInterruption,
    });

    await source.start();
    fake.emitVolume(0.75);
    fake.emitInterruption("capture_paused");

    const stopBegins = fake.nextStopBegins();
    const stopA = source.stop();
    await stopBegins;

    // During non-discard stop, late UI telemetry is ignored directly at the controller boundary
    // while in-flight PCM drain frames emitted from the native module still pass through.
    fake.emitVolume(0.95);
    callbacks().onVolumeLevel(0.95);
    callbacks().onCaptureAvailabilityChange?.(false);
    callbacks().onInterruption?.();
    expect(source.getVolume()).toBe(0);
    expect(source.isPaused()).toBe(false);
    expect(onInterruption).not.toHaveBeenCalled();

    fake.emitChunk(new Uint8Array([0x0a, 0x0b]));
    expect(segments.map((chunk) => Array.from(chunk))).toEqual([[0x0a, 0x0b]]);

    // Starting Recording B while A's stop is held synchronously drops A's late drain frames
    // and serializes the native stop before the new start.
    const startB = source.start();
    fake.emitChunk(new Uint8Array([0xaa, 0xbb]));
    expect(segments).toHaveLength(1);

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

    fake.emitChunk(new Uint8Array([0x01, 0x02]));
    expect(segments.map((chunk) => Array.from(chunk))).toEqual([
      [0x0a, 0x0b],
      [0x01, 0x02],
    ]);

    // Active interruption resets state and invokes onInterruption once.
    fake.emitVolume(0.5);
    fake.emitInterruption("blocked");
    expect(source.getVolume()).toBe(0);
    expect(source.isPaused()).toBe(false);
    expect(onInterruption).toHaveBeenCalledTimes(1);

    await source.destroy();
  });

  it("rejects cancelled start() with AttemptCancelledError on both discard and non-discard stop()", async () => {
    for (const discard of [false, true]) {
      const fake = fakeTwoWayAudio({ holdStart: true });
      const { source } = createNativeHarness(fake.native, { onPcmSegment: () => {} });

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

  it("drops in-flight frames synchronously before discard settles and aborts stop drain on stop({ discard: true })", async () => {
    const fake = fakeTwoWayAudio({ holdStop: true });
    const segments: Uint8Array[] = [];
    const { source } = createNativeHarness(fake.native, {
      onPcmSegment: (pcm16) => segments.push(pcm16),
    });

    await source.start();
    const stopBegins = fake.nextStopBegins();
    const drainingStop = source.stop();
    await stopBegins;

    const midDiscardStop = source.stop({ discard: true });
    fake.emitChunk(new Uint8Array([0xfe, 0xed]));
    await Promise.all([midDiscardStop, drainingStop]);

    expect(segments).toEqual([]);
    expect(fake.isRecording()).toBe(false);

    // Direct discard stop also drops frames synchronously before cleanup settles.
    await source.start();
    const directDiscardStop = source.stop({ discard: true });
    fake.emitChunk(new Uint8Array([0xde, 0xad]));
    await directDiscardStop;
    expect(segments).toEqual([]);
    expect(fake.isRecording()).toBe(false);
    await source.destroy();
  });

  it("forwards preferred inputDeviceId directly into native startDictation", async () => {
    const fake = fakeTwoWayAudio();
    const { source } = createNativeHarness(fake.native, { onPcmSegment: () => {} });

    await source.start({ inputDeviceId: "android:bt:pixel-buds-pro-2" });
    await source.stop();
    await source.start({ inputDeviceId: null });
    await source.stop();

    expect(fake.dictationDeviceIds).toEqual(["android:bt:pixel-buds-pro-2", null]);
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

    const finalStopBegins = fake.nextStopBegins();
    const finalStop = source.stop();
    await finalStopBegins;
    fake.finishStop();
    await finalStop;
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

  it("fires onCaptureLive on first PCM chunk (including silent PCM) and awaits async unmute before stopCapture() and destroy()", async () => {
    const fake = fakeAudioCapture();
    const events: string[] = [];
    const segments: Uint8Array[] = [];
    let unmuteGate = createDeferred<void>();
    let liveCount = 0;

    const origStop = fake.module.stop;
    fake.module.stop = async () => {
      events.push("stopCapture:begin");
      await origStop();
      events.push("stopCapture:end");
    };

    const source = createGpuiSource(fake.module, {
      onPcmSegment: (pcm16) => segments.push(pcm16),
      onCaptureLive: () => {
        liveCount += 1;
        events.push(`live:${liveCount}`);
        const gate = unmuteGate;
        return async () => {
          events.push(`unmute:start:${liveCount}`);
          await gate.promise;
          events.push(`unmute:done:${liveCount}`);
        };
      },
    });

    // Stopped before any PCM arrives -> never fires onCaptureLive.
    await source.start();
    expect(liveCount).toBe(0);
    await source.stop();
    expect(liveCount).toBe(0);

    // Silent PCM chunk (all zero bytes) still fires onCaptureLive.
    events.length = 0;
    segments.length = 0;
    unmuteGate = createDeferred<void>();
    await source.start();
    fake.emitChunk(new Uint8Array([0x00, 0x00, 0x00, 0x00]));
    expect(liveCount).toBe(1);
    expect(segments).toHaveLength(1);

    const stopPromise = source.stop();
    // While unmute is pending, stopCapture must not have begun and live PCM is dropped (no bleed).
    expect(events).toEqual(["live:1", "unmute:start:1"]);
    fake.emitChunk(new Uint8Array([0x7f, 0x7f]));
    expect(segments).toHaveLength(1);
    await Promise.resolve();
    expect(events).toEqual(["live:1", "unmute:start:1"]);

    unmuteGate.resolve();
    await stopPromise;
    expect(events).toEqual([
      "live:1",
      "unmute:start:1",
      "unmute:done:1",
      "stopCapture:begin",
      "stopCapture:end",
    ]);

    // A chunk delivered during a held native stopCapture() AFTER unmute resolves must also be
    // dropped so resumed playback never bleeds into the transcript.
    const heldFake = fakeAudioCapture({ holdStop: true });
    const heldSegments: Uint8Array[] = [];
    const heldUnmute = createDeferred<void>();
    const heldSource = createGpuiSource(heldFake.module, {
      onPcmSegment: (pcm16) => heldSegments.push(pcm16),
      onCaptureLive: () => async () => {
        await heldUnmute.promise;
      },
    });
    await heldSource.start();
    heldFake.emitChunk(new Uint8Array([0x11, 0x22]));
    expect(heldSegments).toHaveLength(1);

    const stopBegins = heldFake.nextStopBegins();
    const heldStopPromise = heldSource.stop();
    heldUnmute.resolve();
    await stopBegins;
    heldFake.emitChunk(new Uint8Array([0x7f, 0x7f]));
    heldFake.finishStop();
    await heldStopPromise;
    expect(heldSegments).toHaveLength(1);
    await heldSource.destroy();

    // Cancel (discard stop) also awaits unmute strictly before stopCapture.
    events.length = 0;
    unmuteGate = createDeferred<void>();
    await source.start();
    fake.emitChunk(new Uint8Array([0x01, 0x02]));
    const cancelPromise = source.stop({ discard: true });
    expect(events).toEqual(["live:2", "unmute:start:2"]);
    await Promise.resolve();
    expect(events).toEqual(["live:2", "unmute:start:2"]);
    unmuteGate.resolve();
    await cancelPromise;
    expect(events).toEqual([
      "live:2",
      "unmute:start:2",
      "unmute:done:2",
      "stopCapture:begin",
      "stopCapture:end",
    ]);

    // Destroy awaits unmute strictly before stopCapture / engine teardown.
    events.length = 0;
    unmuteGate = createDeferred<void>();
    await source.start();
    fake.emitChunk(new Uint8Array([0x03, 0x04]));
    const destroyPromise = source.destroy();
    expect(events).toEqual(["live:3", "unmute:start:3"]);
    await Promise.resolve();
    expect(events).toEqual(["live:3", "unmute:start:3"]);
    unmuteGate.resolve();
    await destroyPromise;
    expect(events).toEqual([
      "live:3",
      "unmute:start:3",
      "unmute:done:3",
      "stopCapture:begin",
      "stopCapture:end",
    ]);
  });

  it("releases live cleanup on native interruption and serializes next start() behind it", async () => {
    const fake = fakeTwoWayAudio();
    const events: string[] = [];
    const unmuteGate = createDeferred<void>();
    const onInterruption = vi.fn(() => events.push("interruption"));

    const { source } = createNativeHarness(fake.native, {
      onPcmSegment: () => {},
      onInterruption,
      onCaptureLive: () => {
        events.push("live");
        return async () => {
          events.push("unmute:start");
          await unmuteGate.promise;
          events.push("unmute:done");
        };
      },
    });

    await source.start();
    fake.emitChunk(new Uint8Array([0x10, 0x00]));
    fake.emitInterruption("blocked");
    expect(events).toEqual(["live", "unmute:start", "interruption"]);
    expect(onInterruption).toHaveBeenCalledTimes(1);

    // Next start() waits for the interruption's unmute cleanup to settle.
    const nextStart = source.start();
    await Promise.resolve();
    expect(fake.log).toEqual(["start:begin", "start:end"]);
    unmuteGate.resolve();
    await nextStart;
    expect(events).toEqual(["live", "unmute:start", "interruption", "unmute:done"]);
    expect(fake.log).toEqual(["start:begin", "start:end", "start:begin", "start:end"]);
    await source.destroy();
  });
});
