import type { OutputMute } from "@/audio/output-mute";

interface MuteClaim {
  release(): void;
}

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
  let currentClaim: MuteClaim | null = null;

  function acquireClaim(): MuteClaim | null {
    if (!outputMute.isSupported || !isEnabled()) {
      return null;
    }

    let released = false;
    const claim: MuteClaim = {
      release() {
        if (released) {
          return;
        }
        released = true;
        if (currentClaim === claim) {
          currentClaim = null;
        }
        void outputMute.restore().catch(() => undefined);
      },
    };
    currentClaim = claim;
    // Fire without awaiting so OS audio calls never delay microphone capture.
    void outputMute.mute().catch(() => undefined);
    return claim;
  }

  function release(): void {
    currentClaim?.release();
  }

  return {
    async start<T>(startMicrophone: () => Promise<T>): Promise<T> {
      const claim = currentClaim ?? acquireClaim();
      try {
        return await startMicrophone();
      } catch (error) {
        claim?.release();
        throw error;
      }
    },
    async stop<T>(stopMicrophone: () => Promise<T>): Promise<T> {
      const claim = currentClaim;
      try {
        return await stopMicrophone();
      } finally {
        claim?.release();
      }
    },
    handleInterruption(onInterruption: () => void): void {
      release();
      onInterruption();
    },
    release,
  };
}
