import { expect, test } from "vitest";
import type { AudioCaptureModule } from "./audio-capture-module";
import { AudioCaptureStartError, type AudioEngineCallbacks } from "./audio-engine-types";
import { createGpuiAudioEngine } from "./gpui-audio-engine";

type Listener<T> = (event: T) => void;

class CaptureError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

// In-memory `@react-native-gpui/audio-capture`: the same surface and semantics as the Rust module
// (permission states, idempotent start/stop, base64 PCM chunks, a rejecting start).
function fakeAudioCapture({
  permission = "granted",
  permissionAfterRequest = "granted",
  startError,
  holdStart = false,
  holdStop = false,
}: {
  permission?: "granted" | "denied" | "undetermined";
  permissionAfterRequest?: "granted" | "denied";
  startError?: CaptureError;
  holdStart?: boolean;
  holdStop?: boolean;
} = {}) {
  const listeners = {
    data: new Set<Listener<{ data: string }>>(),
    volume: new Set<Listener<{ data: number }>>(),
    error: new Set<Listener<{ code: string; message: string }>>(),
  };
  const log: string[] = [];
  let capturing = false;
  // Each held start or stop waits on its own gate; the test opens them in the order it chooses.
  const pendingStarts: Array<() => void> = [];
  const pendingStops: Array<() => void> = [];
  const startBegan: Array<() => void> = [];
  const stopBegan: Array<() => void> = [];

  function subscribe<T>(set: Set<Listener<T>>, listener: Listener<T>) {
    set.add(listener);
    return { remove: () => void set.delete(listener) };
  }

  function releaseNext(pending: Array<() => void>, operation: string) {
    const release = pending.shift();
    if (!release) throw new Error(`No ${operation} is waiting to be released`);
    release();
  }

  function hold(pending: Array<() => void>, began: Array<() => void>) {
    began.shift()?.();
    return new Promise<void>((resolve) => pending.push(resolve));
  }

  const module: AudioCaptureModule = {
    async getPermission() {
      return permission;
    },
    async requestPermission() {
      permission = permissionAfterRequest;
      log.push("requestPermission");
      return permission;
    },
    async start() {
      log.push("start:begin");
      if (holdStart) {
        await hold(pendingStarts, startBegan);
      }
      if (startError) throw startError;
      capturing = true;
      log.push("start:end");
    },
    async stop() {
      log.push("stop:begin");
      if (holdStop) {
        await hold(pendingStops, stopBegan);
      }
      capturing = false;
      log.push("stop");
    },
    onMicrophoneData: (listener) => subscribe(listeners.data, listener),
    onInputVolumeLevelData: (listener) => subscribe(listeners.volume, listener),
    onCaptureError: (listener) => subscribe(listeners.error, listener),
  };

  return {
    module,
    log,
    isCapturing: () => capturing,
    listenerCount: () => listeners.data.size + listeners.volume.size + listeners.error.size,
    /** Settles when the module next begins opening the device. */
    nextStartBegins: () => new Promise<void>((resolve) => startBegan.push(resolve)),
    /** Settles when the module next begins closing the device. */
    nextStopBegins: () => new Promise<void>((resolve) => stopBegan.push(resolve)),
    finishStart: () => releaseNext(pendingStarts, "start"),
    finishStop: () => releaseNext(pendingStops, "stop"),
    emitChunk: (pcm: Uint8Array) =>
      listeners.data.forEach((l) => l({ data: Buffer.from(pcm).toString("base64") })),
    emitVolume: (level: number) => listeners.volume.forEach((l) => l({ data: level })),
    emitFailure: (code: string) => listeners.error.forEach((l) => l({ code, message: code })),
  };
}

// The engine and adapter only chain promises, so one macrotask lets a request that was just made
// run until it is parked on the device queue.
function untilIdle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function dictationEngine(
  capture: ReturnType<typeof fakeAudioCapture>,
  callbacks: Partial<AudioEngineCallbacks> = {},
) {
  return createGpuiAudioEngine(
    () => capture.module,
    { onCaptureData() {}, onVolumeLevel() {}, ...callbacks },
    { captureMode: "dictation" },
  );
}

test("dictation starts the capture module and stops it on stopCapture", async () => {
  const capture = fakeAudioCapture();
  const engine = dictationEngine(capture);

  await engine.startCapture();
  expect(capture.isCapturing()).toBe(true);

  await engine.stopCapture();
  expect(capture.isCapturing()).toBe(false);
});

