import type { DictationAudioSourceConfig } from "./audio-source.types";

export interface AudioSourceLifecycle {
  /** Reserve a new capture generation before any async permission or device call. */
  begin(): number;
  /** Invalidate pending starts and drains synchronously. */
  invalidate(): void;
  /** True only if `generation` is the latest reserved, non-discarded capture. */
  isCurrent(generation: number): boolean;
  setVolume(next: number): void;
  setPaused(next: boolean): void;
  getVolume(): number;
  isPaused(): boolean;
}

export function createAudioSourceLifecycle(
  config: Pick<DictationAudioSourceConfig, "onVolumeChange" | "onPausedChange">,
): AudioSourceLifecycle {
  let currentGeneration = 0;
  let volume = 0;
  let paused = false;

  return {
    begin() {
      currentGeneration += 1;
      return currentGeneration;
    },
    invalidate() {
      currentGeneration += 1;
    },
    isCurrent(generation: number) {
      return generation > 0 && generation === currentGeneration;
    },
    setVolume(next: number) {
      if (volume === next) {
        return;
      }
      volume = next;
      config.onVolumeChange?.(next);
    },
    setPaused(next: boolean) {
      if (paused === next) {
        return;
      }
      paused = next;
      config.onPausedChange?.(next);
    },
    getVolume: () => volume,
    isPaused: () => paused,
  };
}
