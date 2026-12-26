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
  /**
   * Optional key for sharing one queued or running verification across identical eligible
   * attempts. If the leading attempt loses admission before verifying, waiters proceed under
   * their own `sourceKey` rather than inheriting the leader's throttle.
   */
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
  inProgress: boolean;
}

type CoalescedOutcome = { ran: true; ok: boolean } | { ran: false; error?: unknown };

interface CoalescedAttempt {
  generation: number;
  promise: Promise<CoalescedOutcome>;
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

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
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
  // Bounded by active + queued capacity: entries exist only while a leader holds a slot or queue entry.
  private readonly coalesced = new Map<string, CoalescedAttempt>();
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
    this.coalesced.clear();
    this.generation += 1;
  }

  async run(
    verify: () => Promise<boolean>,
    options?: PasswordAttemptRunOptions,
  ): Promise<PasswordVerifyResult> {
    const key = options?.sourceKey ?? DEFAULT_SOURCE_KEY;
    const coalesceKey = options?.coalesceKey;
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

      return await this.runAfterBackoff({
        verify,
        key,
        coalesceKey,
        generationBefore,
        heldBucket,
      });
    } finally {
      if (heldBucket) {
        heldBucket.inProgress = false;
      }
    }
  }

  private async runAfterBackoff(input: {
    verify: () => Promise<boolean>;
    key: string;
    coalesceKey: string | undefined;
    generationBefore: number;
    heldBucket: SourceBucket | undefined;
  }): Promise<PasswordVerifyResult> {
    const { verify, key, coalesceKey, generationBefore, heldBucket } = input;

    for (;;) {
      if (coalesceKey !== undefined) {
        const existing = this.coalesced.get(coalesceKey);
        if (existing && existing.generation === generationBefore) {
          const shared = await existing.promise;
          if (shared.ran) {
            this.recordOutcome(key, shared.ok, generationBefore);
            return { ok: shared.ok, throttled: false };
          }
          if ("error" in shared) {
            throw shared.error;
          }
          // Leader was dropped before verifying; proceed under this caller's own source.
          continue;
        }
      }

      return this.runAsLeader({ verify, key, coalesceKey, generationBefore, heldBucket });
    }
  }

  private async runAsLeader(input: {
    verify: () => Promise<boolean>;
    key: string;
    coalesceKey: string | undefined;
    generationBefore: number;
    heldBucket: SourceBucket | undefined;
  }): Promise<PasswordVerifyResult> {
    const { verify, key, coalesceKey, generationBefore, heldBucket } = input;

    let waitForSlot: Promise<void> | undefined;
    if (this.inFlight < this.maxConcurrent) {
      this.inFlight += 1;
    } else {
      if (this.queue.length >= this.maxQueued) {
        return { ok: false, throttled: true };
      }
      waitForSlot = new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }

    const deferred = coalesceKey !== undefined ? createDeferred<CoalescedOutcome>() : undefined;
    const entry: CoalescedAttempt | undefined = deferred
      ? { generation: generationBefore, promise: deferred.promise }
      : undefined;
    if (coalesceKey !== undefined && entry) {
      this.coalesced.set(coalesceKey, entry);
    }

    let settled = false;
    const finishCoalesced = (outcome: CoalescedOutcome) => {
      if (settled) return;
      settled = true;
      if (coalesceKey !== undefined && entry && this.coalesced.get(coalesceKey) === entry) {
        this.coalesced.delete(coalesceKey);
      }
      deferred?.resolve(outcome);
    };

    if (waitForSlot) {
      await waitForSlot;
    }

    try {
      // A burst that arrived before backoff started should stop once this source enters backoff.
      if (!heldBucket && this.generation === generationBefore) {
        const latest = this.getActiveBucket(key, this.now());
        if (latest && this.computeBackoffMs(latest.consecutiveFailures) > 0) {
          finishCoalesced({ ran: false });
          return { ok: false, throttled: true };
        }
      }

      const ok = await verify();
      finishCoalesced({ ran: true, ok });
      this.recordOutcome(key, ok, generationBefore);
      return { ok, throttled: false };
    } catch (error) {
      finishCoalesced({ ran: false, error });
      throw error;
    } finally {
      finishCoalesced({ ran: false });
      this.releaseSlot();
    }
  }

  private recordOutcome(key: string, ok: boolean, generationBefore: number): void {
    if (this.generation !== generationBefore) {
      return;
    }
    if (ok) {
      this.buckets.delete(key);
    } else {
      this.recordFailure(key);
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
