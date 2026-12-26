import type { OutputMute } from "@/audio/output-mute";

export interface DictationMuteController {
  start<T>(startMicrophone: () => Promise<T>): Promise<T>;
  stop<T>(stopMicrophone: () => Promise<T>): Promise<T>;
  handleInterruption(onInterruption: () => void): void;
  release(): void;
}

export function createDictationMuteController({
  outputMute,
  isEnabled,
}: {
  outputMute: OutputMute;
  isEnabled: () => boolean;
}): DictationMuteController {
  let hasActiveClaim = false;

  function release(): void {
    if (!hasActiveClaim) {
      return;
    }
    hasActiveClaim = false;
    void outputMute.restore().catch(() => undefined);
  }

  return {
    async start<T>(startMicrophone: () => Promise<T>): Promise<T> {
      if (outputMute.isSupported && isEnabled() && !hasActiveClaim) {
        hasActiveClaim = true;
        // Fire without awaiting so OS audio calls never delay microphone capture.
        void outputMute.mute().catch(() => undefined);
      }

      try {
        return await startMicrophone();
      } catch (error) {
        release();
        throw error;
      }
    },
    async stop<T>(stopMicrophone: () => Promise<T>): Promise<T> {
      try {
        return await stopMicrophone();
      } finally {
        release();
      }
    },
    handleInterruption(onInterruption: () => void): void {
      release();
      onInterruption();
    },
    release,
  };
}
