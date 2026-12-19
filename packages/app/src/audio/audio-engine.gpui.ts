import type { AudioEngine, AudioEngineCallbacks, AudioEngineOptions } from "./audio-engine-types";

import { createAudioCaptureTwoWayAudio, type AudioCaptureModule } from "./audio-capture-module";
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

export function createAudioEngine(
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
): AudioEngine {
  if (options?.captureMode !== "dictation") {
    return createVoiceUnavailableEngine();
  }
  // Loaded on first use so the native module is not required during app startup.
  const capture: AudioCaptureModule = require("@react-native-gpui/audio-capture").default;
  return createNativeAudioEngine(
    {
      native: createAudioCaptureTwoWayAudio(capture),
      playEncodedAudio: async () => {
        throw new Error("Voice playback is not available in the GPUI build yet.");
      },
    },
    callbacks,
    options,
  );
}
