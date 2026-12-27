import type { DictationAudioSourceConfig, DictationAudioSourceController } from "@/dictation";
import type { CaptureLiveCleanup } from "@/dictation/audio-source.types";

export interface FakeDictationAudioSource {
  factory: (config: DictationAudioSourceConfig) => DictationAudioSourceController;
  emitPcm: (pcm: Uint8Array) => void;
  triggerInterruption: () => void;
  /** The OS took the microphone away for a while, or gave it back. */
  setPaused: (paused: boolean) => void;
  setNextStart: (fn: () => Promise<void>) => void;
  setNextStop: (fn: () => Promise<void>) => void;
  stopCalls: Array<{ discard?: boolean } | undefined>;
}

/** A microphone the test drives by hand, passed to `createDictationStore` as `createAudioSource`. */
export function createFakeDictationAudioSource(): FakeDictationAudioSource {
  let activeConfig: DictationAudioSourceConfig | null = null;
  let nextStart: (() => Promise<void>) | null = null;
  let nextStop: (() => Promise<void>) | null = null;
  let isPaused = false;
  let isCapturing = false;
  let reportedLive = false;
  let liveCleanup: CaptureLiveCleanup | null = null;
  const stopCalls: Array<{ discard?: boolean } | undefined> = [];

  const setPaused = (paused: boolean) => {
    if (isPaused === paused) {
      return;
    }
    isPaused = paused;
    activeConfig?.onPausedChange?.(paused);
  };

  const releaseLive = async (): Promise<void> => {
    const cleanup = liveCleanup;
    liveCleanup = null;
    if (cleanup) {
      await cleanup();
    }
  };

  return {
    stopCalls,
    setPaused,
    factory(config) {
      activeConfig = config;
      return {
        async start() {
          const handler = nextStart;
          nextStart = null;
          await handler?.();
          isCapturing = true;
          reportedLive = false;
        },
        async stop(options) {
          stopCalls.push(options);
          isCapturing = false;
          reportedLive = false;
          await releaseLive();
          const handler = nextStop;
          nextStop = null;
          await handler?.();
          setPaused(false);
        },
        async destroy() {
          isCapturing = false;
          reportedLive = false;
          await releaseLive();
        },
        getVolume: () => 0,
        isPaused: () => isPaused,
      };
    },
    emitPcm(pcm) {
      if (isCapturing && !reportedLive && pcm.byteLength > 0) {
        reportedLive = true;
        const cleanup = activeConfig?.onCaptureLive?.();
        liveCleanup = typeof cleanup === "function" ? cleanup : null;
      }
      activeConfig?.onPcmSegment(pcm);
    },
    triggerInterruption() {
      isCapturing = false;
      reportedLive = false;
      void releaseLive();
      activeConfig?.onInterruption?.();
    },
    setNextStart(fn) {
      nextStart = fn;
    },
    setNextStop(fn) {
      nextStop = fn;
    },
  };
}
