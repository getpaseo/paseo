import type { AudioEngine, AudioPlaybackSource } from "@/audio";

export interface PluginAudioOutput extends Pick<AudioEngine, "play"> {
  attach(engine: Pick<AudioEngine, "play">): () => void;
}

/**
 * Late-bound audio output so long-lived plugin installations forward `playAudio`
 * to whichever `VoiceProvider` engine is currently mounted without retaining a
 * destroyed engine across root remounts.
 */
export function createPluginAudioOutput(): PluginAudioOutput {
  let current: Pick<AudioEngine, "play"> | null = null;
  return {
    attach(engine) {
      current = engine;
      return () => {
        if (current === engine) {
          current = null;
        }
      };
    },
    async play(audio: AudioPlaybackSource, signal?: AbortSignal): Promise<number> {
      if (!current) {
        throw new Error("Audio output is unavailable");
      }
      return current.play(audio, signal);
    },
  };
}

export const pluginAudioOutput = createPluginAudioOutput();
