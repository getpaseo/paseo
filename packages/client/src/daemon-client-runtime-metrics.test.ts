import { afterEach, describe, expect, test, vi } from "vitest";

import {
  DaemonClientRuntimeMetrics,
  getTopCounts,
  getTopHandlerTimings,
  type RuntimeMetricsHandlerTiming,
  type RuntimeMetricsHandlerTimingSummary,
} from "./daemon-client-runtime-metrics.js";

function baselineGetTopCounts(map: Map<string, number>, limit: number): Array<[string, number]> {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);
}

function baselineGetTopHandlerTimings(
  map: Map<string, RuntimeMetricsHandlerTiming>,
  limit: number,
): RuntimeMetricsHandlerTimingSummary[] {
  const rows = [...map.entries()].map(([type, value]) => ({
    type,
    count: value.count,
    totalMs: Math.round(value.totalMs),
    avgMs: Math.round((value.totalMs / value.count) * 100) / 100,
    maxMs: Math.round(value.maxMs * 100) / 100,
  }));
  rows.sort((a, b) => b.totalMs - a.totalMs);
  return rows.slice(0, limit);
}

class BaselineDaemonClientRuntimeMetrics {
  private readonly startedAt = Date.now();
  private readonly windowMs: number;
  private readonly buckets: Array<{
    inboundMessageCounts: Map<string, number>;
    inboundMessageBytes: Map<string, number>;
    inboundMessageHandlerMs: Map<string, RuntimeMetricsHandlerTiming>;
    inboundAgentStreamCounts: Map<string, number>;
    inboundAgentStreamByAgentCounts: Map<string, number>;
    inboundBinaryFrameCounts: Map<string, number>;
    endedAt: number;
  }> = [];
  private readonly inboundMessageCounts = new Map<string, number>();
  private readonly inboundMessageBytes = new Map<string, number>();
  private readonly inboundMessageHandlerMs = new Map<string, RuntimeMetricsHandlerTiming>();
  private readonly inboundAgentStreamCounts = new Map<string, number>();
  private readonly inboundAgentStreamByAgentCounts = new Map<string, number>();
  private readonly inboundBinaryFrameCounts = new Map<string, number>();

  constructor(
    private readonly logger: { info(obj: object, msg?: string): void },
    private readonly context: {
      connectionPath: "direct" | "relay";
      serverId: string | null;
      getConnectionStatus: () => string;
    },
    options?: { windowMs?: number },
  ) {
    this.windowMs =
      typeof options?.windowMs === "number" && options.windowMs > 0 ? options.windowMs : 60_000;
  }

  recordMessage(type: string, bytes: number, handlerMs: number): void {
    this.inboundMessageCounts.set(type, (this.inboundMessageCounts.get(type) ?? 0) + 1);
    this.inboundMessageBytes.set(type, (this.inboundMessageBytes.get(type) ?? 0) + bytes);
    const existing = this.inboundMessageHandlerMs.get(type);
    if (existing) {
      existing.count += 1;
      existing.totalMs += handlerMs;
      existing.maxMs = Math.max(existing.maxMs, handlerMs);
    } else {
      this.inboundMessageHandlerMs.set(type, { count: 1, totalMs: handlerMs, maxMs: handlerMs });
    }
  }

  recordAgentStream(payload: {
    agentId: string;
    event: { type: string; item?: { type: string } };
  }): void {
    const eventType =
      payload.event.type === "timeline" && payload.event.item
        ? `timeline:${payload.event.item.type}`
        : payload.event.type;
    this.inboundAgentStreamCounts.set(
      eventType,
      (this.inboundAgentStreamCounts.get(eventType) ?? 0) + 1,
    );
    this.inboundAgentStreamByAgentCounts.set(
      payload.agentId,
      (this.inboundAgentStreamByAgentCounts.get(payload.agentId) ?? 0) + 1,
    );
  }