test("microphone chunks reach the caller as the PCM16 bytes the module sent", async () => {
  const capture = fakeAudioCapture();
  const chunks: Uint8Array[] = [];
  const engine = dictationEngine(capture, { onCaptureData: (pcm) => chunks.push(pcm) });
  await engine.startCapture();

  const pcm = Uint8Array.from({ length: 1280 }, (_, i) => i % 256);
  capture.emitChunk(pcm);

  expect(chunks).toHaveLength(1);
  expect(Array.from(chunks[0])).toEqual(Array.from(pcm));
});

test("input volume levels reach the caller while capturing and reset to 0 on stop", async () => {
  const capture = fakeAudioCapture();
  const levels: number[] = [];
  const engine = dictationEngine(capture, { onVolumeLevel: (level) => levels.push(level) });
  await engine.startCapture();

  capture.emitVolume(0.42);
  await engine.stopCapture();

  expect(levels).toEqual([0.42, 0]);
});

test("an undetermined permission is requested before capture starts", async () => {
  const capture = fakeAudioCapture({ permission: "undetermined" });
  const engine = dictationEngine(capture);

  await engine.startCapture();

  expect(capture.log).toEqual(["requestPermission", "start:begin", "start:end"]);
});

test("a denied microphone permission rejects start with permissionDenied and never opens the device", async () => {
  const capture = fakeAudioCapture({ permission: "denied", permissionAfterRequest: "denied" });
  const engine = dictationEngine(capture);

  const failure = await engine.startCapture().then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(failure).toBeInstanceOf(AudioCaptureStartError);
  expect((failure as AudioCaptureStartError).reason).toBe("permissionDenied");
  expect(capture.log).not.toContain("start:begin");
});

test.each([
  ["E_AUDIO_CAPTURE_PERMISSION_DENIED", "permissionDenied"],
  ["E_AUDIO_CAPTURE_NO_INPUT_DEVICE", "noMicrophone"],
  ["E_AUDIO_CAPTURE_FAILED", "startFailed"],
] as const)("a device that fails to open with %s rejects start with %s", async (code, reason) => {
  const capture = fakeAudioCapture({ startError: new CaptureError(code, "boom") });
  const engine = dictationEngine(capture);

  const failure = await engine.startCapture().then(
    () => undefined,
    (error: unknown) => error,
  );

  expect(failure).toBeInstanceOf(AudioCaptureStartError);
  expect((failure as AudioCaptureStartError).reason).toBe(reason);
});

test("a device failure while capturing interrupts the engine once", async () => {
  const capture = fakeAudioCapture();
  let interruptions = 0;
  const engine = dictationEngine(capture, { onInterruption: () => (interruptions += 1) });
  await engine.startCapture();

  capture.emitFailure("E_AUDIO_CAPTURE_FAILED");
  capture.emitFailure("E_AUDIO_CAPTURE_FAILED");

  expect(interruptions).toBe(1);
});

test("destroy closes the device and unsubscribes from every module event", async () => {
  const capture = fakeAudioCapture();
  const chunks: Uint8Array[] = [];
  const engine = dictationEngine(capture, { onCaptureData: (pcm) => chunks.push(pcm) });
  await engine.startCapture();

  await engine.destroy();
  capture.emitChunk(new Uint8Array(1280));

  expect(capture.isCapturing()).toBe(false);
  expect(capture.listenerCount()).toBe(0);
  expect(chunks).toEqual([]);
});

test("destroying while the device is still opening closes it once it has opened", async () => {
  const capture = fakeAudioCapture({ holdStart: true });
  const engine = dictationEngine(capture);

  const opening = capture.nextStartBegins();
  const starting = engine.startCapture();
  await opening;
  const destroying = engine.destroy();
  capture.finishStart();

  await expect(starting).rejects.toThrow("Audio engine destroyed");
  await destroying;
  expect(capture.isCapturing()).toBe(false);
  expect(capture.log.at(-1)).toBe("stop");
});

test("voice mode stays unavailable without touching the capture module", async () => {
  const engine = createGpuiAudioEngine(
    () => {
      throw new Error("voice mode must not load the capture module");
    },
    { onCaptureData() {}, onVolumeLevel() {} },
  );

  await expect(engine.initialize()).rejects.toThrow("Voice mode is not available");
  await expect(engine.startCapture()).rejects.toThrow("Voice mode is not available");
  expect(engine.isPlaying()).toBe(false);
});

