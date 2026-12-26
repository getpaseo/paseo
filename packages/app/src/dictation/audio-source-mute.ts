import type { OutputMute } from "@/audio/output-mute";

export interface DictationMuteGuard {
  start<T>(startMicrophone: () => Promise<T>): Promise<T>;
  restore(): void;
}

export function createDictationMuteGuard({
  outputMute,
  isEnabled,
}: {
  outputMute: OutputMute;
  isEnabled: () => boolean;
}): DictationMuteGuard {
  let hasActiveClaim = false;

  function restore(): void {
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
        restore();
        throw error;
      }
    },
    restore,
  };
}
