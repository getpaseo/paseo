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

const PLAYBACK_UNAVAILABLE = "Voice playback is not available in the GPUI build yet.";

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

/**
 * Presents `@react-native-gpui/audio-capture` as the two-way audio module the native audio engine
 * drives, so dictation reuses the engine unchanged. Capture only: playback is not wired.
 */
export function createAudioCaptureTwoWayAudio(capture: AudioCaptureModule): TwoWayAudio {
  // The device opens and closes asynchronously; running those calls in order keeps a stop issued
  // while the device is still opening from being lost.
  let deviceOperations: Promise<unknown> = Promise.resolve();
  function runOnDevice<T>(operation: () => Promise<T>): Promise<T> {
    const result = deviceOperations.then(operation);
    deviceOperations = result.catch(() => undefined);
    return result;
  }
  function closeDevice(): void {
    void runOnDevice(() => capture.stop()).catch(() => undefined);
  }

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
        return capture.onCaptureError(() =>
          (listener as (event: { data: string }) => void)({ data: "blocked" }),
        );
      default:
        throw new Error(`Unsupported audio capture event: ${event}`);
    }
  }

  return {
    async initialize() {
      return true;
    },
    tearDown: closeDevice,
    async startDictation() {
      try {
        await runOnDevice(() => capture.start());
      } catch (error) {
        throw startFailureFor(error);
      }
      return true;
    },
    toggleRecording(value) {
      if (value) {
        throw new Error("Conversation capture is not available in the GPUI build yet.");
      }
      closeDevice();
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