  recordBinaryFrame(kind: string, bytes: number, handlerMs: number): void {
    this.inboundBinaryFrameCounts.set(kind, (this.inboundBinaryFrameCounts.get(kind) ?? 0) + 1);
    const key = `binary:${kind}`;
    this.inboundMessageBytes.set(key, (this.inboundMessageBytes.get(key) ?? 0) + bytes);
    const existing = this.inboundMessageHandlerMs.get(key);
    if (existing) {
      existing.count += 1;
      existing.totalMs += handlerMs;
      existing.maxMs = Math.max(existing.maxMs, handlerMs);
    } else {
      this.inboundMessageHandlerMs.set(key, { count: 1, totalMs: handlerMs, maxMs: handlerMs });
    }
  }

  flush(options?: { final?: boolean }): void {
    const now = Date.now();
    this.consumeCurrentBucket(now);

    const cutoff = now - this.windowMs;
    while (this.buckets.length > 0 && this.buckets[0].endedAt < cutoff) {
      this.buckets.shift();
    }

    const aggregate = this.aggregateBuckets();
    const hasActivity =
      aggregate.inboundMessageCounts.size > 0 || aggregate.inboundBinaryFrameCounts.size > 0;
    if (!hasActivity && !options?.final) {
      return;
    }

    this.logger.info(
      {
        windowMs: Math.min(this.windowMs, Math.max(0, now - this.startedAt)),
        rollingWindowMs: this.windowMs,
        bucketCount: this.buckets.length,
        final: Boolean(options?.final),
        connectionPath: this.context.connectionPath,
        serverId: this.context.serverId,
        connectionStatus: this.context.getConnectionStatus(),
        inboundMessageTypesTop: baselineGetTopCounts(aggregate.inboundMessageCounts, 20),
        inboundMessageBytesTop: baselineGetTopCounts(aggregate.inboundMessageBytes, 20),
        inboundAgentStreamTypesTop: baselineGetTopCounts(aggregate.inboundAgentStreamCounts, 20),
        inboundAgentStreamAgentsTop: baselineGetTopCounts(
          aggregate.inboundAgentStreamByAgentCounts,
          20,
        ),
        inboundBinaryFrameTypesTop: baselineGetTopCounts(aggregate.inboundBinaryFrameCounts, 12),
        handlerTimingTop: baselineGetTopHandlerTimings(aggregate.inboundMessageHandlerMs, 20),
      },
      "ws_runtime_metrics_client",
    );
  }

  private consumeCurrentBucket(now: number): void {
    if (this.inboundMessageCounts.size === 0 && this.inboundBinaryFrameCounts.size === 0) {
      return;
    }
    this.buckets.push({
      inboundMessageCounts: new Map(this.inboundMessageCounts),
      inboundMessageBytes: new Map(this.inboundMessageBytes),
      inboundMessageHandlerMs: new Map(
        [...this.inboundMessageHandlerMs.entries()].map(([k, v]) => [
          k,
          { count: v.count, totalMs: v.totalMs, maxMs: v.maxMs },
        ]),
      ),
      inboundAgentStreamCounts: new Map(this.inboundAgentStreamCounts),
      inboundAgentStreamByAgentCounts: new Map(this.inboundAgentStreamByAgentCounts),
      inboundBinaryFrameCounts: new Map(this.inboundBinaryFrameCounts),
      endedAt: now,
    });
    this.inboundMessageCounts.clear();
    this.inboundMessageBytes.clear();
    this.inboundMessageHandlerMs.clear();
    this.inboundAgentStreamCounts.clear();
    this.inboundAgentStreamByAgentCounts.clear();
    this.inboundBinaryFrameCounts.clear();
  }

  private aggregateBuckets() {
    const aggregate = {
      inboundMessageCounts: new Map<string, number>(),
      inboundMessageBytes: new Map<string, number>(),
      inboundMessageHandlerMs: new Map<string, RuntimeMetricsHandlerTiming>(),
      inboundAgentStreamCounts: new Map<string, number>(),
      inboundAgentStreamByAgentCounts: new Map<string, number>(),
      inboundBinaryFrameCounts: new Map<string, number>(),
    };
    for (const bucket of this.buckets) {
      mergeBaselineCounts(aggregate.inboundMessageCounts, bucket.inboundMessageCounts);
      mergeBaselineCounts(aggregate.inboundMessageBytes, bucket.inboundMessageBytes);
      mergeBaselineTimings(aggregate.inboundMessageHandlerMs, bucket.inboundMessageHandlerMs);
      mergeBaselineCounts(aggregate.inboundAgentStreamCounts, bucket.inboundAgentStreamCounts);
      mergeBaselineCounts(
        aggregate.inboundAgentStreamByAgentCounts,
        bucket.inboundAgentStreamByAgentCounts,
      );
      mergeBaselineCounts(aggregate.inboundBinaryFrameCounts, bucket.inboundBinaryFrameCounts);
    }
    return aggregate;
  }
}

