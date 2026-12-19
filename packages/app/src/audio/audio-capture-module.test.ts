import { expect, test, vi } from "vitest";
import { createAudioCaptureTwoWayAudio, type AudioCaptureModule } from "./audio-capture-module";
import { createAudioEngine } from "./audio-engine.gpui";
import { AudioCaptureStartError, type AudioEngineCallbacks } from "./audio-engine-types";
import { createNativeAudioEngine } from "./native-audio-engine";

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
}: {
  permission?: "granted" | "denied" | "undetermined";
  permissionAfterRequest?: "granted" | "denied";
  startError?: CaptureError;
  holdStart?: boolean;
} = {}) {
  const listeners = {
    data: new Set<Listener<{ data: string }>>(),
    volume: new Set<Listener<{ data: number }>>(),
    error: new Set<Listener<{ code: string; message: string }>>(),
  };
  const log: string[] = [];
  let capturing = false;
  let releaseStart: (() => void) | undefined;

  function subscribe<T>(set: Set<Listener<T>>, listener: Listener<T>) {
    set.add(listener);
    return { remove: () => void set.delete(listener) };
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
        await new Promise<void>((resolve) => (releaseStart = resolve));
      }
      if (startError) throw startError;
      capturing = true;
      log.push("start:end");
    },
    async stop() {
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
    finishStart: () => releaseStart?.(),
    emitChunk: (pcm: Uint8Array) =>
      listeners.data.forEach((l) => l({ data: Buffer.from(pcm).toString("base64") })),
    emitVolume: (level: number) => listeners.volume.forEach((l) => l({ data: level })),
    emitFailure: (code: string) => listeners.error.forEach((l) => l({ code, message: code })),
  };
}

function dictationEngine(
  capture: ReturnType<typeof fakeAudioCapture>,
  callbacks: Partial<AudioEngineCallbacks> = {},
) {
  return createNativeAudioEngine(
    {
      native: createAudioCaptureTwoWayAudio(capture.module),
      playEncodedAudio: async () => {
        throw new Error("Voice playback is not available in the GPUI build yet.");
      },
    },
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

  const starting = engine.startCapture();
  await vi.waitFor(() => expect(capture.log).toContain("start:begin"));
  const destroying = engine.destroy();
  capture.finishStart();
  await starting.catch(() => undefined);
  await destroying;

  expect(capture.isCapturing()).toBe(false);
  expect(capture.log.at(-1)).toBe("stop");
});

test("voice mode stays unavailable without touching the capture module", async () => {
  const engine = createAudioEngine({ onCaptureData() {}, onVolumeLevel() {} });

  await expect(engine.initialize()).rejects.toThrow("Voice mode is not available");
  await expect(engine.startCapture()).rejects.toThrow("Voice mode is not available");
  expect(engine.isPlaying()).toBe(false);
});
