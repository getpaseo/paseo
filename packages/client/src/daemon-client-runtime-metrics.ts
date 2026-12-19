import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

interface RuntimeMetricsLogger {
  info(obj: object, msg?: string): void;
}

export interface RuntimeMetricsHandlerTiming {
  count: number;
  totalMs: number;
  maxMs: number;
}

export interface RuntimeMetricsHandlerTimingSummary {
  type: string;
  count: number;
  totalMs: number;
  avgMs: number;
  maxMs: number;
}

interface RuntimeMetricsBucket {
  inboundMessageCounts: Map<string, number>;
  inboundMessageBytes: Map<string, number>;
  inboundMessageHandlerMs: Map<string, RuntimeMetricsHandlerTiming>;
  inboundAgentStreamCounts: Map<string, number>;
  inboundAgentStreamByAgentCounts: Map<string, number>;
  inboundBinaryFrameCounts: Map<string, number>;
  endedAt: number;
}

interface RuntimeMetricsContext {
  connectionPath: "direct" | "relay";
  serverId: string | null;
  getConnectionStatus: () => string;
}

interface RuntimeMetricsOptions {
  windowMs?: number;
}

const DEFAULT_ROLLING_WINDOW_MS = 60_000;
const BUCKET_COMPACT_MIN_HEAD = 32;

export class DaemonClientRuntimeMetrics {
  private readonly startedAt = Date.now();
  private readonly windowMs: number;
  private readonly buckets: Array<RuntimeMetricsBucket | undefined> = [];
  private bucketHead = 0;
  private inboundMessageCounts = new Map<string, number>();
  private inboundMessageBytes = new Map<string, number>();
  private inboundMessageHandlerMs = new Map<string, RuntimeMetricsHandlerTiming>();
  private inboundAgentStreamCounts = new Map<string, number>();
  private inboundAgentStreamByAgentCounts = new Map<string, number>();
  private inboundBinaryFrameCounts = new Map<string, number>();

  constructor(
    private readonly logger: RuntimeMetricsLogger,
    private readonly context: RuntimeMetricsContext,
    options?: RuntimeMetricsOptions,
  ) {
    this.windowMs =
      typeof options?.windowMs === "number" && options.windowMs > 0
        ? options.windowMs
        : DEFAULT_ROLLING_WINDOW_MS;
  }

  recordMessage(type: string, bytes: number, handlerMs: number): void {
    incrementCount(this.inboundMessageCounts, type, 1);
    incrementCount(this.inboundMessageBytes, type, bytes);
    incrementHandlerTiming(this.inboundMessageHandlerMs, type, handlerMs);
  }

  recordAgentStream(
    payload: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"],
  ): void {
    const { agentId, event } = payload;
    const eventType = event.type === "timeline" ? `timeline:${event.item.type}` : event.type;
    incrementCount(this.inboundAgentStreamCounts, eventType, 1);
    incrementCount(this.inboundAgentStreamByAgentCounts, agentId, 1);
  }

  recordBinaryFrame(kind: string, bytes: number, handlerMs: number): void {
    const binaryKey = `binary:${kind}`;
    incrementCount(this.inboundBinaryFrameCounts, kind, 1);
    incrementCount(this.inboundMessageBytes, binaryKey, bytes);
    incrementHandlerTiming(this.inboundMessageHandlerMs, binaryKey, handlerMs);
  }

  flush(options?: { final?: boolean }): void {
    const now = Date.now();
    const bucket = this.consumeCurrentBucket(now);
    if (bucket) {
      this.buckets.push(bucket);
    }
    this.pruneBuckets(now);

    const activeBucketCount = this.buckets.length - this.bucketHead;
    if (activeBucketCount === 0 && !options?.final) {
      return;
    }

    const aggregate = this.aggregateBuckets(now);

    this.logger.info(
      {
        windowMs: Math.min(this.windowMs, Math.max(0, now - this.startedAt)),
        rollingWindowMs: this.windowMs,
        bucketCount: activeBucketCount,
        final: Boolean(options?.final),
        connectionPath: this.context.connectionPath,
        serverId: this.context.serverId,
        connectionStatus: this.context.getConnectionStatus(),
        inboundMessageTypesTop: aggregate ? getTopCounts(aggregate.inboundMessageCounts, 20) : [],
        inboundMessageBytesTop: aggregate ? getTopCounts(aggregate.inboundMessageBytes, 20) : [],
        inboundAgentStreamTypesTop: aggregate
          ? getTopCounts(aggregate.inboundAgentStreamCounts, 20)
          : [],
        inboundAgentStreamAgentsTop: aggregate
          ? getTopCounts(aggregate.inboundAgentStreamByAgentCounts, 20)
          : [],
        inboundBinaryFrameTypesTop: aggregate
          ? getTopCounts(aggregate.inboundBinaryFrameCounts, 12)
          : [],
        handlerTimingTop: aggregate
          ? getTopHandlerTimings(aggregate.inboundMessageHandlerMs, 20)
          : [],
      },
      "ws_runtime_metrics_client",
    );
  }