test("destroying an idle engine keeps the microphone open for another engine", async () => {
  const capture = fakeAudioCapture();
  const first = dictationEngine(capture);
  await first.startCapture();
  await first.stopCapture();

  const second = dictationEngine(capture);
  await second.startCapture();
  await first.destroy();

  expect(capture.isCapturing()).toBe(true);
  await second.stopCapture();
  expect(capture.isCapturing()).toBe(false);
});

test("stopCapture settles only after the device has closed", async () => {
  const capture = fakeAudioCapture({ holdStop: true });
  const engine = dictationEngine(capture);
  await engine.startCapture();

  let settled = false;
  const closing = capture.nextStopBegins();
  const stopping = engine.stopCapture().then(() => (settled = true));
  await closing;
  await untilIdle();
  expect(settled).toBe(false);

  capture.finishStop();
  await stopping;
  expect(capture.isCapturing()).toBe(false);
});

test("a start that outlives its destroyed engine rejects only after it has closed the device", async () => {
  const capture = fakeAudioCapture({ holdStart: true, holdStop: true });
  const engine = dictationEngine(capture);
  const opening = capture.nextStartBegins();
  const starting = engine.startCapture();
  await opening;
  await engine.destroy();

  let rejected = false;
  const closing = capture.nextStopBegins();
  const outcome = starting.catch(() => (rejected = true));
  capture.finishStart();
  await closing;
  await untilIdle();
  expect(rejected).toBe(false);
  expect(capture.isCapturing()).toBe(true);

  capture.finishStop();
  await outcome;
  expect(rejected).toBe(true);
  expect(capture.isCapturing()).toBe(false);
});

test("a destroyed engine's late start completion does not close the microphone a newer engine opened", async () => {
  const capture = fakeAudioCapture({ holdStart: true });
  const older = dictationEngine(capture);
  const newer = dictationEngine(capture);

  const olderOpening = capture.nextStartBegins();
  const olderStart = older.startCapture();
  await olderOpening;
  await older.destroy();

  // The newer engine asks to open the device while the older start is still in flight.
  const newerStart = newer.startCapture();
  await untilIdle();

  // Device calls run in order: the older start finishes, then the newer one opens, then the older
  // engine gives its capture back.
  const newerOpening = capture.nextStartBegins();
  capture.finishStart();
  await newerOpening;
  capture.finishStart();
  await newerStart;
  await expect(olderStart).rejects.toThrow("Audio engine destroyed");

  expect(capture.isCapturing()).toBe(true);
  await newer.stopCapture();
  expect(capture.isCapturing()).toBe(false);
});

test("a destroyed engine's late start does not take over a microphone another engine holds", async () => {
  const capture = fakeAudioCapture({ holdStart: true });
  const surviving = dictationEngine(capture);
  const survivingOpening = capture.nextStartBegins();
  const survivingStart = surviving.startCapture();
  await survivingOpening;
  capture.finishStart();
  await survivingStart;

  const closed = dictationEngine(capture);
  const closedOpening = capture.nextStartBegins();
  const closedStart = closed.startCapture();
  await closedOpening;
  const destroying = closed.destroy();
  capture.finishStart();
  await expect(closedStart).rejects.toThrow("Audio engine destroyed");
  await destroying;
  expect(capture.isCapturing()).toBe(true);

  await surviving.stopCapture();
  expect(capture.isCapturing()).toBe(false);
});

test("the microphone stays open until every capturing engine has stopped, in either order", async () => {
  const capture = fakeAudioCapture();
  const first = dictationEngine(capture);
  const second = dictationEngine(capture);
  await first.startCapture();
  await second.startCapture();

  await second.stopCapture();
  expect(capture.isCapturing()).toBe(true);
  await first.stopCapture();
  expect(capture.isCapturing()).toBe(false);
});

test("an engine that stops twice does not close a microphone another engine still holds", async () => {
  const capture = fakeAudioCapture();
  const first = dictationEngine(capture);
  const second = dictationEngine(capture);
  await first.startCapture();
  await second.startCapture();

  await first.stopCapture();
  await first.stopCapture();
  await first.destroy();

  expect(capture.isCapturing()).toBe(true);
});
