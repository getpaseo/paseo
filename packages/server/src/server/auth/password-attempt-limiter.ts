export interface PasswordAttemptLimiterOptions {
  maxConcurrent?: number;
  maxQueued?: number;
  freeFailures?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  resetWindowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PasswordVerifyResult {
  ok: boolean;
  throttled: boolean;
}

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_QUEUED = 16;
const DEFAULT_FREE_FAILURES = 3;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 5_000;
const DEFAULT_RESET_WINDOW_MS = 60_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Bounds concurrent bcrypt work and paces failed password attempts across all
 * auth surfaces without imposing a permanent lockout window.
 */
export class PasswordAttemptLimiter {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly freeFailures: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly resetWindowMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private inFlight = 0;
  private readonly queue: Array<() => void> = [];
  private consecutiveFailures = 0;
  private lastFailureAt = 0;
  private nextSlotAt = 0;

  constructor(options: PasswordAttemptLimiterOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.maxQueued = Math.max(0, options.maxQueued ?? DEFAULT_MAX_QUEUED);
    this.freeFailures = Math.max(0, options.freeFailures ?? DEFAULT_FREE_FAILURES);
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(
      this.baseBackoffMs,
      options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    );
    this.resetWindowMs = Math.max(0, options.resetWindowMs ?? DEFAULT_RESET_WINDOW_MS);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  reset(): void {
    this.consecutiveFailures = 0;
    this.lastFailureAt = 0;
    this.nextSlotAt = 0;
  }

  async run(verify: () => Promise<boolean>): Promise<PasswordVerifyResult> {
    if (this.inFlight >= this.maxConcurrent) {
      if (this.queue.length >= this.maxQueued) {
        return { ok: false, throttled: true };
      }
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    } else {
      this.inFlight += 1;
    }

    try {
      const waitMs = this.reservePacingDelayMs();
      if (waitMs > 0) {
        await this.sleep(waitMs);
      }

      const ok = await verify();
      if (ok) {
        this.reset();
        return { ok: true, throttled: false };
      }

      this.recordFailure();
      return { ok: false, throttled: false };
    } finally {
      this.releaseSlot();
    }
  }

  private reservePacingDelayMs(): number {
    const current = this.now();
    if (this.consecutiveFailures > 0 && current - this.lastFailureAt >= this.resetWindowMs) {
      this.reset();
      return 0;
    }
    if (this.nextSlotAt <= current) {
      return 0;
    }
    const waitMs = this.nextSlotAt - current;
    // Space concurrent attempts while backoff is active so burst requests cannot double throughput.
    const spacing = this.computeBackoffMs(this.consecutiveFailures);
    if (spacing > 0) {
      this.nextSlotAt += spacing;
    }
    return waitMs;
  }

  private recordFailure(): void {
    const current = this.now();
    if (this.consecutiveFailures > 0 && current - this.lastFailureAt >= this.resetWindowMs) {
      this.consecutiveFailures = 0;
    }
    this.consecutiveFailures += 1;
    this.lastFailureAt = current;
    const backoffMs = this.computeBackoffMs(this.consecutiveFailures);
    if (backoffMs > 0) {
      this.nextSlotAt = Math.max(this.nextSlotAt, current + backoffMs);
    }
  }

  private computeBackoffMs(failures: number): number {
    if (failures <= this.freeFailures || this.baseBackoffMs === 0) {
      return 0;
    }
    const exponent = failures - this.freeFailures - 1;
    return Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** exponent);
  }

  private releaseSlot(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }
}
