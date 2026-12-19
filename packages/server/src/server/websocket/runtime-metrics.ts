import type { SessionOutboundMessage, WSOutboundMessage } from "../messages.js";
import type { ProcessMemoryDiagnostics } from "../process-diagnostics.js";

export interface WebSocketRuntimeCounters {
  connectedAwaitingHello: number;
  helloResumed: number;
  helloNew: number;
  pendingDisconnected: number;
  sessionDisconnectedWaitingReconnect: number;
  sessionSocketDisconnectedAttached: number;
  sessionCleanup: number;
  validationFailed: number;
  binaryBeforeHelloRejected: number;
  pendingMessageRejectedBeforeHello: number;
  missingConnectionForMessage: number;
  unexpectedHelloOnActiveConnection: number;
  relayExternalSocketAttached: number;
  originRejected: number;
  hostRejected: number;
  applicationJsonRejected: number;
  applicationBinaryRejected: number;
}

export interface WebSocketRuntimeMetricsSnapshot {
  windowMs: number;
  counters: WebSocketRuntimeCounters;
  inboundMessageTypesTop: Array<[string, number]>;
  inboundSessionRequestTypesTop: Array<[string, number]>;
  outboundMessageTypesTop: Array<[string, number]>;
  outboundSessionMessageTypesTop: Array<[string, number]>;
  outboundAgentStreamTypesTop: Array<[string, number]>;
  outboundAgentStreamAgentsTop: Array<[string, number]>;
  outboundBinaryFrameTypesTop: Array<[string, number]>;
  bufferedAmount: {
    p95: number;
    max: number;
  };
  latency: Array<{
    type: string;
    count: number;
    minMs: number;
    maxMs: number;
    p50Ms: number;
    totalMs: number;
  }>;
}

export interface WebSocketRuntimeDiagnosticSnapshot<
  TRuntime = unknown,
  TAgents = unknown,
  TGit = unknown,
> extends WebSocketRuntimeMetricsSnapshot {
  collectedAt: string;
  final: boolean;
  sessions: {
    activeConnections: number;
    externalSessionKeys: number;
    reconnectGraceSessions: number;
  };
  sockets: {
    activeSockets: number;
    pendingConnections: number;
  };
  eventLoopDelay: {
    p50Ms: number;
    p99Ms: number;
    maxMs: number;
  } | null;
  uptimeSeconds: number;
  memory: ProcessMemoryDiagnostics;
  runtime: TRuntime;
  agents: TAgents;
  git: TGit;
}

type Clock = () => number;

const DEFAULT_RNG_SEED = 0x9e3779b9;
const MAX_SAMPLE_RESERVOIR_CAPACITY = 4096;
const INITIAL_BUFFERED_RESERVOIR_CAPACITY = 64;
const INITIAL_LATENCY_RESERVOIR_CAPACITY = 16;
const TOP_LATENCY_LIMIT = 15;

/**
 * Fixed-memory reservoir sampler using Li's Algorithm L.
 *
 * - Below `maxCapacity` samples, retains every sample for exact quantiles.
 * - Above `maxCapacity` samples, maintains a uniform random sample in
 *   O(k * (1 + log(N / k))) PRNG calls (O(1) fast-path per op) while tracking
 *   exact count, min, max, and total across all N operations.
 */
class BoundedSampleReservoir {
  count = 0;
  min = Number.POSITIVE_INFINITY;
  max = Number.NEGATIVE_INFINITY;
  total = 0;

  private samples: Float64Array;
  private readonly maxCapacity: number;
  private rngState = DEFAULT_RNG_SEED;
  private skipW = 0;
  private nextSampleAt = 0;

