import type { OutputMute } from "@/audio/output-mute";

let nextClaimSeq = 0;

function createClaimId(): string {
  nextClaimSeq += 1;
  return `dictation-${nextClaimSeq}-${Math.random().toString(36).slice(2, 10)}`;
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
  let activeClaimId: string | null = null;

  function release(): void {
    if (activeClaimId === null) {
      return;
    }
    const claimId = activeClaimId;
    activeClaimId = null;
    void outputMute.restore(claimId).catch(() => undefined);
  }

  return {
    async start<T>(startMicrophone: () => Promise<T>): Promise<T> {
      if (outputMute.isSupported && isEnabled() && activeClaimId === null) {
        const claimId = createClaimId();
        activeClaimId = claimId;
        // Fire without awaiting so OS audio calls never delay microphone capture.
        void outputMute.mute(claimId).catch(() => undefined);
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
