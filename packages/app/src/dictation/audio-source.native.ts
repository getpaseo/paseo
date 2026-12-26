import { createAudioEngine, type AudioEngine } from "@/audio";

import type {
  DictationAudioSourceCallbacks,
  DictationAudioSourceController,
} from "./audio-source.types";

export interface NativeDictationAudioSourceDeps {
  createEngine?: typeof createAudioEngine;
}

export function createDictationAudioSource(
  callbacks: DictationAudioSourceCallbacks,
  deps: NativeDictationAudioSourceDeps = {},
): DictationAudioSourceController {
  const createEngine = deps.createEngine ?? createAudioEngine;
  let engine: AudioEngine | null = null;
  let disposed = false;

  const getOrCreateEngine = (): AudioEngine => {
    if (disposed) {
      throw new Error("Dictation audio source has been disposed");
    }
    if (!engine) {
      engine = createEngine(
        {
          onCaptureData: (pcm) => {
            if (disposed) {
              return;
            }
            callbacks.onPcmSegment(pcm);
          },
          onVolumeLevel: (level) => {
            if (disposed) {
              return;
            }
            callbacks.onVolumeChange?.(level);
          },
          onInterruption: () => {
            if (disposed) {
              return;
            }
            callbacks.onInterruption?.();
          },
          onCaptureAvailabilityChange: (available) => {
            if (disposed) {
              return;
            }
            callbacks.onPausedChange?.(!available);
          },
        },
        { captureMode: "dictation" },
      );
    }
    return engine;
  };

  return {
    async start() {
      await getOrCreateEngine().startCapture();
    },

    async stop() {
      await engine?.stopCapture();
      if (!disposed) {
        callbacks.onVolumeChange?.(0);
      }
    },

    async dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      const current = engine;
      engine = null;
      await current?.destroy();
    },
  };
}
