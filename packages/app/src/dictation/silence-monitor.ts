import { Buffer } from "buffer";

// Mirrors the daemon's default `PASEO_DICTATION_SILENCE_PEAK_THRESHOLD`
// (packages/server/src/server/dictation/dictation-stream-manager.ts). Audio whose
// peak stays below it is cleared by the daemon and never reaches speech-to-text.
// The `volume` level from the audio sources can't be used for this: native reports
// a dB curve and web a linear RMS, so the same input reads differently per platform.
export const DICTATION_SILENCE_PEAK_THRESHOLD = 300;

// Long enough to ride out the pauses between words without flickering.
export const SILENCE_HOLD_MS = 1500;

export function pcm16PeakFromBase64(base64Pcm: string): number {
  const bytes = Buffer.from(base64Pcm, "base64");
  let peak = 0;
  for (let offset = 0; offset + 1 < bytes.length; offset += 2) {
    const sample = Math.abs(bytes.readInt16LE(offset));
    if (sample > peak) {
      peak = sample;
    }
  }
  return peak;
}

export interface SilenceClock {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemSilenceClock: SilenceClock = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Tracks whether the microphone has delivered audible audio recently. It reports
 * silence from `reset()` until an audible chunk arrives, and again once
 * `holdMs` passes without one. `onChange` fires only on transitions.
 */
export class SilenceMonitor {
  private readonly clock: SilenceClock;
  private readonly holdMs: number;
  private readonly onChange: (hearingSilence: boolean) => void;
  private hearingSilence = true;
  private pendingSilence: unknown = null;

  constructor(input: {
    clock: SilenceClock;
    onChange: (hearingSilence: boolean) => void;
    holdMs?: number;
  }) {
    this.clock = input.clock;
    this.onChange = input.onChange;
    this.holdMs = input.holdMs ?? SILENCE_HOLD_MS;
  }

  isHearingSilence(): boolean {
    return this.hearingSilence;
  }

  observePcmSegment(base64Pcm: string): void {
    if (pcm16PeakFromBase64(base64Pcm) < DICTATION_SILENCE_PEAK_THRESHOLD) {
      return;
    }
    this.cancelPendingSilence();
    this.setHearingSilence(false);
    this.pendingSilence = this.clock.setTimeout(() => {
      this.pendingSilence = null;
      this.setHearingSilence(true);
    }, this.holdMs);
  }

  reset(): void {
    this.cancelPendingSilence();
    this.setHearingSilence(true);
  }

  dispose(): void {
    this.cancelPendingSilence();
  }

  private cancelPendingSilence(): void {
    if (this.pendingSilence !== null) {
      this.clock.clearTimeout(this.pendingSilence);
      this.pendingSilence = null;
    }
  }

  private setHearingSilence(next: boolean): void {
    if (this.hearingSilence === next) {
      return;
    }
    this.hearingSilence = next;
    this.onChange(next);
  }
}