  constructor(initialCapacity: number, maxCapacity = MAX_SAMPLE_RESERVOIR_CAPACITY) {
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

  quantile(percentile: number): number {
    const sampleCount = Math.min(this.count, this.maxCapacity);
    if (sampleCount === 0) {
      return 0;
    }
    const index = Math.ceil(sampleCount * percentile) - 1;
    if (index < 0 || index >= sampleCount) {
      return 0;
    }
    quickselect(this.samples, index, 0, sampleCount - 1);
    return this.samples[index] ?? 0;
  }

  median(): number {
    const sampleCount = Math.min(this.count, this.maxCapacity);
    if (sampleCount === 0) {
      return 0;
    }
    const index = sampleCount >>> 1;
    quickselect(this.samples, index, 0, sampleCount - 1);
    return this.samples[index] ?? 0;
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

export class WebSocketRuntimeMetricsWindow {
  private windowStartedAt: number;
  private readonly counters: WebSocketRuntimeCounters = createRuntimeCounters();
  private readonly inboundMessageCounts = new CounterMap();
  private readonly inboundSessionRequestCounts = new CounterMap();
  private readonly outboundMessageCounts = new CounterMap();
  private readonly outboundSessionMessageCounts = new CounterMap();
  private readonly outboundAgentStreamCounts = new CounterMap();
  private readonly outboundAgentStreamByAgentCounts = new CounterMap();
  private outboundBinaryFrameCount = 0;
  private readonly bufferedAmountSamples = new BoundedSampleReservoir(
    INITIAL_BUFFERED_RESERVOIR_CAPACITY,
    MAX_SAMPLE_RESERVOIR_CAPACITY,
  );
  private readonly requestLatencies = new Map<string, BoundedSampleReservoir>();
  private lastLatencyType = "";
  private lastLatencyReservoir: BoundedSampleReservoir | undefined;

  constructor(private readonly clock: Clock = Date.now) {
    this.windowStartedAt = this.clock();
  }

  incrementCounter(counter: keyof WebSocketRuntimeCounters): void {
    this.counters[counter] += 1;
  }

  recordInboundMessage(type: string): void {
    this.inboundMessageCounts.increment(type);
  }

  recordInboundSessionRequest(type: string): void {
    this.inboundSessionRequestCounts.increment(type);
  }

  recordOutboundMessage(message: WSOutboundMessage, bufferedAmount?: number): void {
    if (message.type !== "session") {
      this.outboundMessageCounts.increment(message.type);
      this.recordBufferedAmount(bufferedAmount);
      return;
    }

    this.outboundMessageCounts.increment("session_message");
    this.outboundSessionMessageCounts.increment(message.message.type);

    if (message.message.type === "agent_stream") {
      this.recordOutboundAgentStreamMessage(message.message.payload);
    }

    this.recordBufferedAmount(bufferedAmount);
  }

  recordOutboundBinaryFrame(bufferedAmount?: number): void {
    this.outboundBinaryFrameCount += 1;
    this.recordBufferedAmount(bufferedAmount);
  }

  recordRequestLatency(type: string, durationMs: number): void {
    let latencies = this.lastLatencyReservoir;
    if (latencies === undefined || type !== this.lastLatencyType) {
      latencies = this.requestLatencies.get(type);
      if (!latencies) {
        latencies = new BoundedSampleReservoir(
          INITIAL_LATENCY_RESERVOIR_CAPACITY,
          MAX_SAMPLE_RESERVOIR_CAPACITY,
        );
        this.requestLatencies.set(type, latencies);
      }
      this.lastLatencyType = type;
      this.lastLatencyReservoir = latencies;
    }
    latencies.record(durationMs);
  }

  snapshotAndReset(): WebSocketRuntimeMetricsSnapshot {
    const now = this.clock();
    const snapshot: WebSocketRuntimeMetricsSnapshot = {
      windowMs: Math.max(0, now - this.windowStartedAt),
      counters: { ...this.counters },
      inboundMessageTypesTop: this.inboundMessageCounts.getTop(12),
      inboundSessionRequestTypesTop: this.inboundSessionRequestCounts.getTop(20),
      outboundMessageTypesTop: this.outboundMessageCounts.getTop(12),
      outboundSessionMessageTypesTop: this.outboundSessionMessageCounts.getTop(20),
      outboundAgentStreamTypesTop: this.outboundAgentStreamCounts.getTop(20),
      outboundAgentStreamAgentsTop: this.outboundAgentStreamByAgentCounts.getTop(20),
      outboundBinaryFrameTypesTop:
        this.outboundBinaryFrameCount > 0 ? [["binary", this.outboundBinaryFrameCount]] : [],
      bufferedAmount: this.computeBufferedAmountStats(),
      latency: this.computeLatencyStats(),
    };

    this.reset(now);
    return snapshot;
  }

  private recordOutboundAgentStreamMessage(
    payload: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"],
  ): void {
    const { agentId, event } = payload;
    const eventType =
      event.type === "timeline" ? getTimelineEventType(event.item.type) : event.type;
    this.outboundAgentStreamCounts.increment(eventType);
    this.outboundAgentStreamByAgentCounts.increment(agentId);
  }

  private recordBufferedAmount(bufferedAmount: number | undefined): void {
    if (typeof bufferedAmount !== "number") {
      return;
    }
    this.bufferedAmountSamples.record(bufferedAmount);
  }

  private computeLatencyStats(): WebSocketRuntimeMetricsSnapshot["latency"] {
    if (this.requestLatencies.size === 0) {
      return [];
    }

    const limit = TOP_LATENCY_LIMIT;
    if (this.requestLatencies.size <= limit) {
      const stats: WebSocketRuntimeMetricsSnapshot["latency"] = [];
      for (const [type, latencies] of this.requestLatencies) {
        if (latencies.count === 0) continue;
        stats.push(formatLatencyStat(type, latencies, Math.round(latencies.total)));
      }
      stats.sort((a, b) => b.totalMs - a.totalMs);
      return stats;
    }

    // Select top-K latency types by rounded totalMs (tie-breaking by insertion
    // order) before computing medians so non-top types avoid reservoir sorts.
    const top = new TopKMinHeap<[string, BoundedSampleReservoir]>(limit);
    let order = 0;
    for (const [type, latencies] of this.requestLatencies) {
      if (latencies.count > 0) {
        const totalMs = Math.round(latencies.total);
        if (top.shouldAccept(totalMs)) {
          top.offer([type, latencies], totalMs, order);
        }
      }
      order += 1;
    }

    return top.extractSorted(([type, latencies], totalMs) =>
      formatLatencyStat(type, latencies, totalMs),
    );
  }

  private computeBufferedAmountStats(): WebSocketRuntimeMetricsSnapshot["bufferedAmount"] {
    if (this.bufferedAmountSamples.count === 0) {
      return { p95: 0, max: 0 };
    }

    return {
      p95: this.bufferedAmountSamples.quantile(0.95),
      max: this.bufferedAmountSamples.max,
    };
  }

  private reset(windowStartedAt: number): void {
    resetRuntimeCounters(this.counters);
    this.inboundMessageCounts.clear();
    this.inboundSessionRequestCounts.clear();
    this.outboundMessageCounts.clear();
    this.outboundSessionMessageCounts.clear();
    this.outboundAgentStreamCounts.clear();
    this.outboundAgentStreamByAgentCounts.clear();
    this.outboundBinaryFrameCount = 0;
    this.bufferedAmountSamples.reset();
    this.requestLatencies.clear();
    this.lastLatencyType = "";
    this.lastLatencyReservoir = undefined;
    this.windowStartedAt = windowStartedAt;
  }
}

function formatLatencyStat(
  type: string,
  latencies: BoundedSampleReservoir,
  totalMs: number,
): WebSocketRuntimeMetricsSnapshot["latency"][number] {
  return {
    type,
    count: latencies.count,
    minMs: Math.round(latencies.min),
    maxMs: Math.round(latencies.max),
    p50Ms: Math.round(latencies.median()),
    totalMs,
  };
}

/**
 * Bounded min-heap of size `limit` for O(N log K) top-K selection.
 *
 * The root (index 0) holds the worst item currently in the top-K: smallest
 * score, and on a score tie, largest insertion order. Because items are
 * offered in ascending insertion order, any item with `score <= minScore` once
 * the heap is full can be rejected in O(1), matching ES2019+ stable descending
 * sort semantics exactly.
 */
class TopKMinHeap<T> {
  private readonly items: T[] = [];
  private readonly scores: Float64Array;
  private readonly orders: Uint32Array;
  private size = 0;
  private minScore = Number.NEGATIVE_INFINITY;

  constructor(private readonly limit: number) {
    this.scores = new Float64Array(limit);
    this.orders = new Uint32Array(limit);
  }

  shouldAccept(score: number): boolean {
    return this.size < this.limit || score > this.minScore;
  }

  offer(item: T, score: number, order: number): void {
    if (this.size < this.limit) {
      const index = this.size;
      this.size += 1;
      this.items[index] = item;
      this.scores[index] = score;
      this.orders[index] = order;
      this.siftUp(index);
      if (this.size === this.limit) {
        this.minScore = this.scores[0] ?? Number.NEGATIVE_INFINITY;
      }
      return;
    }

    if (score <= this.minScore) {
      return;
    }

    this.items[0] = item;
    this.scores[0] = score;
    this.orders[0] = order;
    this.siftDown(0);
    this.minScore = this.scores[0] ?? Number.NEGATIVE_INFINITY;
  }

  extractSorted<R>(mapResult: (item: T, score: number) => R): R[] {
    const indices: number[] = [];
    for (let i = 0; i < this.size; i += 1) {
      indices.push(i);
    }
    indices.sort(
      (a, b) =>
        (this.scores[b] ?? 0) - (this.scores[a] ?? 0) ||
        (this.orders[a] ?? 0) - (this.orders[b] ?? 0),
    );

    const result: R[] = [];
    for (let i = 0; i < indices.length; i += 1) {
      const idx = indices[i] ?? 0;
      const item = this.items[idx];
      if (item !== undefined) {
        result.push(mapResult(item, this.scores[idx] ?? 0));
      }
    }
    return result;
  }

  private isWorse(aIndex: number, bIndex: number): boolean {
    const scoreA = this.scores[aIndex] ?? 0;
    const scoreB = this.scores[bIndex] ?? 0;
    return (
      scoreA < scoreB ||
      (scoreA === scoreB && (this.orders[aIndex] ?? 0) > (this.orders[bIndex] ?? 0))
    );
  }

  private swap(aIndex: number, bIndex: number): void {
    const itemA = this.items[aIndex];
    const itemB = this.items[bIndex];
    if (itemA !== undefined && itemB !== undefined) {
      this.items[aIndex] = itemB;
      this.items[bIndex] = itemA;
    }
    const scoreA = this.scores[aIndex] ?? 0;
    this.scores[aIndex] = this.scores[bIndex] ?? 0;
    this.scores[bIndex] = scoreA;
    const orderA = this.orders[aIndex] ?? 0;
    this.orders[aIndex] = this.orders[bIndex] ?? 0;
    this.orders[bIndex] = orderA;
  }

  private siftUp(startIndex: number): void {
    let i = startIndex;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.isWorse(i, parent)) {
        break;
      }
      this.swap(i, parent);
      i = parent;
    }
  }

  private siftDown(startIndex: number): void {
    let i = startIndex;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= this.size) {
        break;
      }
      const right = left + 1;
      const worst = right < this.size && this.isWorse(right, left) ? right : left;
      if (!this.isWorse(worst, i)) {
        break;
      }
      this.swap(i, worst);
      i = worst;
    }
  }
}