  private consumeCurrentBucket(now: number): RuntimeMetricsBucket | null {
    const hasActivity =
      this.inboundMessageCounts.size > 0 || this.inboundBinaryFrameCounts.size > 0;
    if (!hasActivity) {
      return null;
    }

    const bucket: RuntimeMetricsBucket = {
      inboundMessageCounts: this.inboundMessageCounts,
      inboundMessageBytes: this.inboundMessageBytes,
      inboundMessageHandlerMs: this.inboundMessageHandlerMs,
      inboundAgentStreamCounts: this.inboundAgentStreamCounts,
      inboundAgentStreamByAgentCounts: this.inboundAgentStreamByAgentCounts,
      inboundBinaryFrameCounts: this.inboundBinaryFrameCounts,
      endedAt: now,
    };

    this.inboundMessageCounts = new Map();
    this.inboundMessageBytes = new Map();
    this.inboundMessageHandlerMs = new Map();
    this.inboundAgentStreamCounts = new Map();
    this.inboundAgentStreamByAgentCounts = new Map();
    this.inboundBinaryFrameCounts = new Map();
    return bucket;
  }

  private pruneBuckets(now: number): void {
    const cutoff = now - this.windowMs;
    const len = this.buckets.length;
    let head = this.bucketHead;
    while (head < len) {
      const bucket = this.buckets[head];
      if (!bucket || bucket.endedAt >= cutoff) {
        break;
      }
      this.buckets[head] = undefined;
      head += 1;
    }

    if (head === len) {
      this.buckets.length = 0;
      this.bucketHead = 0;
    } else if (head >= BUCKET_COMPACT_MIN_HEAD && head * 2 >= len) {
      this.buckets.splice(0, head);
      this.bucketHead = 0;
    } else {
      this.bucketHead = head;
    }
  }

  private aggregateBuckets(now: number): RuntimeMetricsBucket | null {
    const len = this.buckets.length;
    const activeCount = len - this.bucketHead;
    if (activeCount === 0) {
      return null;
    }
    if (activeCount === 1) {
      return this.buckets[this.bucketHead] ?? null;
    }

    const aggregate = createEmptyBucket(now);
    for (let i = this.bucketHead; i < len; i += 1) {
      const bucket = this.buckets[i];
      if (!bucket) {
        continue;
      }
      mergeCountMap(aggregate.inboundMessageCounts, bucket.inboundMessageCounts);
      mergeCountMap(aggregate.inboundMessageBytes, bucket.inboundMessageBytes);
      mergeHandlerTimingMap(aggregate.inboundMessageHandlerMs, bucket.inboundMessageHandlerMs);
      mergeCountMap(aggregate.inboundAgentStreamCounts, bucket.inboundAgentStreamCounts);
      mergeCountMap(
        aggregate.inboundAgentStreamByAgentCounts,
        bucket.inboundAgentStreamByAgentCounts,
      );
      mergeCountMap(aggregate.inboundBinaryFrameCounts, bucket.inboundBinaryFrameCounts);
    }
    return aggregate;
  }
}

function createEmptyBucket(endedAt: number): RuntimeMetricsBucket {
  return {
    inboundMessageCounts: new Map(),
    inboundMessageBytes: new Map(),
    inboundMessageHandlerMs: new Map(),
    inboundAgentStreamCounts: new Map(),
    inboundAgentStreamByAgentCounts: new Map(),
    inboundBinaryFrameCounts: new Map(),
    endedAt,
  };
}

function incrementCount(map: Map<string, number>, key: string, amount: number): void {
  map.set(key, (map.get(key) ?? 0) + amount);
}

function incrementHandlerTiming(
  map: Map<string, RuntimeMetricsHandlerTiming>,
  key: string,
  handlerMs: number,
): void {
  const existing = map.get(key);
  if (existing) {
    existing.count += 1;
    existing.totalMs += handlerMs;
    existing.maxMs = Math.max(existing.maxMs, handlerMs);
    return;
  }
  map.set(key, {
    count: 1,
    totalMs: handlerMs,
    maxMs: handlerMs,
  });
}

function mergeCountMap(target: Map<string, number>, source: Map<string, number>): void {
  for (const [key, value] of source) {
    incrementCount(target, key, value);
  }
}

