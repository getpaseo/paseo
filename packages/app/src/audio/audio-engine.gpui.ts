import type { AudioEngine, AudioEngineCallbacks, AudioEngineOptions } from "./audio-engine-types";

import { createGpuiAudioEngine } from "./gpui-audio-engine";

export function createAudioEngine(
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
): AudioEngine {
  return createGpuiAudioEngine(
    () => require("@react-native-gpui/audio-capture").default,
    callbacks,
    options,
  );
}