function createRuntimeCounters(): WebSocketRuntimeCounters {
  return {
    connectedAwaitingHello: 0,
    helloResumed: 0,
    helloNew: 0,
    pendingDisconnected: 0,
    sessionDisconnectedWaitingReconnect: 0,
    sessionSocketDisconnectedAttached: 0,
    sessionCleanup: 0,
    validationFailed: 0,
    binaryBeforeHelloRejected: 0,
    pendingMessageRejectedBeforeHello: 0,
    missingConnectionForMessage: 0,
    unexpectedHelloOnActiveConnection: 0,
    relayExternalSocketAttached: 0,
    originRejected: 0,
    hostRejected: 0,
    applicationJsonRejected: 0,
    applicationBinaryRejected: 0,
  };
}

function resetRuntimeCounters(counters: WebSocketRuntimeCounters): void {
  counters.connectedAwaitingHello = 0;
  counters.helloResumed = 0;
  counters.helloNew = 0;
  counters.pendingDisconnected = 0;
  counters.sessionDisconnectedWaitingReconnect = 0;
  counters.sessionSocketDisconnectedAttached = 0;
  counters.sessionCleanup = 0;
  counters.validationFailed = 0;
  counters.binaryBeforeHelloRejected = 0;
  counters.pendingMessageRejectedBeforeHello = 0;
  counters.missingConnectionForMessage = 0;
  counters.unexpectedHelloOnActiveConnection = 0;
  counters.relayExternalSocketAttached = 0;
  counters.originRejected = 0;
  counters.hostRejected = 0;
  counters.applicationJsonRejected = 0;
  counters.applicationBinaryRejected = 0;
}

