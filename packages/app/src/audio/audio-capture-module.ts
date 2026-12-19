import { Buffer } from "buffer";

import { AudioCaptureStartError } from "./audio-engine-types";
import type { NativeAudioEngineDeps } from "./native-audio-engine";

type Permission = "granted" | "denied" | "undetermined";

interface Subscription {
  remove(): void;
}

/** The surface of `@react-native-gpui/audio-capture` the adapter drives. */
export interface AudioCaptureModule {
  getPermission(): Promise<Permission>;
  requestPermission(): Promise<Permission>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /** `data` is base64 of 16 kHz mono PCM16 little-endian. */
  onMicrophoneData(listener: (event: { data: string }) => void): Subscription;
  onInputVolumeLevelData(listener: (event: { data: number }) => void): Subscription;
  onCaptureError(listener: (event: { code: string; message: string }) => void): Subscription;
}

type TwoWayAudio = NativeAudioEngineDeps["native"];

export const PLAYBACK_UNAVAILABLE = "Voice playback is not available in the GPUI build yet.";

function startFailureFor(error: unknown): AudioCaptureStartError {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "E_AUDIO_CAPTURE_PERMISSION_DENIED") {
    return new AudioCaptureStartError(
      "permissionDenied",
      "Allow microphone access in system settings and try again.",
      { cause: error },
    );
  }
  if (code === "E_AUDIO_CAPTURE_NO_INPUT_DEVICE") {
    return new AudioCaptureStartError("noMicrophone", "No microphone was found.", {
      cause: error,
    });
  }
  return new AudioCaptureStartError("startFailed", "Microphone capture could not start.", {
    cause: error,
  });
}

// The capture module is one session per app, so every engine over it shares one adapter: the
// engine lease, the device queue and the capture count then span all of them.
const adapters = new WeakMap<AudioCaptureModule, TwoWayAudio>();

/**
 * Presents `@react-native-gpui/audio-capture` as the two-way audio module the native audio engine
 * drives, so dictation reuses the engine unchanged. Capture only: playback is not wired.
 */
export function createAudioCaptureTwoWayAudio(capture: AudioCaptureModule): TwoWayAudio {
  let adapter = adapters.get(capture);
  if (!adapter) {
    adapter = buildAudioCaptureTwoWayAudio(capture);
    adapters.set(capture, adapter);
  }
  return adapter;
}

function buildAudioCaptureTwoWayAudio(capture: AudioCaptureModule): TwoWayAudio {
  // The device opens and closes asynchronously; running those calls in order keeps a stop issued
  // while the device is still opening from being lost.
  let deviceOperations: Promise<unknown> = Promise.resolve();
  function runOnDevice<T>(operation: () => Promise<T>): Promise<T> {
    const result = deviceOperations.then(operation);
    deviceOperations = result.catch(() => undefined);
    return result;
  }

  // Engines start and stop capture independently. The device closes with the last one. The count
  // changes only inside the device queue, so it always matches the order the device saw.
  let activeCaptures = 0;

  function addListener(
    event: "onMicrophoneData",
    listener: (event: { data: Uint8Array }) => void,
  ): Subscription;
  function addListener(
    event: "onInputVolumeLevelData",
    listener: (event: { data: number }) => void,
  ): Subscription;
  function addListener(
    event: "onAudioInterruption",
    listener: (event: { data: string }) => void,
  ): Subscription;
  function addListener(event: string, listener: (event: never) => void): Subscription {
    switch (event) {
      case "onMicrophoneData":
        return capture.onMicrophoneData(({ data }) =>
          (listener as (event: { data: Uint8Array }) => void)({
            data: Buffer.from(data, "base64"),
          }),
        );
      case "onInputVolumeLevelData":
        return capture.onInputVolumeLevelData(listener as (event: { data: number }) => void);
      case "onAudioInterruption":
        // A device that fails while capturing has stopped; the engine treats that as blocked.
        return capture.onCaptureError(() => {
          void runOnDevice(async () => {
            activeCaptures = 0;
          });
          (listener as (event: { data: string }) => void)({ data: "blocked" });
        });
      default:
        throw new Error(`Unsupported audio capture event: ${event}`);
    }
  }

  return {
    async initialize() {
      return true;
    },
    tearDown() {
      return runOnDevice(async () => {
        activeCaptures = 0;
        await capture.stop();
      }).catch(() => undefined);
    },
    async startDictation() {
      try {
        await runOnDevice(async () => {
          await capture.start();
          activeCaptures += 1;
        });
      } catch (error) {
        throw startFailureFor(error);
      }
      return true;
    },
    async toggleRecording(value) {
      if (value) {
        throw new Error("Conversation capture is not available in the GPUI build yet.");
      }
      await runOnDevice(async () => {
        activeCaptures = Math.max(0, activeCaptures - 1);
        if (activeCaptures === 0) {
          await capture.stop();
        }
      }).catch(() => undefined);
      return false;
    },
    releaseAudioSession() {},
    async getMicrophonePermissionsAsync() {
      return { granted: (await capture.getPermission()) === "granted" };
    },
    async requestMicrophonePermissionsAsync() {
      return { granted: (await capture.requestPermission()) === "granted" };
    },
    addExpoTwoWayAudioEventListener: addListener,
    playPCMData() {
      throw new Error(PLAYBACK_UNAVAILABLE);
    },
    resumePlayback() {},
    stopPlayback() {},
  };
}
