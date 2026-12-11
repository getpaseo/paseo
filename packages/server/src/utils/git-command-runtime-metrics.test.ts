import { describe, expect, test } from "vitest";
import {
  BoundedSampleReservoir,
  GitCommandRuntimeMetricsWindow,
  MAX_SAMPLE_RESERVOIR_CAPACITY,
  topCounts,
} from "./git-command-runtime-metrics.js";

function createMetricsWindow(concurrencyLimit = 2, maxProcessesPerSecond = 8) {
  let now = 1_000;
  return {
    metrics: new GitCommandRuntimeMetricsWindow(
      { concurrencyLimit, maxProcessesPerSecond },
      () => now,
    ),
    advance(ms: number) {
      now += ms;
    },
  };
}

function baselineSummarizeDurations(samples: number[]) {
  if (samples.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    count: sorted.length,
    p50Ms: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0),
    p95Ms: Math.round(sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0),
    maxMs: Math.round(sorted[sorted.length - 1] ?? 0),
  };
}

function baselineTopCounts(
  counts: ReadonlyMap<string, number>,
  limit = 12,
): Array<[string, number]> {
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit);
}

describe("GitCommandRuntimeMetricsWindow", () => {
  test("separates queue wait from execution time", () => {
    const { metrics, advance } = createMetricsWindow();
    const command = metrics.submit("status");
    advance(40);
    metrics.start(command);
    advance(15);
    metrics.finish(command, { success: true, timedOut: false });

    expect(metrics.snapshotAndReset()).toMatchObject({
      submitted: 1,
      started: 1,
      completed: 1,
      failed: 0,
      timedOut: 0,
      queueWaitMs: { count: 1, p50Ms: 40, p95Ms: 40, maxMs: 40 },
      executionMs: { count: 1, p50Ms: 15, p95Ms: 15, maxMs: 15 },
      operationsTop: [["status", 1]],
    });
  });

  test("reports live queue pressure across window resets", () => {
    const { metrics, advance } = createMetricsWindow(1);
    const active = metrics.submit("fetch", "background-fetch");
    metrics.start(active);
    const pending = metrics.submit("rev-parse", "workspace-refresh:watch");
    metrics.observeLimiter(1, 1);
    advance(25);

    expect(metrics.snapshotAndReset()).toMatchObject({
      concurrencyLimit: 1,
      maxProcessesPerSecond: 8,
      active: 1,
      pending: 1,
      peakActive: 1,
      peakPending: 1,
      oldestPendingMs: 25,
      submitted: 2,
      started: 1,
      provenanceTop: [
        ["background-fetch", 1],
        ["workspace-refresh:watch", 1],
      ],
      pendingProvenanceTop: [["workspace-refresh:watch", 1]],
      activeProvenanceTop: [["background-fetch", 1]],
    });

    advance(10);
    metrics.finish(active, { success: true, timedOut: false });
    metrics.start(pending);
    metrics.observeLimiter(1, 0);
    advance(5);
    metrics.finish(pending, { success: false, timedOut: true });

    expect(metrics.snapshotAndReset()).toMatchObject({
      active: 0,
      pending: 0,
      peakActive: 1,
      peakPending: 1,
      submitted: 0,
      started: 1,
      completed: 2,
      failed: 1,
      timedOut: 1,
      queueWaitMs: { count: 1, p50Ms: 35, p95Ms: 35, maxMs: 35 },
      provenanceTop: [],
      pendingProvenanceTop: [],
      activeProvenanceTop: [],
    });
  });

  test("preserves 100% exact quantiles at and below reservoir capacity", () => {
    for (const sampleCount of [1, 2, 17, 100, MAX_SAMPLE_RESERVOIR_CAPACITY]) {
      const { metrics, advance } = createMetricsWindow(4, 100);
      const waitSamples: number[] = [];
      const execSamples: number[] = [];
      let seed = 0x12345678 ^ sampleCount;

      for (let i = 0; i < sampleCount; i += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const waitMs = ((seed >>> 16) % 250) + (seed & 3) * 0.25;
        const execMs = ((seed >>> 8) % 500) + ((seed >>> 2) & 3) * 0.25;
        waitSamples.push(waitMs);
        execSamples.push(execMs);

        const cmd = metrics.submit(`op-${i % 20}`, `prov-${i % 15}`);
        advance(waitMs);
        metrics.start(cmd);
        advance(execMs);
        metrics.finish(cmd, { success: true, timedOut: false });
      }

      const snapshot = metrics.snapshotAndReset();
      expect(snapshot.queueWaitMs).toEqual(baselineSummarizeDurations(waitSamples));
      expect(snapshot.executionMs).toEqual(baselineSummarizeDurations(execSamples));
    }
  });

  test("bounds reservoir memory above 4,096 samples while tracking exact aggregates", () => {
    const reservoir = new BoundedSampleReservoir();
    const totalOps = 100_000;
    let expectedTotal = 0;
    let expectedMin = Number.POSITIVE_INFINITY;
    let expectedMax = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < totalOps; i += 1) {
      // Uniform 1..1000 plus a late outlier at the very end to verify exact max
      const value = i === totalOps - 1 ? 99_999 : (i % 1000) + 1;
      reservoir.record(value);
      expectedTotal += value;
      if (value < expectedMin) expectedMin = value;
      if (value > expectedMax) expectedMax = value;
    }

    expect(reservoir.count).toBe(totalOps);
    expect(reservoir.min).toBe(expectedMin);
    expect(reservoir.max).toBe(expectedMax);
    expect(reservoir.total).toBe(expectedTotal);

    const stats = reservoir.summarize();
    expect(stats.count).toBe(totalOps);
    expect(stats.maxMs).toBe(99_999);
    // Uniform 1..1000: true p50 is ~500, true p95 is ~950
    expect(stats.p50Ms).toBeGreaterThanOrEqual(460);
    expect(stats.p50Ms).toBeLessThanOrEqual(540);
    expect(stats.p95Ms).toBeGreaterThanOrEqual(920);
    expect(stats.p95Ms).toBeLessThanOrEqual(980);

    reservoir.reset();
    expect(reservoir.count).toBe(0);
    expect(reservoir.min).toBe(Number.POSITIVE_INFINITY);
    expect(reservoir.max).toBe(Number.NEGATIVE_INFINITY);
    expect(reservoir.total).toBe(0);
    expect(reservoir.summarize()).toEqual({ count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 });
  });

  test("handles 120,000 pendingCommands in snapshotAndReset without stack overflow", () => {
    const { metrics, advance } = createMetricsWindow(4, 100);
    const pendingCount = 120_000;

    // Oldest command submitted at t=1_000
    metrics.submit("status", "oldest-prov");
    advance(50);

    for (let i = 1; i < pendingCount; i += 1) {
      metrics.submit("diff", `prov-${i % 25}`);
    }
    advance(75);

    const snapshot = metrics.snapshotAndReset();
    expect(snapshot.pending).toBe(pendingCount);
    expect(snapshot.submitted).toBe(pendingCount);
    // Oldest pending command was queued 50 + 75 = 125ms ago
    expect(snapshot.oldestPendingMs).toBe(125);
    expect(snapshot.pendingProvenanceTop).toHaveLength(12);
    expect(snapshot.operationsTop).toEqual([
      ["diff", pendingCount - 1],
      ["status", 1],
    ]);
  });

  test("preserves exact top-12 localeCompare tie-breaking", () => {
    // All equal counts: purely decided by localeCompare
    const allTied = new Map<string, number>();
    const keys = [
      "zebra",
      "alpha",
      "mango",
      "beta",
      "delta",
      "charlie",
      "echo",
      "foxtrot",
      "golf",
      "hotel",
      "india",
      "juliet",
      "kilo",
      "lima",
      "november",
      "oscar",
    ];
    for (const key of keys) {
      allTied.set(key, 5);
    }
    expect(topCounts(allTied)).toEqual(baselineTopCounts(allTied));

    // High-cardinality map with frequent count ties at the top-12 boundary
    const randomized = new Map<string, number>();
    let seed = 0xabcdef01;
    for (let i = 0; i < 5_000; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      randomized.set(`op-${String(seed % 10_000).padStart(4, "0")}-${i}`, (seed % 20) + 1);
    }
    expect(topCounts(randomized)).toEqual(baselineTopCounts(randomized));
    expect(topCounts(randomized, 0)).toEqual([]);
    expect(topCounts(new Map())).toEqual([]);
  });

  test("clears per-window counters, reservoirs, and maps on snapshotAndReset", () => {
    const { metrics, advance } = createMetricsWindow(2, 10);
    for (let i = 0; i < 5_000; i += 1) {
      const cmd = metrics.submit(`op-${i % 30}`, `prov-${i % 30}`);
      advance(2);
      metrics.start(cmd);
      advance(3);
      metrics.finish(cmd, { success: i % 2 === 0, timedOut: i % 5 === 0 });
    }

    const first = metrics.snapshotAndReset();
    expect(first.submitted).toBe(5_000);
    expect(first.started).toBe(5_000);
    expect(first.completed).toBe(5_000);
    expect(first.failed).toBe(2_500);
    expect(first.timedOut).toBe(1_000);
    expect(first.queueWaitMs.count).toBe(5_000);
    expect(first.executionMs.count).toBe(5_000);
    expect(first.operationsTop).toHaveLength(12);
    expect(first.provenanceTop).toHaveLength(12);

    const second = metrics.snapshotAndReset();
    expect(second).toMatchObject({
      active: 0,
      pending: 0,
      peakActive: 0,
      peakPending: 0,
      oldestPendingMs: 0,
      submitted: 0,
      started: 0,
      completed: 0,
      failed: 0,
      timedOut: 0,
      queueWaitMs: { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 },
      executionMs: { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 },
      operationsTop: [],
      provenanceTop: [],
      pendingProvenanceTop: [],
      activeProvenanceTop: [],
    });
  });

  test("matches baseline snapshot exactly on a mixed workload below reservoir cap", () => {
    const { metrics, advance } = createMetricsWindow(4, 32);
    const opCounts = new Map<string, number>();
    const provCounts = new Map<string, number>();
    const waitSamples: number[] = [];
    const execSamples: number[] = [];

    let seed = 0x55aa55aa;
    for (let i = 0; i < 1_000; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const op = `git-${seed % 40}`;
      const prov = `source-${(seed >>> 8) % 35}`;
      opCounts.set(op, (opCounts.get(op) ?? 0) + 1);
      provCounts.set(prov, (provCounts.get(prov) ?? 0) + 1);

      const waitMs = (seed >>> 16) % 60;
      const execMs = (seed >>> 22) % 120;
      const cmd = metrics.submit(op, prov);
      advance(waitMs);
      metrics.start(cmd);
      waitSamples.push(waitMs);
      advance(execMs);
      metrics.finish(cmd, { success: (seed & 7) !== 0, timedOut: (seed & 31) === 0 });
      execSamples.push(execMs);
    }

    // Leave some pending and active commands in flight
    const pendingProvCounts = new Map<string, number>();
    const activeProvCounts = new Map<string, number>();
    for (let i = 0; i < 30; i += 1) {
      const prov = `pending-prov-${i % 18}`;
      opCounts.set("pending-op", (opCounts.get("pending-op") ?? 0) + 1);
      provCounts.set(prov, (provCounts.get(prov) ?? 0) + 1);
      pendingProvCounts.set(prov, (pendingProvCounts.get(prov) ?? 0) + 1);
      metrics.submit("pending-op", prov);
    }
    for (let i = 0; i < 20; i += 1) {
      const prov = `active-prov-${i % 16}`;
      opCounts.set("active-op", (opCounts.get("active-op") ?? 0) + 1);
      provCounts.set(prov, (provCounts.get(prov) ?? 0) + 1);
      activeProvCounts.set(prov, (activeProvCounts.get(prov) ?? 0) + 1);
      const cmd = metrics.submit("active-op", prov);
      metrics.start(cmd);
      waitSamples.push(0);
    }

    const snapshot = metrics.snapshotAndReset();
    expect(snapshot.queueWaitMs).toEqual(baselineSummarizeDurations(waitSamples));
    expect(snapshot.executionMs).toEqual(baselineSummarizeDurations(execSamples));
    expect(snapshot.operationsTop).toEqual(baselineTopCounts(opCounts));
    expect(snapshot.provenanceTop).toEqual(baselineTopCounts(provCounts));
    expect(snapshot.pendingProvenanceTop).toEqual(baselineTopCounts(pendingProvCounts));
    expect(snapshot.activeProvenanceTop).toEqual(baselineTopCounts(activeProvCounts));
  });

  test("tracks commands spanning an OS suspend gap and resets counts per window", () => {
    const { metrics, advance } = createMetricsWindow();
    const cmd = metrics.submit("status", "workspace-refresh");
    metrics.start(cmd);
    advance(61_000);
    metrics.finish(cmd, {
      success: true,
      timedOut: false,
      spannedSuspend: true,
      suspendGapMs: 60_000,
    });

    expect(metrics.snapshotAndReset()).toMatchObject({
      spannedSuspendCount: 1,
      maxSuspendGapMs: 60_000,
    });
    expect(metrics.snapshotAndReset()).toMatchObject({
      spannedSuspendCount: 0,
      maxSuspendGapMs: 0,
    });
  });
});
