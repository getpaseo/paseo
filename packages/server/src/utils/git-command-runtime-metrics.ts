export interface GitCommandDurationStats {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface GitCommandRuntimeMetricsSnapshot {
  concurrencyLimit: number;
  maxProcessesPerSecond: number;
  active: number;
  pending: number;
  peakActive: number;
  peakPending: number;
  oldestPendingMs: number;
  submitted: number;
  started: number;
  completed: number;
  failed: number;
  timedOut: number;
  spannedSuspendCount: number;
  maxSuspendGapMs: number;
  queueWaitMs: GitCommandDurationStats;
  executionMs: GitCommandDurationStats;
  operationsTop: Array<[string, number]>;
  provenanceTop: Array<[string, number]>;
  pendingProvenanceTop: Array<[string, number]>;
  activeProvenanceTop: Array<[string, number]>;
}

interface GitCommandRuntimeMetric {
  queuedAtMs: number;
  startedAtMs: number | null;
  provenance: string;
}

type Clock = () => number;

const DEFAULT_RNG_SEED = 0x9e3779b9;
const INITIAL_RESERVOIR_CAPACITY = 64;
export const MAX_SAMPLE_RESERVOIR_CAPACITY = 4096;
const TOP_COUNTS_LIMIT = 12;

/**
 * Fixed-memory reservoir sampler using Li's Algorithm L.
 *
 * - Below `maxCapacity` samples, retains every sample for exact quantiles.
 * - Above `maxCapacity` samples, maintains a uniform random sample in
 *   O(k * (1 + log(N / k))) PRNG calls (O(1) fast-path per op) while tracking
 *   exact count, min, max, and total across all N operations.
 */
export class BoundedSampleReservoir {
  count = 0;
  min = Number.POSITIVE_INFINITY;
  max = Number.NEGATIVE_INFINITY;
  total = 0;

  private samples: Float64Array;
  private readonly maxCapacity: number;
  private rngState = DEFAULT_RNG_SEED;
  private skipW = 0;
  private nextSampleAt = 0;

  constructor(
    initialCapacity = INITIAL_RESERVOIR_CAPACITY,
    maxCapacity = MAX_SAMPLE_RESERVOIR_CAPACITY,
  ) {
    this.maxCapacity = maxCapacity;
    this.samples = new Float64Array(Math.min(initialCapacity, maxCapacity));
  }

  record(value: number): void {
    const count = this.count + 1;
    this.count = count;
    if (value < this.min) {
      this.min = value;
    }
    if (value > this.max) {
      this.max = value;
    }
    this.total += value;

    if (count <= this.maxCapacity) {
      if (count > this.samples.length) {
        const nextLength = Math.min(this.samples.length * 4, this.maxCapacity);
        const grown = new Float64Array(nextLength);
        grown.set(this.samples);
        this.samples = grown;
      }
      this.samples[count - 1] = value;
      if (count === this.maxCapacity) {
        this.initSkipState();
      }
      return;
    }

    if (count === this.nextSampleAt) {
      const replaceIndex = Math.floor(this.nextRandom() * this.maxCapacity);
      this.samples[replaceIndex] = value;
      this.advanceSkipState();
    }
  }

  summarize(): GitCommandDurationStats {
    const sampleCount = Math.min(this.count, this.maxCapacity);
    if (sampleCount === 0) {
      return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
    }
    const filled = this.samples.subarray(0, sampleCount);
    filled.sort();
    return {
      count: this.count,
      p50Ms: Math.round(filled[Math.floor(sampleCount / 2)] ?? 0),
      p95Ms: Math.round(filled[Math.ceil(sampleCount * 0.95) - 1] ?? 0),
      maxMs: Math.round(this.max),
    };
  }

  reset(): void {
    this.count = 0;
    this.min = Number.POSITIVE_INFINITY;
    this.max = Number.NEGATIVE_INFINITY;
    this.total = 0;
    this.rngState = DEFAULT_RNG_SEED;
    this.skipW = 0;
    this.nextSampleAt = 0;
  }

  private nextRandom(): number {
    let x = this.rngState;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x;
    return ((x >>> 0) + 0.5) / 4294967296;
  }

  private initSkipState(): void {
    this.skipW = Math.exp(Math.log(this.nextRandom()) / this.maxCapacity);
    this.scheduleNextSample();
  }

  private advanceSkipState(): void {
    this.skipW *= Math.exp(Math.log(this.nextRandom()) / this.maxCapacity);
    this.scheduleNextSample();
  }

  private scheduleNextSample(): void {
    if (this.skipW <= 0) {
      this.nextSampleAt = Number.POSITIVE_INFINITY;
      return;
    }
    const logOneMinusW = Math.log1p(-this.skipW);
    if (logOneMinusW >= 0 || !Number.isFinite(logOneMinusW)) {
      this.nextSampleAt = this.count + 1;
      return;
    }
    const skip = Math.floor(Math.log(this.nextRandom()) / logOneMinusW);
    this.nextSampleAt = this.count + skip + 1;
  }
}

export class GitCommandRuntimeMetricsWindow {
  private readonly pendingCommands = new Set<GitCommandRuntimeMetric>();
  private readonly activeCommands = new Set<GitCommandRuntimeMetric>();
  private active = 0;
  private peakActive = 0;
  private peakPending = 0;
  private submittedCount = 0;
  private startedCount = 0;
  private completedCount = 0;
  private failedCount = 0;
  private timedOutCount = 0;
  private spannedSuspendCount = 0;
  private maxSuspendGapMs = 0;
  private readonly queueWaitSamples = new BoundedSampleReservoir();
  private readonly executionSamples = new BoundedSampleReservoir();
  private readonly operationCounts = new Map<string, number>();
  private readonly provenanceCounts = new Map<string, number>();

  constructor(
    private readonly limits: {
      concurrencyLimit: number;
      maxProcessesPerSecond: number;
    },
    private readonly clock: Clock = Date.now,
  ) {}

  submit(operation: string, provenance = "unattributed"): GitCommandRuntimeMetric {
    const metric = { queuedAtMs: this.clock(), startedAtMs: null, provenance };
    this.pendingCommands.add(metric);
    this.submittedCount += 1;
    this.operationCounts.set(operation, (this.operationCounts.get(operation) ?? 0) + 1);
    this.provenanceCounts.set(provenance, (this.provenanceCounts.get(provenance) ?? 0) + 1);
    return metric;
  }

  observeLimiter(active: number, pending: number): void {
    this.peakActive = Math.max(this.peakActive, active);
    this.peakPending = Math.max(this.peakPending, pending);
  }

  start(metric: GitCommandRuntimeMetric): void {
    if (!this.pendingCommands.delete(metric)) {
      return;
    }
    const now = this.clock();
    metric.startedAtMs = now;
    this.activeCommands.add(metric);
    this.active += 1;
    this.startedCount += 1;
    this.peakActive = Math.max(this.peakActive, this.active);
    this.queueWaitSamples.record(Math.max(0, now - metric.queuedAtMs));
  }

  finish(
    metric: GitCommandRuntimeMetric,
    outcome: {
      success: boolean;
      timedOut: boolean;
      spannedSuspend?: boolean;
      suspendGapMs?: number;
    },
  ): void {
    if (metric.startedAtMs === null) {
      return;
    }
    const startedAtMs = metric.startedAtMs;
    metric.startedAtMs = null;
    this.activeCommands.delete(metric);
    this.active = Math.max(0, this.active - 1);
    this.completedCount += 1;
    if (!outcome.success) {
      this.failedCount += 1;
    }
    if (outcome.timedOut) {
      this.timedOutCount += 1;
    }
    if (outcome.spannedSuspend) {
      this.spannedSuspendCount += 1;
      this.maxSuspendGapMs = Math.max(this.maxSuspendGapMs, outcome.suspendGapMs ?? 0);
    }
    this.executionSamples.record(Math.max(0, this.clock() - startedAtMs));
  }

  snapshotAndReset(
    limiter = { active: this.active, pending: this.pendingCommands.size },
  ): GitCommandRuntimeMetricsSnapshot {
    const now = this.clock();
    let oldestPendingAtMs = Number.POSITIVE_INFINITY;
    if (limiter.pending > 0) {
      for (const metric of this.pendingCommands) {
        if (metric.queuedAtMs < oldestPendingAtMs) {
          oldestPendingAtMs = metric.queuedAtMs;
        }
      }
    }
    const snapshot: GitCommandRuntimeMetricsSnapshot = {
      concurrencyLimit: this.limits.concurrencyLimit,
      maxProcessesPerSecond: this.limits.maxProcessesPerSecond,
      active: limiter.active,
      pending: limiter.pending,
      peakActive: this.peakActive,
      peakPending: this.peakPending,
      oldestPendingMs:
        limiter.pending > 0 && Number.isFinite(oldestPendingAtMs)
          ? Math.max(0, now - oldestPendingAtMs)
          : 0,
      submitted: this.submittedCount,
      started: this.startedCount,
      completed: this.completedCount,
      failed: this.failedCount,
      timedOut: this.timedOutCount,
      spannedSuspendCount: this.spannedSuspendCount,
      maxSuspendGapMs: this.maxSuspendGapMs,
      queueWaitMs: this.queueWaitSamples.summarize(),
      executionMs: this.executionSamples.summarize(),
      operationsTop: topCounts(this.operationCounts),
      provenanceTop: topCounts(this.provenanceCounts),
      pendingProvenanceTop: topProvenance(this.pendingCommands),
      activeProvenanceTop: topProvenance(this.activeCommands),
    };

    this.peakActive = limiter.active;
    this.peakPending = limiter.pending;
    this.submittedCount = 0;
    this.startedCount = 0;
    this.completedCount = 0;
    this.failedCount = 0;
    this.timedOutCount = 0;
    this.spannedSuspendCount = 0;
    this.maxSuspendGapMs = 0;
    this.queueWaitSamples.reset();
    this.executionSamples.reset();
    this.operationCounts.clear();
    this.provenanceCounts.clear();
    return snapshot;
  }
}

function topProvenance(commands: ReadonlySet<GitCommandRuntimeMetric>): Array<[string, number]> {
  if (commands.size === 0) {
    return [];
  }
  const counts = new Map<string, number>();
  for (const command of commands) {
    counts.set(command.provenance, (counts.get(command.provenance) ?? 0) + 1);
  }
  return topCounts(counts);
}

/**
 * Bounded top-K min-heap keeping the K entries with highest count, breaking
 * ties by ascending `key.localeCompare` and finally by insertion order to match
 * `Array.prototype.sort((l, r) => r[1] - l[1] || l[0].localeCompare(r[0]))`.
 */
export function topCounts(
  counts: ReadonlyMap<string, number>,
  limit = TOP_COUNTS_LIMIT,
): Array<[string, number]> {
  if (limit <= 0 || counts.size === 0) {
    return [];
  }
  if (counts.size <= limit) {
    return [...counts.entries()].sort(
      (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
    );
  }

  const heapKeys: string[] = Array.from({ length: limit }, () => "");
  const heapCounts = new Float64Array(limit);
  const heapOrders = new Float64Array(limit);
  let size = 0;

  const isWorse = (aIndex: number, bIndex: number): boolean => {
    const countA = heapCounts[aIndex] ?? 0;
    const countB = heapCounts[bIndex] ?? 0;
    if (countA !== countB) {
      return countA < countB;
    }
    const cmp = (heapKeys[aIndex] ?? "").localeCompare(heapKeys[bIndex] ?? "");
    if (cmp !== 0) {
      return cmp > 0;
    }
    return (heapOrders[aIndex] ?? 0) > (heapOrders[bIndex] ?? 0);
  };

  const swap = (aIndex: number, bIndex: number): void => {
    const keyA = heapKeys[aIndex] ?? "";
    heapKeys[aIndex] = heapKeys[bIndex] ?? "";
    heapKeys[bIndex] = keyA;
    const countA = heapCounts[aIndex] ?? 0;
    heapCounts[aIndex] = heapCounts[bIndex] ?? 0;
    heapCounts[bIndex] = countA;
    const orderA = heapOrders[aIndex] ?? 0;
    heapOrders[aIndex] = heapOrders[bIndex] ?? 0;
    heapOrders[bIndex] = orderA;
  };

  const siftUp = (startIndex: number): void => {
    let i = startIndex;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!isWorse(i, parent)) {
        break;
      }
      swap(i, parent);
      i = parent;
    }
  };

  const siftDown = (startIndex: number): void => {
    let i = startIndex;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= size) {
        break;
      }
      const right = left + 1;
      const worst = right < size && isWorse(right, left) ? right : left;
      if (!isWorse(worst, i)) {
        break;
      }
      swap(i, worst);
      i = worst;
    }
  };

  let order = 0;
  for (const [key, count] of counts) {
    if (size < limit) {
      heapKeys[size] = key;
      heapCounts[size] = count;
      heapOrders[size] = order;
      siftUp(size);
      size += 1;
    } else {
      const rootCount = heapCounts[0] ?? 0;
      if (count > rootCount || (count === rootCount && key.localeCompare(heapKeys[0] ?? "") < 0)) {
        heapKeys[0] = key;
        heapCounts[0] = count;
        heapOrders[0] = order;
        siftDown(0);
      }
    }
    order += 1;
  }

  const result: Array<[string, number]> = Array.from({ length: size });
  for (let i = size - 1; i >= 0; i -= 1) {
    result[i] = [heapKeys[0] ?? "", heapCounts[0] ?? 0];
    size -= 1;
    if (size > 0) {
      heapKeys[0] = heapKeys[size] ?? "";
      heapCounts[0] = heapCounts[size] ?? 0;
      heapOrders[0] = heapOrders[size] ?? 0;
      siftDown(0);
    }
  }
  return result;
}
