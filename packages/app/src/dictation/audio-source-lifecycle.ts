import { AttemptCancelledError, AttemptGuard } from "@/utils/attempt-guard";
import type { CaptureLiveCleanup } from "./audio-source.types";

export type CaptureLifecyclePhase = "idle" | "starting" | "active" | "stopping";

export interface CaptureLifecycleCallbacks {
  onVolumeChange?: (volume: number) => void;
  onPausedChange?: (isPaused: boolean) => void;
  onCaptureLive?: () => CaptureLiveCleanup;
}

export interface CaptureAttempt {
  readonly activeGeneration: number;
  readonly drainGeneration: number;
}

export interface CaptureStopHandle {
  readonly discard: boolean;
  readonly cancelledPendingStart: boolean;
  readonly wasActive: boolean;
  readonly shouldCancelDrain: boolean;
  canDrain(): boolean;
  finish(): void;
}

/**
 * Shared dictation capture lifecycle across Web/Electron and Native/GPUI.
 *
 * Separates `activeGeneration` (controls UI telemetry, interruptions, and active teardown)
 * from `drainGeneration` (controls in-flight PCM drain and fallback decode during non-discard
 * `stop()`), so late telemetry events during `stop()` never stick `volume > 0` or `isPaused`.
 */
export class CaptureLifecycle {
  private phase: CaptureLifecyclePhase = "idle";
  private readonly activeGuard = new AttemptGuard();
  private readonly drainGuard = new AttemptGuard();
  private currentDrainGeneration = 0;
  private pendingStops = 0;
  private volume = 0;
  private paused = false;
  private live: { cleanup: CaptureLiveCleanup } | null = null;

  constructor(private readonly callbacks: CaptureLifecycleCallbacks = {}) {}

  getPhase = (): CaptureLifecyclePhase => this.phase;
  getVolume = (): number => this.volume;
  isPaused = (): boolean => this.paused;

  beginStart(): CaptureAttempt {
    this.endLive();
    const activeGeneration = this.activeGuard.next();
    const drainGeneration = this.drainGuard.next();
    this.currentDrainGeneration = drainGeneration;
    this.phase = "starting";
    this.resetTelemetry();
    return { activeGeneration, drainGeneration };
  }

  isStartCurrent(attempt: CaptureAttempt): boolean {
    return this.phase === "starting" && this.activeGuard.isCurrent(attempt.activeGeneration);
  }

  assertStartCurrent(attempt: CaptureAttempt): void {
    if (!this.isStartCurrent(attempt)) throw new AttemptCancelledError();
  }

  commitStart(attempt: CaptureAttempt): void {
    this.assertStartCurrent(attempt);
    this.phase = "active";
  }

  failStart(attempt: CaptureAttempt): void {
    if (!this.isStartCurrent(attempt)) return;
    this.invalidateAll();
  }

  isActive(attempt?: CaptureAttempt): boolean {
    if (this.phase !== "active") return false;
    return attempt ? this.activeGuard.isCurrent(attempt.activeGeneration) : true;
  }

  canDrain(): boolean {
    const active = this.phase === "active" || this.phase === "stopping";
    return (
      active &&
      this.currentDrainGeneration > 0 &&
      this.drainGuard.isCurrent(this.currentDrainGeneration)
    );
  }

  reportVolume(level: number, attempt?: CaptureAttempt): void {
    if (this.isActive(attempt)) this.setVolume(level);
  }

  reportPaused(paused: boolean, attempt?: CaptureAttempt): void {
    if (this.isActive(attempt)) this.setPaused(paused);
  }

  /** The microphone delivered audio. Only the first report of the active capture counts. */
  reportCaptureLive(attempt?: CaptureAttempt): void {
    if (this.live || !this.isActive(attempt)) return;
    this.live = { cleanup: this.callbacks.onCaptureLive?.() };
  }

  beginInterruption(attempt?: CaptureAttempt): boolean {
    if (!this.isActive(attempt)) return false;
    this.invalidateAll();
    return true;
  }

  beginStop(options?: { discard?: boolean }): CaptureStopHandle {
    this.endLive();
    const discard = options?.discard ?? false;
    const previousPhase = this.phase;
    const cancelledPendingStart = previousPhase === "starting";
    const wasActive = previousPhase === "active";
    const shouldCancelDrain = discard && (previousPhase === "stopping" || this.pendingStops > 0);

    this.activeGuard.cancel();
    this.resetTelemetry();

    if (discard || cancelledPendingStart) {
      this.drainGuard.cancel();
      this.currentDrainGeneration = 0;
    }

    const drainGeneration = !discard && wasActive ? this.currentDrainGeneration : 0;
    this.phase =
      wasActive || previousPhase === "stopping" || this.pendingStops > 0 ? "stopping" : "idle";
    if (wasActive) this.pendingStops += 1;

    let finished = false;
    return {
      discard,
      cancelledPendingStart,
      wasActive,
      shouldCancelDrain,
      canDrain: () => !discard && drainGeneration > 0 && this.drainGuard.isCurrent(drainGeneration),
      finish: () => {
        if (finished) return;
        finished = true;
        if (wasActive) this.pendingStops = Math.max(0, this.pendingStops - 1);
        if (drainGeneration > 0 && this.drainGuard.isCurrent(drainGeneration)) {
          this.drainGuard.cancel();
          this.currentDrainGeneration = 0;
        }
        if (this.phase === "stopping" && this.pendingStops === 0) this.phase = "idle";
      },
    };
  }

  private endLive(): void {
    const ending = this.live;
    this.live = null;
    ending?.cleanup?.();
  }

  private invalidateAll(): void {
    this.endLive();
    this.activeGuard.cancel();
    this.drainGuard.cancel();
    this.currentDrainGeneration = 0;
    this.phase = this.pendingStops > 0 ? "stopping" : "idle";
    this.resetTelemetry();
  }

  private resetTelemetry(): void {
    this.setVolume(0);
    this.setPaused(false);
  }

  private setVolume(next: number): void {
    if (this.volume === next) return;
    this.volume = next;
    this.callbacks.onVolumeChange?.(next);
  }

  private setPaused(next: boolean): void {
    if (this.paused === next) return;
    this.paused = next;
    this.callbacks.onPausedChange?.(next);
  }
}
