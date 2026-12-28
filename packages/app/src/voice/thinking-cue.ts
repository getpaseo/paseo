import { Buffer } from "buffer";
import type { AudioPlaybackSource } from "@/audio/audio-engine-types";

export interface ThinkingCue {
  source: AudioPlaybackSource;
  durationMs: number;
}

// The clip is a ~120 KiB base64 PCM literal. It lives behind a dynamic import so web
// downloads it the first time a cue plays instead of shipping it in the entry bundle.
export async function loadThinkingCue(): Promise<ThinkingCue> {
  const { THINKING_TONE_NATIVE_PCM_BASE64, THINKING_TONE_NATIVE_PCM_DURATION_MS } =
    await import("@/utils/thinking-tone.native-pcm");
  const pcm16 = Uint8Array.from(Buffer.from(THINKING_TONE_NATIVE_PCM_BASE64, "base64"));
  return {
    durationMs: THINKING_TONE_NATIVE_PCM_DURATION_MS,
    source: {
      size: pcm16.byteLength,
      type: "audio/pcm;rate=16000;bits=16",
      async arrayBuffer() {
        return pcm16.buffer.slice(pcm16.byteOffset, pcm16.byteOffset + pcm16.byteLength);
      },
    },
  };
}
