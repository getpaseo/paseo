export interface PasswordAttemptLimiterOptions {
  maxConcurrent?: number;
  maxQueued?: number;
  maxPendingPerSource?: number;
  maxBuckets?: number;
  freeFailures?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  resetWindowMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PasswordAttemptRunOptions {
  /** Identifies the caller source for backoff isolation (e.g. "ip:1.2.3.4", "relay", "session:id"). */
  sourceKey?: string;
  /** Optional deduplication key for coalescing identical concurrent slow comparisons. */
  coalesceKey?: string;
}

export interface PasswordVerifyResult {
  ok: boolean;
  throttled: boolean;
}

interface SourceBucket {
  consecutiveFailures: number;
  lastFailureAt: number;
  nextSlotAt: number;
  waiting: boolean;
}

interface WorkWaiter {
  sourceKey: string;
  heldBucket: SourceBucket | undefined;
  admitted: boolean;
}

type PendingWorkOutcome = { ran: true; ok: boolean } | { ran: false };

interface PendingWork {
  waiters: Set<WorkWaiter>;
  started: boolean;
  promise: Promise<PendingWorkOutcome>;
}

type BackoffGateOutcome =
  | { kind: "proceed"; heldBucket: SourceBucket | undefined }
  | { kind: "throttled" }
  | { kind: "stale" };

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_QUEUED = 16;
const DEFAULT_MAX_PENDING_PER_SOURCE = 2;
const DEFAULT_MAX_BUCKETS = 1_024;
const DEFAULT_FREE_FAILURES = 3;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 5_000;
const DEFAULT_RESET_WINDOW_MS = 60_000;
const DEFAULT_SOURCE_KEY = "global";

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Bounds concurrent bcrypt work and paces failed password attempts per source
 * without holding execution slots during backoff sleep.
 */
export class PasswordAttemptLimiter {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly maxPendingPerSource: number;
  private readonly maxBuckets: number;
  private readonly freeFailures: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly resetWindowMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private inFlight = 0;
  private readonly queue: Array<() => void> = [];
  private readonly pendingPerSource = new Map<string, number>();
  private readonly buckets = new Map<string, SourceBucket>();
  private readonly inFlightWork = new Map<string, PendingWork>();
  private generation = 0;

  constructor(options: PasswordAttemptLimiterOptions = {}) {
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.maxQueued = Math.max(0, options.maxQueued ?? DEFAULT_MAX_QUEUED);
    this.maxPendingPerSource = Math.max(
      1,
      options.maxPendingPerSource ?? DEFAULT_MAX_PENDING_PER_SOURCE,
    );
    this.maxBuckets = Math.max(1, options.maxBuckets ?? DEFAULT_MAX_BUCKETS);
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
    this.generation += 1;
    this.buckets.clear();
    this.inFlightWork.clear();
  }

  async run(
    verify: () => Promise<boolean>,
    options?: PasswordAttemptRunOptions,
  ): Promise<PasswordVerifyResult> {
    const sourceKey = options?.sourceKey ?? DEFAULT_SOURCE_KEY;
    const generationBefore = this.generation;
    const gate = await this.enterBackoffGate(sourceKey, generationBefore);
    if (gate.kind === "throttled") {
      return { ok: false, throttled: true };
    }
    if (gate.kind === "stale") {
      return { ok: false, throttled: false };
    }

    const heldBucket = gate.heldBucket;
    try {
      const workKey =
        options?.coalesceKey !== undefined
          ? `${generationBefore}:${options.coalesceKey}`
          : undefined;
      const existing = workKey !== undefined ? this.inFlightWork.get(workKey) : undefined;
      const waiter: WorkWaiter = {
        sourceKey,
        heldBucket,
        admitted: existing?.started === true,
      };

      let work: PendingWork;
      if (existing) {
        work = existing;
        existing.waiters.add(waiter);
      } else {
        if (
          (this.pendingPerSource.get(sourceKey) ?? 0) >= this.maxPendingPerSource ||
          (this.inFlight >= this.maxConcurrent && this.queue.length >= this.maxQueued)
        ) {
          return { ok: false, throttled: true };
        }
        work = this.createPendingWork(verify, waiter, sourceKey, generationBefore, workKey);
      }

      const outcome = await work.promise;
      if (!outcome.ran) {
        return { ok: false, throttled: this.generation === generationBefore };
      }
      if (!waiter.admitted) {
        return { ok: false, throttled: true };
      }
      return { ok: outcome.ok, throttled: false };
    } finally {
      if (heldBucket) {
        heldBucket.waiting = false;
      }
    }
  }

  private async enterBackoffGate(
    sourceKey: string,
    generationBefore: number,
  ): Promise<BackoffGateOutcome> {
    const current = this.now();
    const bucket = this.getActiveBucket(sourceKey, current);
    if (!bucket) {
      return { kind: "proceed", heldBucket: undefined };
    }
    this.touchBucket(sourceKey, bucket);

    if (bucket.waiting) {
      return { kind: "throttled" };
    }
    if (bucket.nextSlotAt <= current) {
      return { kind: "proceed", heldBucket: undefined };
    }

    const waitMs = bucket.nextSlotAt - current;
    bucket.waiting = true;
    try {
      await this.sleep(waitMs);
    } catch (error) {
      bucket.waiting = false;
      throw error;
    }

    if (this.generation !== generationBefore) {
      bucket.waiting = false;
      return { kind: "stale" };
    }
    return { kind: "proceed", heldBucket: bucket };
  }

  private createPendingWork(
    verify: () => Promise<boolean>,
    initialWaiter: WorkWaiter,
    ownerSourceKey: string,
    generationBefore: number,
    workKey: string | undefined,
  ): PendingWork {
    const work: PendingWork = {
      waiters: new Set([initialWaiter]),
      started: false,
      promise: Promise.resolve({ ran: false }),
    };
    this.pendingPerSource.set(ownerSourceKey, (this.pendingPerSource.get(ownerSourceKey) ?? 0) + 1);
    if (workKey !== undefined) {
      this.inFlightWork.set(workKey, work);
    }
    work.promise = this.executePendingWork(work, verify, ownerSourceKey, generationBefore, workKey);
    return work;
  }

  private async executePendingWork(
    work: PendingWork,
    verify: () => Promise<boolean>,
    ownerSourceKey: string,
    generationBefore: number,
    workKey: string | undefined,
  ): Promise<PendingWorkOutcome> {
    if (this.inFlight >= this.maxConcurrent) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    } else {
      this.inFlight += 1;
    }

    try {
      let hasEligibleWaiter = false;
      if (this.generation === generationBefore) {
        for (const waiter of work.waiters) {
          if (waiter.heldBucket !== undefined || !this.isInBackoff(waiter.sourceKey)) {
            waiter.admitted = true;
            hasEligibleWaiter = true;
          }
        }
      }
      if (!hasEligibleWaiter) {
        return { ran: false };
      }

      work.started = true;
      const ok = await verify();
      if (this.generation === generationBefore) {
        for (const waiter of work.waiters) {
          if (waiter.admitted) {
            this.recordOutcome(waiter.sourceKey, ok, generationBefore);
          }
        }
      }
      return { ran: true, ok };
    } finally {
      const remaining = (this.pendingPerSource.get(ownerSourceKey) ?? 1) - 1;
      if (remaining > 0) {
        this.pendingPerSource.set(ownerSourceKey, remaining);
      } else {
        this.pendingPerSource.delete(ownerSourceKey);
      }
      if (workKey !== undefined && this.inFlightWork.get(workKey) === work) {
        this.inFlightWork.delete(workKey);
      }
      this.releaseSlot();
    }
  }

  private isInBackoff(sourceKey: string): boolean {
    const current = this.now();
    const bucket = this.getActiveBucket(sourceKey, current);
    return bucket !== undefined && (bucket.waiting || bucket.nextSlotAt > current);
  }

  private getActiveBucket(sourceKey: string, current: number): SourceBucket | undefined {
    const bucket = this.buckets.get(sourceKey);
    if (!bucket) {
      return undefined;
    }
    if (
      bucket.consecutiveFailures > 0 &&
      !bucket.waiting &&
      current - bucket.lastFailureAt >= this.resetWindowMs
    ) {
      this.buckets.delete(sourceKey);
      return undefined;
    }
    return bucket;
  }

  private touchBucket(sourceKey: string, bucket: SourceBucket): void {
    this.buckets.delete(sourceKey);
    this.buckets.set(sourceKey, bucket);
  }

  private recordOutcome(sourceKey: string, ok: boolean, generationBefore: number): void {
    if (generationBefore !== this.generation) {
      return;
    }
    if (ok) {
      this.buckets.delete(sourceKey);
      return;
    }
    this.recordFailure(sourceKey);
  }

  private recordFailure(sourceKey: string): void {
    const current = this.now();
    let bucket = this.buckets.get(sourceKey);
    if (bucket) {
      if (bucket.consecutiveFailures > 0 && current - bucket.lastFailureAt >= this.resetWindowMs) {
        bucket.consecutiveFailures = 0;
        bucket.nextSlotAt = 0;
      }
      this.touchBucket(sourceKey, bucket);
    } else {
      this.evictIfNeeded(current);
      bucket = {
        consecutiveFailures: 0,
        lastFailureAt: 0,
        nextSlotAt: 0,
        waiting: false,
      };
      this.buckets.set(sourceKey, bucket);
    }

    bucket.consecutiveFailures += 1;
    bucket.lastFailureAt = current;
    const backoffMs = this.computeBackoffMs(bucket.consecutiveFailures);
    if (backoffMs > 0) {
      bucket.nextSlotAt = Math.max(bucket.nextSlotAt, current + backoffMs);
    }
  }

  private evictIfNeeded(current: number): void {
    if (this.buckets.size < this.maxBuckets) {
      return;
    }
    for (const [key, bucket] of this.buckets) {
      if (!bucket.waiting && current - bucket.lastFailureAt >= this.resetWindowMs) {
        this.buckets.delete(key);
        if (this.buckets.size < this.maxBuckets) {
          return;
        }
      }
    }
    for (const [key, bucket] of this.buckets) {
      if (!bucket.waiting) {
        this.buckets.delete(key);
        if (this.buckets.size < this.maxBuckets) {
          return;
        }
      }
    }
    const oldestKey = this.buckets.keys().next().value;
    if (oldestKey !== undefined) {
      this.buckets.delete(oldestKey);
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