function mergeHandlerTimingMap(
  target: Map<string, RuntimeMetricsHandlerTiming>,
  source: Map<string, RuntimeMetricsHandlerTiming>,
): void {
  for (const [key, value] of source) {
    const existing = target.get(key);
    if (existing) {
      existing.count += value.count;
      existing.totalMs += value.totalMs;
      existing.maxMs = Math.max(existing.maxMs, value.maxMs);
      continue;
    }
    target.set(key, {
      count: value.count,
      totalMs: value.totalMs,
      maxMs: value.maxMs,
    });
  }
}

class TopKMinHeap<T> {
  private readonly items: T[] = [];
  private readonly scores: Float64Array;
  private readonly orders: Uint32Array;
  private size = 0;
  private minScore = Number.POSITIVE_INFINITY;

  constructor(private readonly limit: number) {
    this.scores = new Float64Array(limit);
    this.orders = new Uint32Array(limit);
  }

  wouldAccept(score: number): boolean {
    return this.size < this.limit || score > this.minScore;
  }

  offer(item: T, score: number, order: number): void {
    if (this.size < this.limit) {
      this.siftUpInsert(item, score, order);
      if (this.size === this.limit) {
        this.minScore = this.scores[0];
      }
      return;
    }
    if (score <= this.minScore) {
      return;
    }
    this.siftDownReplaceRoot(item, score, order);
    this.minScore = this.scores[0];
  }

  extractSorted<R>(mapResult: (item: T, score: number) => R): R[] {
    const indices: number[] = [];
    for (let i = 0; i < this.size; i += 1) {
      indices.push(i);
    }
    indices.sort((a, b) => this.scores[b] - this.scores[a] || this.orders[a] - this.orders[b]);
    const result: R[] = [];
    for (const idx of indices) {
      result.push(mapResult(this.items[idx], this.scores[idx]));
    }
    return result;
  }

  private siftUpInsert(item: T, score: number, order: number): void {
    let i = this.size;
    this.size += 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      const parentScore = this.scores[parent];
      if (score > parentScore || (score === parentScore && order < this.orders[parent])) {
        break;
      }
      this.items[i] = this.items[parent];
      this.scores[i] = parentScore;
      this.orders[i] = this.orders[parent];
      i = parent;
    }
    this.items[i] = item;
    this.scores[i] = score;
    this.orders[i] = order;
  }

  private siftDownReplaceRoot(item: T, score: number, order: number): void {
    let i = 0;
    const limit = this.limit;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= limit) {
        break;
      }
      const right = left + 1;
      const worst = right < limit && this.isWorse(right, left) ? right : left;
      const worstScore = this.scores[worst];
      if (score < worstScore || (score === worstScore && order > this.orders[worst])) {
        break;
      }
      this.items[i] = this.items[worst];
      this.scores[i] = worstScore;
      this.orders[i] = this.orders[worst];
      i = worst;
    }
    this.items[i] = item;
    this.scores[i] = score;
    this.orders[i] = order;
  }

  private isWorse(a: number, b: number): boolean {
    const scoreA = this.scores[a];
    const scoreB = this.scores[b];
    return scoreA < scoreB || (scoreA === scoreB && this.orders[a] > this.orders[b]);
  }
}

export function getTopCounts(map: Map<string, number>, limit: number): Array<[string, number]> {
  if (limit <= 0 || map.size === 0) {
    return [];
  }
  if (map.size <= limit) {
    return [...map.entries()].sort((a, b) => b[1] - a[1]);
  }

  const top = new TopKMinHeap<string>(limit);
  let order = 0;
  for (const [key, score] of map) {
    top.offer(key, score, order);
    order += 1;
  }
  return top.extractSorted((key, score) => [key, score]);
}

export function getTopHandlerTimings(
  map: Map<string, RuntimeMetricsHandlerTiming>,
  limit: number,
): RuntimeMetricsHandlerTimingSummary[] {
  if (limit <= 0 || map.size === 0) {
    return [];
  }
  if (map.size <= limit) {
    const rows: RuntimeMetricsHandlerTimingSummary[] = [];
    for (const [type, value] of map) {
      rows.push({
        type,
        count: value.count,
        totalMs: Math.round(value.totalMs),
        avgMs: Math.round((value.totalMs / value.count) * 100) / 100,
        maxMs: Math.round(value.maxMs * 100) / 100,
      });
    }
    rows.sort((a, b) => b.totalMs - a.totalMs);
    return rows;
  }

  const top = new TopKMinHeap<[string, RuntimeMetricsHandlerTiming]>(limit);
  let order = 0;
  for (const [key, value] of map) {
    const score = Math.round(value.totalMs);
    if (top.wouldAccept(score)) {
      top.offer([key, value], score, order);
    }
    order += 1;
  }
  return top.extractSorted(([type, value], roundedTotalMs) => ({
    type,
    count: value.count,
    totalMs: roundedTotalMs,
    avgMs: Math.round((value.totalMs / value.count) * 100) / 100,
    maxMs: Math.round(value.maxMs * 100) / 100,
  }));
}
