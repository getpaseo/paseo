import { normalizeObservedRemoteIp } from "../connected-clients.js";

export interface PasswordAttemptLimiterOptions {
  maxConcurrent?: number;
  maxQueued?: number;
  freeFailures?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  resetWindowMs?: number;
  maxBuckets?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface PasswordAttemptRunOptions {
  sourceKey?: string;
}

export interface PasswordVerifyResult {
  ok: boolean;
  throttled: boolean;
}

interface SourceBucket {
  consecutiveFailures: number;
  lastFailureAt: number;
  nextSlotAt: number;
  inProgress: boolean;
}

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_QUEUED = 16;
const DEFAULT_FREE_FAILURES = 3;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 5_000;
const DEFAULT_RESET_WINDOW_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 1_024;
const DEFAULT_SOURCE_KEY = "global";

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export function passwordSourceKeyForIp(address: string | undefined, fallback: string): string {
  const normalized = normalizeObservedRemoteIp(address);
  return normalized ? `ip:${normalized.toLowerCase()}` : fallback;
}

export function passwordSourceKeyForHttpRequest(req: {
  ip?: string;
  socket?: { remoteAddress?: string };
}): string {
  return passwordSourceKeyForIp(req.ip ?? req.socket?.remoteAddress, "http");
}

/**
 * Bounds global concurrent bcrypt work and isolates failed-attempt backoff per source
 * without holding concurrency slots during backoff sleep or imposing a permanent lockout.
 */
export class PasswordAttemptLimiter {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private readonly freeFailures: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly resetWindowMs: number;
  private readonly maxBuckets: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private inFlight = 0;
  private readonly queue: Array<() => void> = [];
  private readonly buckets = new Map<string, SourceBucket>();
  private generation = 0;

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
    this.maxBuckets = Math.max(1, options.maxBuckets ?? DEFAULT_MAX_BUCKETS);
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
  }

  reset(): void {
    this.buckets.clear();
    this.generation += 1;
  }

  isInBackoff(sourceKey?: string): boolean {
    const key = sourceKey ?? DEFAULT_SOURCE_KEY;
    const bucket = this.buckets.get(key);
    if (!bucket) {
      return false;
    }
    if (
      !bucket.inProgress &&
      bucket.consecutiveFailures > 0 &&
      this.now() - bucket.lastFailureAt >= this.resetWindowMs
    ) {
      return false;
    }
    return this.computeBackoffMs(bucket.consecutiveFailures) > 0;
  }

  hasCapacity(): boolean {
    return this.inFlight < this.maxConcurrent || this.queue.length < this.maxQueued;
  }

  async run(
    verify: () => Promise<boolean>,
    options?: PasswordAttemptRunOptions,
  ): Promise<PasswordVerifyResult> {
    const key = options?.sourceKey ?? DEFAULT_SOURCE_KEY;
    const generationBefore = this.generation;
    const current = this.now();
    const bucket = this.getActiveBucket(key, current);

    // Once a source enters backoff, allow at most one active attempt (sleeping or verifying)
    // and keep pacing sleep outside the global bcrypt concurrency slots.
    let heldBucket: SourceBucket | undefined;
    if (bucket && this.computeBackoffMs(bucket.consecutiveFailures) > 0) {
      if (bucket.inProgress) {
        return { ok: false, throttled: true };
      }
      bucket.inProgress = true;
      heldBucket = bucket;
    }

    try {
      if (heldBucket && heldBucket.nextSlotAt > current) {
        await this.sleep(heldBucket.nextSlotAt - current);
      }

      // Acquire immediately without an extra microtask yield when a slot is free so
      // callers that coalesce in-flight comparisons can register synchronously.
      if (this.inFlight < this.maxConcurrent) {
        this.inFlight += 1;
      } else {
        if (this.queue.length >= this.maxQueued) {
          return { ok: false, throttled: true };
        }
        await new Promise<void>((resolve) => {
          this.queue.push(resolve);
        });
      }

      try {
        // A burst that arrived before backoff started should stop once this source enters backoff.
        if (!heldBucket && this.generation === generationBefore) {
          const latest = this.getActiveBucket(key, this.now());
          if (latest && this.computeBackoffMs(latest.consecutiveFailures) > 0) {
            return { ok: false, throttled: true };
          }
        }

        const ok = await verify();
        if (this.generation !== generationBefore) {
          return { ok, throttled: false };
        }
        if (ok) {
          this.buckets.delete(key);
          return { ok: true, throttled: false };
        }

        this.recordFailure(key);
        return { ok: false, throttled: false };
      } finally {
        this.releaseSlot();
      }
    } finally {
      if (heldBucket) {
        heldBucket.inProgress = false;
      }
    }
  }

  private releaseSlot(): void {
    const next = this.queue.shift();
    if (next) {
      next();
    } else {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }

  private getActiveBucket(key: string, current: number): SourceBucket | undefined {
    const bucket = this.buckets.get(key);
    if (!bucket) {
      return undefined;
    }
    if (
      !bucket.inProgress &&
      bucket.consecutiveFailures > 0 &&
      current - bucket.lastFailureAt >= this.resetWindowMs
    ) {
      this.buckets.delete(key);
      return undefined;
    }
    // Refresh LRU order.
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    return bucket;
  }

  private recordFailure(key: string): void {
    const current = this.now();
    let bucket = this.getActiveBucket(key, current);
    if (!bucket) {
      this.evictIfFull(current);
      bucket = {
        consecutiveFailures: 0,
        lastFailureAt: 0,
        nextSlotAt: 0,
        inProgress: false,
      };
      this.buckets.set(key, bucket);
    }

    bucket.consecutiveFailures += 1;
    bucket.lastFailureAt = current;
    const backoffMs = this.computeBackoffMs(bucket.consecutiveFailures);
    if (backoffMs > 0) {
      bucket.nextSlotAt = Math.max(bucket.nextSlotAt, current + backoffMs);
    }
  }

  private evictIfFull(current: number): void {
    if (this.buckets.size < this.maxBuckets) {
      return;
    }

    // Prefer pruning expired idle buckets before evicting active LRU entries.
    for (const [candidateKey, candidate] of this.buckets) {
      if (!candidate.inProgress && current - candidate.lastFailureAt >= this.resetWindowMs) {
        this.buckets.delete(candidateKey);
      }
      if (this.buckets.size < this.maxBuckets) {
        return;
      }
    }

    // Evict the oldest idle bucket; fall back to the oldest entry if all are in progress.
    for (const [candidateKey, candidate] of this.buckets) {
      if (!candidate.inProgress) {
        this.buckets.delete(candidateKey);
        return;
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
}
