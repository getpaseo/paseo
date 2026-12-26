import { createAudioEngine, type AudioEngine, type AudioEngineCallbacks } from "@/audio";
import type { AudioEngineOptions } from "@/audio/audio-engine-types";

import type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
  DictationAudioSourceStopOptions,
} from "./audio-source.types";

type AudioEngineFactory = (
  callbacks: AudioEngineCallbacks,
  options?: AudioEngineOptions,
) => AudioEngine;

interface ActiveCapture {
  generation: number;
  engine: AudioEngine;
}

export function createNativeDictationAudioSource(
  config: DictationAudioSourceConfig,
  createEngine: AudioEngineFactory,
): DictationAudioSourceController {
  let volume = 0;
  let paused = false;
  let activeGeneration = 0;
  let activeCapture: ActiveCapture | null = null;

  const setVolume = (next: number) => {
    if (volume === next) {
      return;
    }
    volume = next;
    config.onVolumeChange?.(next);
  };

  const setPaused = (next: boolean) => {
    if (paused === next) {
      return;
    }
    paused = next;
    config.onPausedChange?.(next);
  };

  const stop = async (options?: DictationAudioSourceStopOptions): Promise<void> => {
    const discard = options?.discard ?? false;
    if (discard) {
      // Invalidate any pending drain/callbacks from an earlier non-discard stop()
      // even when activeCapture has already been emptied.
      activeGeneration += 1;
    }
    const capture = activeCapture;
    activeCapture = null;
    setVolume(0);
    setPaused(false);
    if (!capture) {
      return;
    }
    try {
      await capture.engine.stopCapture();
    } finally {
      await capture.engine.destroy();
    }
  };

  const start = async (): Promise<void> => {
    const generation = (activeGeneration += 1);
    const previous = activeCapture;
    activeCapture = null;
    if (previous) {
      setVolume(0);
      setPaused(false);
      void previous.engine.destroy().catch(() => undefined);
    }

    const engine = createEngine(
      {
        onCaptureData(pcm) {
          if (generation !== activeGeneration) {
            return;
          }
          config.onPcmSegment(pcm);
        },
        onVolumeLevel(level) {
          if (generation !== activeGeneration) {
            return;
          }
          setVolume(level);
        },
        onCaptureAvailabilityChange(available) {
          if (generation !== activeGeneration) {
            return;
          }
          setPaused(!available);
        },
        onInterruption() {
          if (activeCapture?.generation !== generation) {
            return;
          }
          void stop({ discard: true }).catch(() => undefined);
          config.onInterruption?.();
        },
      },
      { captureMode: "dictation" },
    );

    const capture: ActiveCapture = { generation, engine };
    activeCapture = capture;

    try {
      await engine.startCapture();
      if (generation !== activeGeneration) {
        await engine.destroy().catch(() => undefined);
      }
    } catch (error) {
      if (activeCapture === capture) {
        activeCapture = null;
        setVolume(0);
        setPaused(false);
      }
      await engine.destroy().catch(() => undefined);
      throw error;
    }
  };

  return {
    start,
    stop,
    destroy: () => stop({ discard: true }),
    getVolume: () => volume,
    isPaused: () => paused,
  };
}

export function createDictationAudioSource(
  config: DictationAudioSourceConfig,
): DictationAudioSourceController {
  return createNativeDictationAudioSource(config, createAudioEngine);
}
