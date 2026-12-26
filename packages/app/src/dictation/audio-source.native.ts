import { createAudioEngine, type AudioEngine } from "@/audio";

import { createAudioSourceLifecycle } from "./audio-source-lifecycle";
import type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
  DictationAudioSourceStopOptions,
} from "./audio-source.types";

interface ActiveCapture {
  generation: number;
  engine: AudioEngine;
}

export function createNativeDictationAudioSource(
  config: DictationAudioSourceConfig,
  createEngine: typeof createAudioEngine,
): DictationAudioSourceController {
  const lifecycle = createAudioSourceLifecycle(config);
  let activeCapture: ActiveCapture | null = null;

  const stop = async (options?: DictationAudioSourceStopOptions): Promise<void> => {
    const discard = options?.discard ?? false;
    if (discard) {
      // Invalidate any pending drain/callbacks from an earlier non-discard stop()
      // even when activeCapture has already been emptied.
      lifecycle.invalidate();
    }
    const capture = activeCapture;
    activeCapture = null;
    lifecycle.setVolume(0);
    lifecycle.setPaused(false);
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
    const generation = lifecycle.begin();
    const previous = activeCapture;
    activeCapture = null;
    if (previous) {
      lifecycle.setVolume(0);
      lifecycle.setPaused(false);
      void previous.engine.destroy().catch(() => undefined);
    }

    const engine = createEngine(
      {
        onCaptureData(pcm) {
          if (!lifecycle.isCurrent(generation)) {
            return;
          }
          config.onPcmSegment(pcm);
        },
        onVolumeLevel(level) {
          if (!lifecycle.isCurrent(generation)) {
            return;
          }
          lifecycle.setVolume(level);
        },
        onCaptureAvailabilityChange(available) {
          if (!lifecycle.isCurrent(generation)) {
            return;
          }
          lifecycle.setPaused(!available);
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
      if (!lifecycle.isCurrent(generation)) {
        await engine.destroy().catch(() => undefined);
      }
    } catch (error) {
      if (activeCapture === capture) {
        activeCapture = null;
        lifecycle.setVolume(0);
        lifecycle.setPaused(false);
      }
      await engine.destroy().catch(() => undefined);
      throw error;
    }
  };

  return {
    start,
    stop,
    destroy: () => stop({ discard: true }),
    getVolume: lifecycle.getVolume,
    isPaused: lifecycle.isPaused,
  };
}

export function createDictationAudioSource(
  config: DictationAudioSourceConfig,
): DictationAudioSourceController {
  return createNativeDictationAudioSource(config, createAudioEngine);
}
