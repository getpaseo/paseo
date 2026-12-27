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
    onCaptureLive: config.onCaptureLive,
  });

  let engine: AudioEngine | null = null;
  let destroyed = false;
  let pendingEngineOp: Promise<void> = Promise.resolve();
  let pendingLiveRelease: Promise<void> | null = null;
  let intakeSuppressCount = 0;

  function trackEngineOp(operation: Promise<void>): void {
    const settled = operation.catch(() => undefined);
    pendingEngineOp = pendingEngineOp.then(() => settled);
  }

  function startLiveRelease(
    releaseLive: () => Promise<void>,
    hasLiveCleanup: boolean,
  ): Promise<void> | null {
    if (!hasLiveCleanup) {
      return pendingLiveRelease;
    }
    intakeSuppressCount += 1;
    // Invoke releaseLive() synchronously before any await so unmute begins immediately.
    const releasePromise = releaseLive();
    let op!: Promise<void>;
    op = releasePromise.finally(() => {
      intakeSuppressCount = Math.max(0, intakeSuppressCount - 1);
      if (pendingLiveRelease === op) {
        pendingLiveRelease = null;
      }
    });
    pendingLiveRelease = op;
    return op;
  }

  function getOrCreateEngine(): AudioEngine {
    engine ??= createEngine(
      {
        onCaptureData: (pcm) => {
          if (pcm.byteLength === 0 || intakeSuppressCount > 0) return;
          if (lifecycle.isActive()) {
            lifecycle.reportCaptureLive();
          }
          if (lifecycle.canDrain()) {
            config.onPcmSegment(pcm);
          }
        },
        onVolumeLevel: (level) => lifecycle.reportVolume(level),
        onInterruption: () => {
          const interruption = lifecycle.beginInterruption();
          if (!interruption) return;
          const releaseOp = startLiveRelease(
            () => interruption.releaseLive(),
            interruption.hasLiveCleanup,
          );
          if (releaseOp) trackEngineOp(releaseOp);
          config.onInterruption?.();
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

      const wasActive = lifecycle.isActive();
      const attempt = lifecycle.beginStart();
      if (wasActive && engine) {
        const activeEngine = engine;
        const releaseOp = startLiveRelease(
          () => attempt.releasePriorLive(),
          attempt.hasPriorLiveCleanup,
        );
        trackEngineOp(
          (async () => {
            if (releaseOp) await releaseOp;
            await activeEngine.stopCapture({ discard: true });
          })(),
        );
      } else if (attempt.hasPriorLiveCleanup) {
        const releaseOp = startLiveRelease(() => attempt.releasePriorLive(), true);
        if (releaseOp) trackEngineOp(releaseOp);
      }

      try {
        // Serialize behind any in-flight stopCapture(), unmute cleanup, or cancelled-start
        // cleanup on the process-wide native engine before starting a new recording.
        await pendingEngineOp;
        lifecycle.assertStartCurrent(attempt);

        const activeEngine = getOrCreateEngine();
        const startCaptureOp = (async () => {
          await activeEngine.startCapture();
          if (!lifecycle.isStartCurrent(attempt)) {
            if (engine === activeEngine) {
              await activeEngine.stopCapture({ discard: true }).catch(() => undefined);
            }
            throw new AttemptCancelledError();
          }
        })();

        trackEngineOp(startCaptureOp);
        await startCaptureOp;
        lifecycle.commitStart(attempt);
      } catch (error) {
        if (!lifecycle.isStartCurrent(attempt)) throw new AttemptCancelledError();
        lifecycle.failStart(attempt);
        throw error;
      }
    },

    async stop(options?: DictationAudioSourceStopOptions): Promise<void> {
      const stopHandle = lifecycle.beginStop(options);
      const shouldStopEngine = (stopHandle.wasActive || stopHandle.shouldCancelDrain) && engine;
      const activeEngine = engine;
      // Step 1 & 2: Suppress live PCM intake and release output mute before closing capture.
      const releaseOp = startLiveRelease(() => stopHandle.releaseLive(), stopHandle.hasLiveCleanup);
      const stopOp = (async () => {
        if (releaseOp) await releaseOp;
        // Step 3: Close native microphone capture after unmute settlement.
        if (shouldStopEngine && activeEngine) {
          await activeEngine.stopCapture({ discard: stopHandle.discard });
        }
      })();
      if (releaseOp || shouldStopEngine) {
        trackEngineOp(stopOp);
      }
      try {
        await stopOp;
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
      const releaseOp = startLiveRelease(() => stopHandle.releaseLive(), stopHandle.hasLiveCleanup);
      const destroyOp = (async () => {
        if (releaseOp) await releaseOp;
        if (activeEngine) {
          await activeEngine.destroy();
        }
      })();
      trackEngineOp(destroyOp);
      try {
        await destroyOp;
      } finally {
        stopHandle.finish();
      }
    },

    getVolume: () => lifecycle.getVolume(),
    isPaused: () => lifecycle.isPaused(),
  };
}
