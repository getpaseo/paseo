import { type AudioEngine, createAudioEngine } from "@/audio";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import { CaptureLifecycle } from "./audio-source-lifecycle";
import type {
  DictationAudioSourceConfig,
  DictationAudioSourceController,
  DictationAudioSourceStopOptions,
} from "./audio-source.types";

export interface NativeDictationAudioSourceDeps {
  createEngine?: typeof createAudioEngine;
}

export function createDictationAudioSource(
  config: DictationAudioSourceConfig,
  deps?: NativeDictationAudioSourceDeps,
): DictationAudioSourceController {
  const createEngine = deps?.createEngine ?? createAudioEngine;
  const lifecycle = new CaptureLifecycle({
    onVolumeChange: config.onVolumeChange,
    onPausedChange: config.onPausedChange,
  });

  let engine: AudioEngine | null = null;
  let destroyed = false;
  let pendingEngineOp: Promise<void> = Promise.resolve();

  function trackEngineOp(operation: Promise<void>): void {
    const settled = operation.catch(() => undefined);
    pendingEngineOp = pendingEngineOp.then(() => settled);
  }

  function getOrCreateEngine(): AudioEngine {
    if (engine) return engine;
    engine = createEngine(
      {
        onCaptureData: (pcm) => {
          if (lifecycle.canDrain() && pcm.byteLength > 0) {
            config.onPcmSegment(pcm);
          }
        },
        onVolumeLevel: (level) => lifecycle.reportVolume(level),
        onInterruption: () => {
          if (lifecycle.beginInterruption()) {
            config.onInterruption?.();
          }
        },
        onCaptureAvailabilityChange: (available) => lifecycle.reportPaused(!available),
      },
      { captureMode: "dictation" },
    );
    return engine;
  }

  return {
    async start(): Promise<void> {
      if (destroyed) throw new Error("Dictation audio source has been destroyed.");

      const wasActive = lifecycle.getPhase() === "active";
      const attempt = lifecycle.beginStart();
      // If re-starting while active, initiate stopCapture() immediately so a subsequent
      // cancel cannot leave the previous native capture running.
      if (wasActive && engine) {
        trackEngineOp(engine.stopCapture());
      }

      try {
        // Serialize behind any in-flight stopCapture() or cancelled-start cleanup on the
        // process-wide native engine before starting a new recording.
        await pendingEngineOp;
        lifecycle.assertStartCurrent(attempt);

        const activeEngine = getOrCreateEngine();
        const startCaptureOp = (async () => {
          await activeEngine.startCapture();
          if (!lifecycle.isStartCurrent(attempt)) {
            if (engine === activeEngine) {
              await activeEngine.stopCapture().catch(() => undefined);
            }
            throw new AttemptCancelledError();
          }
        })();

        trackEngineOp(startCaptureOp);
        await startCaptureOp;
        lifecycle.commitStart(attempt);
      } catch (error) {
        if (!lifecycle.isStartCurrent(attempt)) {
          throw new AttemptCancelledError();
        }
        lifecycle.failStart(attempt);
        throw error;
      }
    },

    async stop(options?: DictationAudioSourceStopOptions): Promise<void> {
      const stopHandle = lifecycle.beginStop(options);
      try {
        if (stopHandle.wasActive && engine) {
          const stopPromise = engine.stopCapture();
          trackEngineOp(stopPromise);
          await stopPromise;
        }
      } finally {
        stopHandle.finish();
      }
    },

    async destroy(): Promise<void> {
      if (destroyed) return;
      destroyed = true;
      const stopHandle = lifecycle.beginStop({ discard: true });
      const activeEngine = engine;
      engine = null;
      try {
        if (activeEngine) {
          const destroyOp = activeEngine.destroy();
          trackEngineOp(destroyOp);
          await destroyOp;
        }
      } finally {
        stopHandle.finish();
      }
    },

    getVolume: () => lifecycle.getVolume(),
    isPaused: () => lifecycle.isPaused(),
  };
}