function mergeBaselineCounts(target: Map<string, number>, source: Map<string, number>): void {
  for (const [k, v] of source) {
    target.set(k, (target.get(k) ?? 0) + v);
  }
}

function mergeBaselineTimings(
  target: Map<string, RuntimeMetricsHandlerTiming>,
  source: Map<string, RuntimeMetricsHandlerTiming>,
): void {
  for (const [k, v] of source) {
    const existing = target.get(k);
    if (existing) {
      existing.count += v.count;
      existing.totalMs += v.totalMs;
      existing.maxMs = Math.max(existing.maxMs, v.maxMs);
    } else {
      target.set(k, { count: v.count, totalMs: v.totalMs, maxMs: v.maxMs });
    }
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("getTopCounts", () => {
  test("handles empty map, zero/negative limit, and sizes <= limit", () => {
    const empty = new Map<string, number>();
    expect(getTopCounts(empty, 10)).toEqual([]);

    const small = new Map<string, number>([
      ["a", 5],
      ["b", 10],
      ["c", 5],
    ]);
    expect(getTopCounts(small, 0)).toEqual([]);
    expect(getTopCounts(small, -3)).toEqual([]);
    expect(getTopCounts(small, 3)).toEqual(baselineGetTopCounts(small, 3));
    expect(getTopCounts(small, 10)).toEqual(baselineGetTopCounts(small, 10));
  });

  test("preserves insertion-order tie-breaking across cutoff", () => {
    const map = new Map<string, number>();
    for (let i = 0; i < 50; i += 1) {
      map.set(`k-${i}`, i % 5 === 0 ? 10 : 5);
    }
    expect(getTopCounts(map, 5)).toEqual(baselineGetTopCounts(map, 5));
    expect(getTopCounts(map, 12)).toEqual(baselineGetTopCounts(map, 12));
    expect(getTopCounts(map, 20)).toEqual(baselineGetTopCounts(map, 20));
  });

  test("matches baseline on ascending, descending, equal, and pseudo-random inputs", () => {
    const ascending = new Map<string, number>();
    const descending = new Map<string, number>();
    const allEqual = new Map<string, number>();
    const random = new Map<string, number>();

    let seed = 0x12345678;
    for (let i = 0; i < 500; i += 1) {
      ascending.set(`asc-${i}`, i + 1);
      descending.set(`desc-${i}`, 500 - i);
      allEqual.set(`eq-${i}`, 42);
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      random.set(`rnd-${i}`, seed % 25);
    }

    for (const limit of [1, 5, 12, 20, 50]) {
      expect(getTopCounts(ascending, limit)).toEqual(baselineGetTopCounts(ascending, limit));
      expect(getTopCounts(descending, limit)).toEqual(baselineGetTopCounts(descending, limit));
      expect(getTopCounts(allEqual, limit)).toEqual(baselineGetTopCounts(allEqual, limit));
      expect(getTopCounts(random, limit)).toEqual(baselineGetTopCounts(random, limit));
    }
  });
});

describe("getTopHandlerTimings", () => {
  test("handles empty map, zero limit, and sizes <= limit", () => {
    const empty = new Map<string, RuntimeMetricsHandlerTiming>();
    expect(getTopHandlerTimings(empty, 20)).toEqual([]);

    const small = new Map<string, RuntimeMetricsHandlerTiming>([
      ["a", { count: 2, totalMs: 10.4, maxMs: 7.126 }],
      ["b", { count: 1, totalMs: 25.6, maxMs: 25.6 }],
    ]);
    expect(getTopHandlerTimings(small, 0)).toEqual([]);
    expect(getTopHandlerTimings(small, 5)).toEqual(baselineGetTopHandlerTimings(small, 5));
  });

  test("preserves exact tie-breaking on rounded totalMs", () => {
    const map = new Map<string, RuntimeMetricsHandlerTiming>();
    // Values 10.1, 10.2, 10.3, 10.4 all round to 10; insertion order must be preserved!
    for (let i = 0; i < 40; i += 1) {
      const fractional = (i % 4) * 0.1 + 0.1;
      map.set(`h-${i}`, {
        count: (i % 5) + 1,
        totalMs: 10 + fractional,
        maxMs: 5 + fractional,
      });
    }
    expect(getTopHandlerTimings(map, 10)).toEqual(baselineGetTopHandlerTimings(map, 10));
    expect(getTopHandlerTimings(map, 20)).toEqual(baselineGetTopHandlerTimings(map, 20));
  });

  test("matches baseline on pseudo-random handler timings", () => {
    const map = new Map<string, RuntimeMetricsHandlerTiming>();
    let seed = 0xdeadbeef;
    for (let i = 0; i < 600; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const count = (seed % 10) + 1;
      const totalMs = ((seed >>> 8) % 200) + ((seed >>> 20) % 100) / 100;
      const maxMs = totalMs / count + ((seed >>> 16) % 50) / 10;
      map.set(`msg-${i}`, { count, totalMs, maxMs });
    }

    for (const limit of [1, 7, 20, 50]) {
      expect(getTopHandlerTimings(map, limit)).toEqual(baselineGetTopHandlerTimings(map, limit));
    }
  });
});

describe("DaemonClientRuntimeMetrics", () => {
  test("isolates consumed buckets from subsequent writes on the same keys", () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const logs: Array<Record<string, unknown>> = [];
    const metrics = new DaemonClientRuntimeMetrics(
      { info: (obj) => logs.push(obj as Record<string, unknown>) },
      { connectionPath: "direct", serverId: "srv-1", getConnectionStatus: () => "connected" },
      { windowMs: 10_000 },
    );

    // Bucket 1 at t = 2_000
    now = 2_000;
    metrics.recordMessage("ping", 100, 5);
    metrics.recordBinaryFrame("terminal", 256, 2);
    metrics.flush();

    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      bucketCount: 1,
      inboundMessageTypesTop: [["ping", 1]],
      inboundMessageBytesTop: [
        ["binary:terminal", 256],
        ["ping", 100],
      ],
      inboundBinaryFrameTypesTop: [["terminal", 1]],
      handlerTimingTop: [
        { type: "ping", count: 1, totalMs: 5, avgMs: 5, maxMs: 5 },
        { type: "binary:terminal", count: 1, totalMs: 2, avgMs: 2, maxMs: 2 },
      ],
    });

    // Bucket 2 at t = 8_000 writes to the exact same keys
    now = 8_000;
    metrics.recordMessage("ping", 400, 15);
    metrics.recordMessage("ping", 500, 25);
    metrics.flush();

    expect(logs).toHaveLength(2);
    expect(logs[1]).toMatchObject({
      bucketCount: 2,
      inboundMessageTypesTop: [["ping", 3]],
      inboundMessageBytesTop: [
        ["ping", 1000],
        ["binary:terminal", 256],
      ],
      handlerTimingTop: [
        { type: "ping", count: 3, totalMs: 45, avgMs: 15, maxMs: 25 },
        { type: "binary:terminal", count: 1, totalMs: 2, avgMs: 2, maxMs: 2 },
      ],
    });

    // Advance past Bucket 1 expiry (cutoff = 13_000 - 10_000 = 3_000 > 2_000)
    // Only Bucket 2 should remain, proving Bucket 2 was isolated from Bucket 1 and vice versa.
    now = 13_000;
    metrics.flush();

    expect(logs).toHaveLength(3);
    expect(logs[2]).toMatchObject({
      bucketCount: 1,
      inboundMessageTypesTop: [["ping", 2]],
      inboundMessageBytesTop: [["ping", 900]],
      inboundBinaryFrameTypesTop: [],
      handlerTimingTop: [{ type: "ping", count: 2, totalMs: 40, avgMs: 20, maxMs: 25 }],
    });
  });

  test("handles idle flushes, final flushes, and agent-stream-only activity identically", () => {
    let now = 5_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const logs: Array<Record<string, unknown>> = [];
    const metrics = new DaemonClientRuntimeMetrics(
      { info: (obj) => logs.push(obj as Record<string, unknown>) },
      { connectionPath: "relay", serverId: null, getConnectionStatus: () => "disconnected" },
      { windowMs: 10_000 },
    );

    metrics.flush();
    expect(logs).toHaveLength(0);

    metrics.recordAgentStream({
      agentId: "agent-1",
      event: { type: "turn_started" },
    } as Parameters<DaemonClientRuntimeMetrics["recordAgentStream"]>[0]);
    metrics.flush();
    expect(logs).toHaveLength(0);

    now = 7_500;
    metrics.flush({ final: true });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual({
      windowMs: 2_500,
      rollingWindowMs: 10_000,
      bucketCount: 0,
      final: true,
      connectionPath: "relay",
      serverId: null,
      connectionStatus: "disconnected",
      inboundMessageTypesTop: [],
      inboundMessageBytesTop: [],
      inboundAgentStreamTypesTop: [],
      inboundAgentStreamAgentsTop: [],
      inboundBinaryFrameTypesTop: [],
      handlerTimingTop: [],
    });
  });

  test("prunes and compacts buckets accurately over sustained sliding-window churn", () => {
    let now = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    const baseLogs: Array<{ obj: object; msg?: string }> = [];
    const optLogs: Array<{ obj: object; msg?: string }> = [];

    const context = {
      connectionPath: "direct" as const,
      serverId: "srv-churn",
      getConnectionStatus: () => "connected",
    };

    const baseline = new BaselineDaemonClientRuntimeMetrics(
      { info: (obj, msg) => baseLogs.push({ obj, msg }) },
      context,
      { windowMs: 5_000 },
    );
    const optimized = new DaemonClientRuntimeMetrics(
      { info: (obj, msg) => optLogs.push({ obj, msg }) },
      context,
      { windowMs: 5_000 },
    );

    let seed = 0xabcdef01;
    // 120 flushes at 1s intervals with 5s window -> exercises head advance, compaction (>= 32), and full drain
    for (let step = 0; step < 120; step += 1) {
      now += 1_000;
      if (step >= 80 && step < 90) {
        // 10s idle gap -> triggers full bucket drain (head === len)
        baseline.flush();
        optimized.flush();
        continue;
      }

      for (let i = 0; i < 35; i += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const type = `msg-${seed % 30}`;
        const bytes = (seed >>> 8) % 2048;
        const handlerMs = ((seed >>> 16) % 50) + ((seed >>> 24) % 10) * 0.1;
        baseline.recordMessage(type, bytes, handlerMs);
        optimized.recordMessage(type, bytes, handlerMs);

        if (i % 3 === 0) {
          const eventPayload =
            i % 6 === 0
              ? {
                  agentId: `agent-${seed % 40}`,
                  event: { type: "timeline", item: { type: "text" } },
                }
              : { agentId: `agent-${seed % 40}`, event: { type: "turn_completed" } };
          baseline.recordAgentStream(eventPayload);
          optimized.recordAgentStream(
            eventPayload as Parameters<DaemonClientRuntimeMetrics["recordAgentStream"]>[0],
          );
        }

        if (i % 7 === 0) {
          const kind = `bin-${seed % 15}`;
          baseline.recordBinaryFrame(kind, bytes, handlerMs);
          optimized.recordBinaryFrame(kind, bytes, handlerMs);
        }
      }

      baseline.flush(step === 119 ? { final: true } : undefined);
      optimized.flush(step === 119 ? { final: true } : undefined);
    }

    expect(optLogs).toEqual(baseLogs);
    expect(optLogs.length).toBeGreaterThan(100);
  });
});
