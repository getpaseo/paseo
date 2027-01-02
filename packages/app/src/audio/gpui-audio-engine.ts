import type { AudioEngine, AudioEngineCallbacks, AudioEngineOptions } from "./audio-engine-types";

import {
  createAudioCaptureTwoWayAudio,
  PLAYBACK_UNAVAILABLE,
  type AudioCaptureModule,
} from "./audio-capture-module";
import type { MicrophoneOwners } from "./microphone-owners";
import { createNativeAudioEngine } from "./native-audio-engine";

const VOICE_UNAVAILABLE = "Voice mode is not available in the GPUI build yet.";

// Voice mode needs playback, which the GPUI build does not have. It keeps failing at
// initialization rather than capturing a question it cannot answer aloud.
function createVoiceUnavailableEngine(): AudioEngine {
  const unavailable = async (): Promise<never> => {
    throw new Error(VOICE_UNAVAILABLE);
  };
  return {
    initialize: unavailable,
    startCapture: unavailable,
    play: unavailable,
    async destroy() {},
    async stopCapture() {},
    stop() {},
    clearQueue() {},
    isPlaying: () => false,
    isMuted: () => false,
    toggleMute() {
      throw new Error(VOICE_UNAVAILABLE);
    },
  };
}

/**
 * The GPUI audio engine. `loadCapture` runs only when dictation starts, so the native module is
 * not required during app startup or by voice mode. Capture runs through the native audio engine,
 * so app dictation and plugin recordings share its microphone-owner claim on both builds.
 */
export function createGpuiAudioEngine(
  loadCapture: () => AudioCaptureModule,
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
  /** Defaults to the app-wide owners; tests pass their own. */
  microphoneOwners?: MicrophoneOwners,
): AudioEngine {
  if (options?.captureMode !== "dictation") {
    return createVoiceUnavailableEngine();
  }
  return createNativeAudioEngine(
    {
      native: createAudioCaptureTwoWayAudio(loadCapture()),
      playEncodedAudio: async () => {
        throw new Error(PLAYBACK_UNAVAILABLE);
      },
      microphoneOwners,
    },
    callbacks,
    options,
  );
}
