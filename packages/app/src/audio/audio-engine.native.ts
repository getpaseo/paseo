import type { AudioEngine, AudioEngineCallbacks, AudioEngineOptions } from "./audio-engine-types";

import { createAudioPlayer, setAudioModeAsync, setIsAudioActiveAsync } from "expo-audio";
import { File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import { playFile } from "./file-playback";
import { microphoneOwners } from "./microphone-owners";
import { createNativeAudioEngine } from "./native-audio-engine";
import { createPlaybackSession } from "./playback-session";

// AVPlayer needs a file extension to recognize local encoded audio on iOS.
const FILE_EXTENSIONS: Record<string, string> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
};

let nextFileId = 0;

function loadTwoWayAudio(): typeof import("@getpaseo/expo-two-way-audio") {
  return require("@getpaseo/expo-two-way-audio");
}

const playbackSession = createPlaybackSession({
  owners: microphoneOwners,
  async usePlaybackMode() {
    // The recorder configures the session only when it believes it has let go of it.
    loadTwoWayAudio().releaseAudioSession();
    await setAudioModeAsync({
      playsInSilentMode: true,
      allowsRecording: false,
      interruptionMode: "duckOthers",
      interruptionModeAndroid: "duckOthers",
    });
  },
  async deactivate() {
    // Android's player gives audio focus back by itself.
    if (Platform.OS === "ios") await setIsAudioActiveAsync(false);
  },
});

async function playEncodedAudio(
  bytes: Uint8Array,
  mimeType: string,
  signal: AbortSignal,
): Promise<number> {
  if (signal.aborted) throw new Error("Playback stopped");
  const extension = FILE_EXTENSIONS[mimeType.split(";")[0].trim()] ?? "audio";
  const file = new File(Paths.cache, `paseo-audio-${Date.now()}-${nextFileId++}.${extension}`);
  try {
    file.write(bytes);
    const player = createAudioPlayer(file.uri, {
      updateInterval: 100,
      // Fixed when the player is created, but a recording may start while it plays. Otherwise the
      // player would end the session under that recording; `playbackSession` ends it instead.
      keepAudioSessionActive: true,
    });
    return await playFile(player, signal);
  } finally {
    if (file.exists) file.delete();
  }
}

export function createAudioEngine(
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
): AudioEngine {
  return createNativeAudioEngine(
    { native: loadTwoWayAudio(), playEncodedAudio, playbackSession },
    callbacks,
    options,
  );
}