const TIMELINE_EVENT_TYPE_CACHE_MAX_SIZE = 256;
const timelineEventTypeCache = new Map<string, string>();
let lastTimelineItemType = "";
let lastTimelineEventType = "";

function getTimelineEventType(itemType: string): string {
  if (itemType === lastTimelineItemType && lastTimelineEventType !== "") {
    return lastTimelineEventType;
  }
  let cached = timelineEventTypeCache.get(itemType);
  if (cached === undefined) {
    cached = `timeline:${itemType}`;
    if (timelineEventTypeCache.size < TIMELINE_EVENT_TYPE_CACHE_MAX_SIZE) {
      timelineEventTypeCache.set(itemType, cached);
    }
  }
  lastTimelineItemType = itemType;
  lastTimelineEventType = cached;
  return cached;
}

interface CounterCell {
  value: number;
}

/**
 * String-keyed counter map backed by mutable cells plus a 1-slot last-key cache.
 *
 * - Consecutive increments on the same key hit the 1-slot cache with zero Map lookups.
 * - Steady-state increments on existing keys perform 1 Map.get and 0 Map.set calls.
 */
class CounterMap {
  private readonly map = new Map<string, CounterCell>();
  private lastKey = "";
  private lastCell: CounterCell | undefined;

  increment(key: string): void {
    const lastCell = this.lastCell;
    if (lastCell !== undefined && key === this.lastKey) {
      lastCell.value += 1;
      return;
    }
    let cell = this.map.get(key);
    if (cell === undefined) {
      cell = { value: 1 };
      this.map.set(key, cell);
    } else {
      cell.value += 1;
    }
    this.lastKey = key;
    this.lastCell = cell;
  }

