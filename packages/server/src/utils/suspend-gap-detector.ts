const DEFAULT_TICK_INTERVAL_MS = 2_000;
const DEFAULT_SUSPEND_THRESHOLD_MS = 10_000;
const DEFAULT_MAX_RECORDED_GAPS = 128;

export interface SuspendGap {
  startMs: number;
  endMs: number;
  gapMs: number;
}

export interface SuspendGapOverlap {
  spannedSuspend: boolean;
  suspendGapMs: number;
}

export interface SuspendGapDetectorOptions {
  intervalMs?: number;
  suspendThresholdMs?: number;
  maxRecordedGaps?: number;
  now?: () => number;
  onGap?: (gap: SuspendGap) => void;
}

/**
 * Detects OS sleep / process suspend intervals where monotonic timers stop ticking while
 * `performance.now()` (Windows QPC / `CLOCK_MONOTONIC`) continues advancing across the freeze.
 */
export class SuspendGapDetector {
  private readonly intervalMs: number;
  private readonly suspendThresholdMs: number;
  private readonly maxRecordedGaps: number;
  private readonly now: () => number;
  private readonly onGap?: (gap: SuspendGap) => void;
  private readonly gaps: SuspendGap[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private retainCount = 0;
  private lastTickMs: number | null = null;

  constructor(options: SuspendGapDetectorOptions = {}) {
    this.intervalMs = Math.max(100, options.intervalMs ?? DEFAULT_TICK_INTERVAL_MS);
    this.suspendThresholdMs = Math.max(
      1_000,
      options.suspendThresholdMs ?? DEFAULT_SUSPEND_THRESHOLD_MS,
    );
    this.maxRecordedGaps = Math.max(1, options.maxRecordedGaps ?? DEFAULT_MAX_RECORDED_GAPS);
    this.now = options.now ?? (() => performance.now());
    this.onGap = options.onGap;
  }

  start(): void {
    this.retainCount += 1;
    if (this.timer) {
      return;
    }
    this.lastTickMs = this.now();
    this.timer = setInterval(() => {
      this.sample();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.retainCount = Math.max(0, this.retainCount - 1);
    if (this.retainCount > 0 || !this.timer) {
      return;
    }
    clearInterval(this.timer);
    this.timer = null;
  }

  sample(nowMs = this.now()): SuspendGap | null {
    if (this.lastTickMs === null) {
      this.lastTickMs = nowMs;
      return null;
    }
    const elapsedMs = nowMs - this.lastTickMs;
    const gapMs = elapsedMs - this.intervalMs;
    this.lastTickMs = nowMs;
    if (gapMs < this.suspendThresholdMs) {
      return null;
    }
    const gap: SuspendGap = {
      startMs: nowMs - gapMs,
      endMs: nowMs,
      gapMs,
    };
    this.gaps.push(gap);
    while (this.gaps.length > this.maxRecordedGaps) {
      this.gaps.shift();
    }
    this.onGap?.(gap);
    return gap;
  }

  measureOverlap(startMs: number, endMs: number): SuspendGapOverlap {
    if (endMs <= startMs) {
      return { spannedSuspend: false, suspendGapMs: 0 };
    }
    // Catch a suspend gap even when the wake callback finishes before the interval tick runs.
    if (
      this.timer &&
      this.lastTickMs !== null &&
      endMs - this.lastTickMs >= this.intervalMs + this.suspendThresholdMs
    ) {
      this.sample(endMs);
    }
    let overlapMs = 0;
    for (const gap of this.gaps) {
      const overlapStart = Math.max(startMs, gap.startMs);
      const overlapEnd = Math.min(endMs, gap.endMs);
      if (overlapEnd > overlapStart) {
        overlapMs += overlapEnd - overlapStart;
      }
    }
    const suspendGapMs = Math.round(overlapMs);
    return {
      spannedSuspend: suspendGapMs > 0,
      suspendGapMs,
    };
  }
}

export const sharedSuspendGapDetector = new SuspendGapDetector();
