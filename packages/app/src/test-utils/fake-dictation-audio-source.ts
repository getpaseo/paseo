import type { DictationAudioSourceConfig, DictationAudioSourceController } from "@/dictation";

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
  let endLive: (() => void) | null = null;
  const stopCalls: Array<{ discard?: boolean } | undefined> = [];

  const setPaused = (paused: boolean) => {
    if (isPaused === paused) {
      return;
    }
    isPaused = paused;
    activeConfig?.onPausedChange?.(paused);
  };

  const closeCapture = () => {
    endLive?.();
    endLive = null;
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
        },
        async stop(options) {
          stopCalls.push(options);
          closeCapture();
          const handler = nextStop;
          nextStop = null;
          await handler?.();
          setPaused(false);
        },
        async destroy() {
          closeCapture();
        },
        getVolume: () => 0,
        isPaused: () => isPaused,
      };
    },
    emitPcm(pcm) {
      if (!endLive) {
        const cleanup = activeConfig?.onCaptureLive?.();
        endLive = () => cleanup?.();
      }
      activeConfig?.onPcmSegment(pcm);
    },
    triggerInterruption() {
      closeCapture();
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