  getTop(limit: number): Array<[string, number]> {
    if (limit <= 0 || this.map.size === 0) {
      return [];
    }
    if (this.map.size <= limit) {
      const entries: Array<[string, number]> = [];
      for (const [key, cell] of this.map) {
        entries.push([key, cell.value]);
      }
      entries.sort((a, b) => b[1] - a[1]);
      return entries;
    }

    const top = new TopKMinHeap<string>(limit);
    let order = 0;
    for (const [key, cell] of this.map) {
      const count = cell.value;
      if (top.shouldAccept(count)) {
        top.offer(key, count, order);
      }
      order += 1;
    }
    return top.extractSorted((key, count) => [key, count]);
  }

  clear(): void {
    this.map.clear();
    this.lastKey = "";
    this.lastCell = undefined;
  }
}

/**
 * In-place O(K) expected-time selection on `Float64Array[left..right]` using
 * median-of-3 pivot selection and Hoare 2-way partitioning (which splits
 * duplicate-heavy inputs evenly in O(K) instead of degrading to O(K^2)).
 */
function quickselect(arr: Float64Array, targetIndex: number, left: number, right: number): void {
  let lo = left;
  let hi = right;

  while (lo < hi) {
    const mid = (lo + hi) >>> 1;

    // Sort arr[lo], arr[mid], arr[hi] so arr[lo] <= pivot <= arr[hi].
    if (arr[mid] < arr[lo]) {
      const tmp = arr[lo];
      arr[lo] = arr[mid];
      arr[mid] = tmp;
    }
    if (arr[hi] < arr[lo]) {
      const tmp = arr[lo];
      arr[lo] = arr[hi];
      arr[hi] = tmp;
    }
    if (arr[hi] < arr[mid]) {
      const tmp = arr[mid];
      arr[mid] = arr[hi];
      arr[hi] = tmp;
    }

    // Ranges of length 2 or 3 are now completely sorted.
    if (hi - lo <= 2) {
      return;
    }

    const pivot = arr[mid];
    let i = lo;
    let j = hi;

    while (true) {
      do {
        i += 1;
      } while (arr[i] < pivot);
      do {
        j -= 1;
      } while (arr[j] > pivot);
      if (i >= j) {
        break;
      }
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }

    if (targetIndex <= j) {
      hi = j;
    } else {
      lo = j + 1;
    }
  }
}

export function getTopCounts(map: Map<string, number>, limit: number): Array<[string, number]> {
  if (limit <= 0 || map.size === 0) {
    return [];
  }
  if (map.size <= limit) {
    const entries = Array.from(map.entries());
    entries.sort((a, b) => b[1] - a[1]);
    return entries;
  }

  const top = new TopKMinHeap<string>(limit);
  let order = 0;
  for (const [key, count] of map) {
    if (top.shouldAccept(count)) {
      top.offer(key, count, order);
    }
    order += 1;
  }
  return top.extractSorted((key, count) => [key, count]);
}
