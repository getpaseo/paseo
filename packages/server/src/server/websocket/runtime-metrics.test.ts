import { describe, expect, it } from "vitest";
import type { SessionOutboundMessage, WSOutboundMessage } from "../messages.js";
import { wrapSessionMessage } from "../messages.js";
import { getTopCounts, WebSocketRuntimeMetricsWindow } from "./runtime-metrics.js";

function createMetricsWindow(): {
  metrics: WebSocketRuntimeMetricsWindow;
  advanceClock(ms: number): void;
} {
  let now = 1_000;
  return {
    metrics: new WebSocketRuntimeMetricsWindow(() => now),
    advanceClock(ms: number) {
      now += ms;
    },
  };
}

function agentStreamMessage(params: {
  agentId: string;
  event: Extract<SessionOutboundMessage, { type: "agent_stream" }>["payload"]["event"];
}): WSOutboundMessage {
  return wrapSessionMessage({
    type: "agent_stream",
    payload: {
      agentId: params.agentId,
      event: params.event,
      timestamp: "2026-04-17T00:00:00.000Z",
    },
  });
}

describe("WebSocketRuntimeMetricsWindow", () => {
  it("records outbound message type counts in the runtime metrics window", () => {
    const { metrics } = createMetricsWindow();

    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "turn_completed",
          provider: "codex",
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      wrapSessionMessage({
        type: "status",
        payload: {
          status: "ok",
          message: "ready",
        },
      }),
      0,
    );
    metrics.recordOutboundMessage({ type: "pong" }, 0);

    const snapshot = metrics.snapshotAndReset();

    expect(snapshot.outboundMessageTypesTop).toEqual([
      ["session_message", 2],
      ["pong", 1],
    ]);
    expect(snapshot.outboundSessionMessageTypesTop).toEqual([
      ["agent_stream", 1],
      ["status", 1],
    ]);
  });

  it("records agent_stream subtypes and top agents", () => {
    const { metrics } = createMetricsWindow();

    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", text: "hello" },
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "reasoning", text: "thinking" },
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "turn_completed",
          provider: "codex",
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-2",
        event: {
          type: "timeline",
          provider: "codex",
          item: { type: "assistant_message", text: "there" },
        },
      }),
      0,
    );

    const snapshot = metrics.snapshotAndReset();

    expect(snapshot.outboundAgentStreamTypesTop).toEqual([
      ["timeline:assistant_message", 2],
      ["timeline:reasoning", 1],
      ["turn_completed", 1],
    ]);
    expect(snapshot.outboundAgentStreamAgentsTop).toEqual([
      ["agent-1", 3],
      ["agent-2", 1],
    ]);
  });

  it("records bufferedAmount p95 and max from samples taken after send", () => {
    const { metrics } = createMetricsWindow();

    metrics.recordOutboundMessage(
      agentStreamMessage({
        agentId: "agent-1",
        event: {
          type: "turn_completed",
          provider: "codex",
        },
      }),
      0,
    );
    metrics.recordOutboundMessage(
      wrapSessionMessage({
        type: "status",
        payload: { status: "ok" },
      }),
      10,
    );
    metrics.recordOutboundMessage({ type: "pong" }, 50);
    metrics.recordOutboundBinaryFrame(100);

    const snapshot = metrics.snapshotAndReset();

    expect(snapshot.bufferedAmount).toEqual({
      p95: 100,
      max: 100,
    });
  });

  it("counts binary frames without decoding", () => {
    const { metrics } = createMetricsWindow();

    metrics.recordOutboundBinaryFrame(24);

    const snapshot = metrics.snapshotAndReset();
    expect(snapshot.outboundBinaryFrameTypesTop).toEqual([["binary", 1]]);
  });

  it("resets the runtime window after producing a snapshot", () => {
    const { metrics, advanceClock } = createMetricsWindow();
    metrics.incrementCounter("helloNew");
    metrics.recordInboundMessage("session");
    metrics.recordInboundSessionRequest("send");
    metrics.recordRequestLatency("send", 12.4);
    advanceClock(250);

    const firstSnapshot = metrics.snapshotAndReset();
    const secondSnapshot = metrics.snapshotAndReset();

    expect(firstSnapshot.windowMs).toBe(250);
    expect(firstSnapshot.counters.helloNew).toBe(1);
    expect(firstSnapshot.inboundMessageTypesTop).toEqual([["session", 1]]);
    expect(firstSnapshot.inboundSessionRequestTypesTop).toEqual([["send", 1]]);
    expect(firstSnapshot.latency).toEqual([
      {
        type: "send",
        count: 1,
        minMs: 12,
        maxMs: 12,
        p50Ms: 12,
        totalMs: 12,
      },
    ]);
    expect(secondSnapshot.windowMs).toBe(0);
    expect(secondSnapshot.counters.helloNew).toBe(0);
    expect(secondSnapshot.inboundMessageTypesTop).toEqual([]);
    expect(secondSnapshot.inboundSessionRequestTypesTop).toEqual([]);
    expect(secondSnapshot.latency).toEqual([]);
  });

  it("matches exact small-sample bufferedAmount p95/max and latency stats up to reservoir cap", () => {
    const { metrics } = createMetricsWindow();

    // Unsorted bufferedAmount values
    const bufferedValues = [
      500, 10, 200, 1000, 50, 300, 75, 900, 25, 400, 600, 800, 150, 5, 950, 120, 350, 700, 850, 45,
    ];
    for (const value of bufferedValues) {
      metrics.recordOutboundBinaryFrame(value);
    }

    // Unsorted fractional latency values
    const latencyValues = [42.7, 1.2, 15.8, 100.4, 7.6, 23.1, 3.9, 64.5];
    for (const value of latencyValues) {
      metrics.recordRequestLatency("rpc_call", value);
    }

    const snapshot = metrics.snapshotAndReset();

    const sortedBuffered = [...bufferedValues].sort((a, b) => a - b);
    const expectedP95 = sortedBuffered[Math.ceil(sortedBuffered.length * 0.95) - 1];
    const expectedMax = sortedBuffered[sortedBuffered.length - 1];
    expect(snapshot.bufferedAmount).toEqual({
      p95: expectedP95,
      max: expectedMax,
    });

    const sortedLatency = [...latencyValues].sort((a, b) => a - b);
    expect(snapshot.latency).toEqual([
      {
        type: "rpc_call",
        count: sortedLatency.length,
        minMs: Math.round(sortedLatency[0]!),
        maxMs: Math.round(sortedLatency[sortedLatency.length - 1]!),
        p50Ms: Math.round(sortedLatency[Math.floor(sortedLatency.length / 2)]!),
        totalMs: Math.round(sortedLatency.reduce((sum, v) => sum + v, 0)),
      },
    ]);
  });

  it("tracks exact aggregates and accurate quantiles under high volume above reservoir cap", () => {
    const { metrics } = createMetricsWindow();
    const totalSamples = 200_000;

    // Uniform values 1..1000 repeated 200 times, plus one extreme outlier
    let expectedLatencyTotal = 0;
    for (let i = 0; i < totalSamples; i += 1) {
      const value = (i % 1000) + 1;
      metrics.recordOutboundBinaryFrame(value);
      metrics.recordRequestLatency("stream_req", value);
      expectedLatencyTotal += value;
    }
    // Add one high outlier at the end to verify exact max is preserved even if not sampled
    metrics.recordOutboundBinaryFrame(999_999);
    metrics.recordRequestLatency("stream_req", 999_999);
    expectedLatencyTotal += 999_999;

    const snapshot = metrics.snapshotAndReset();

    expect(snapshot.outboundBinaryFrameTypesTop).toEqual([["binary", totalSamples + 1]]);
    expect(snapshot.bufferedAmount.max).toBe(999_999);
    // True p95 of uniform 1..1000 is 950; reservoir of 4096 should be well within +/- 25
    expect(snapshot.bufferedAmount.p95).not.toBeNull();
    expect(snapshot.bufferedAmount.p95!).toBeGreaterThanOrEqual(925);
    expect(snapshot.bufferedAmount.p95!).toBeLessThanOrEqual(975);

    expect(snapshot.latency).toHaveLength(1);
    const stat = snapshot.latency[0]!;
    expect(stat.type).toBe("stream_req");
    expect(stat.count).toBe(totalSamples + 1);
    expect(stat.minMs).toBe(1);
    expect(stat.maxMs).toBe(999_999);
    expect(stat.totalMs).toBe(expectedLatencyTotal);
    // True p50 of uniform 1..1000 is 500; reservoir of 4096 should be well within +/- 30
    expect(stat.p50Ms).toBeGreaterThanOrEqual(470);
    expect(stat.p50Ms).toBeLessThanOrEqual(530);

    // After reset, small-sample exactness must be fully restored
    metrics.recordOutboundBinaryFrame(10);
    metrics.recordOutboundBinaryFrame(20);
    metrics.recordOutboundBinaryFrame(30);
    metrics.recordRequestLatency("after_reset", 5);
    metrics.recordRequestLatency("after_reset", 15);
    const nextSnapshot = metrics.snapshotAndReset();
    expect(nextSnapshot.bufferedAmount).toEqual({ p95: 30, max: 30 });
    expect(nextSnapshot.latency).toEqual([
      {
        type: "after_reset",
        count: 2,
        minMs: 5,
        maxMs: 15,
        p50Ms: 15,
        totalMs: 20,
      },
    ]);
  });

  it("ignores undefined bufferedAmount and clamps negative windowMs to 0", () => {
    let now = 5_000;
    const metrics = new WebSocketRuntimeMetricsWindow(() => now);
    metrics.recordOutboundMessage({ type: "pong" }, undefined);
    metrics.recordOutboundBinaryFrame(undefined);
    now = 4_000;

    const snapshot = metrics.snapshotAndReset();
    expect(snapshot.windowMs).toBe(0);
    expect(snapshot.bufferedAmount).toEqual({ p95: 0, max: 0 });
    expect(snapshot.outboundMessageTypesTop).toEqual([["pong", 1]]);
    expect(snapshot.outboundBinaryFrameTypesTop).toEqual([["binary", 1]]);
  });

  it("selects top-15 latency types by totalMs with exact insertion-order tie-breaking", () => {
    const { metrics } = createMetricsWindow();
    const expected: Array<{
      type: string;
      count: number;
      minMs: number;
      maxMs: number;
      p50Ms: number;
      totalMs: number;
    }> = [];

    for (let i = 0; i < 40; i += 1) {
      const type = `req-${i}`;
      // Create intentional ties across groups of 4
      const duration = (Math.floor(i / 4) % 5) * 10 + 5;
      metrics.recordRequestLatency(type, duration);
      metrics.recordRequestLatency(type, duration + 2);
      const totalMs = Math.round(duration + duration + 2);
      expected.push({
        type,
        count: 2,
        minMs: duration,
        maxMs: duration + 2,
        p50Ms: duration + 2,
        totalMs,
      });
    }

    expected.sort((a, b) => b.totalMs - a.totalMs);
    const snapshot = metrics.snapshotAndReset();
    expect(snapshot.latency).toEqual(expected.slice(0, 15));
  });

  it("matches exact sorted quantile and median across small, sorted, reverse, and duplicate-heavy inputs", () => {
    const { metrics } = createMetricsWindow();

    // Exact parity across all lengths 1..32 (odd, even, small, boundary)
    let seed = 0x51a7f00d;
    for (let len = 1; len <= 32; len += 1) {
      const values: number[] = [];
      for (let i = 0; i < len; i += 1) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const v = (seed >>> 16) % 100;
        values.push(v);
        metrics.recordOutboundBinaryFrame(v);
        metrics.recordRequestLatency("exact", v);
      }
      const sorted = [...values].sort((a, b) => a - b);
      const snap = metrics.snapshotAndReset();
      expect(snap.bufferedAmount.p95).toBe(sorted[Math.ceil(len * 0.95) - 1]);
      expect(snap.bufferedAmount.max).toBe(sorted[len - 1]);
      expect(snap.latency[0]?.p50Ms).toBe(sorted[Math.floor(len / 2)]);
    }

    // Pathological quickselect distributions at full reservoir capacity (4096):
    // all-equal, ascending, descending, and 3-value duplicate-heavy
    const patterns: number[][] = [
      Array.from({ length: 4096 }, () => 42),
      Array.from({ length: 4096 }, (_, i) => i),
      Array.from({ length: 4096 }, (_, i) => 4095 - i),
      Array.from({ length: 4096 }, (_, i) => (i % 3) * 100),
    ];
    for (const values of patterns) {
      for (const v of values) {
        metrics.recordOutboundBinaryFrame(v);
        metrics.recordRequestLatency("pattern", v);
      }
      const sorted = [...values].sort((a, b) => a - b);
      const snap = metrics.snapshotAndReset();
      expect(snap.bufferedAmount.p95).toBe(sorted[Math.ceil(values.length * 0.95) - 1]);
      expect(snap.latency[0]?.p50Ms).toBe(sorted[Math.floor(values.length / 2)]);
    }
  });

  it("handles >256 distinct timeline item types accurately with bounded string caching", () => {
    const { metrics } = createMetricsWindow();
    for (let i = 0; i < 300; i += 1) {
      const itemType = `custom_type_${i}`;
      const repeats = i === 299 ? 5 : 1;
      for (let r = 0; r < repeats; r += 1) {
        metrics.recordOutboundMessage(
          agentStreamMessage({
            agentId: "agent-1",
            event: {
              type: "timeline",
              provider: "codex",
              item: { type: itemType, text: "x" } as never,
            },
          }),
          0,
        );
      }
    }

    const snap = metrics.snapshotAndReset();
    expect(snap.outboundAgentStreamTypesTop[0]).toEqual(["timeline:custom_type_299", 5]);
    expect(snap.outboundAgentStreamTypesTop).toHaveLength(20);
    expect(snap.outboundAgentStreamAgentsTop).toEqual([["agent-1", 304]]);
  });
});

describe("getTopCounts", () => {
  const baselineTopCounts = (map: Map<string, number>, limit: number): Array<[string, number]> =>
    [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit);

  it("handles empty maps, zero/negative limits, and maps smaller than limit", () => {
    expect(getTopCounts(new Map(), 10)).toEqual([]);
    expect(getTopCounts(new Map([["a", 5]]), 0)).toEqual([]);
    expect(getTopCounts(new Map([["a", 5]]), -1)).toEqual([]);
    expect(
      getTopCounts(
        new Map([
          ["a", 1],
          ["b", 3],
          ["c", 2],
        ]),
        5,
      ),
    ).toEqual([
      ["b", 3],
      ["c", 2],
      ["a", 1],
    ]);
  });

  it("preserves exact insertion-order tie-breaking at the top-K boundary", () => {
    const tiedAll = new Map<string, number>([
      ["first", 5],
      ["second", 5],
      ["third", 5],
      ["fourth", 5],
    ]);
    expect(getTopCounts(tiedAll, 2)).toEqual([
      ["first", 5],
      ["second", 5],
    ]);

    const boundaryTies = new Map<string, number>([
      ["a", 5],
      ["b", 5],
      ["c", 5],
      ["d", 10],
      ["e", 5],
      ["f", 10],
      ["g", 10],
    ]);
    expect(getTopCounts(boundaryTies, 3)).toEqual(baselineTopCounts(boundaryTies, 3));
    expect(getTopCounts(boundaryTies, 4)).toEqual(baselineTopCounts(boundaryTies, 4));
  });

  it("matches full stable sort on ascending, descending, and pseudorandom maps", () => {
    const ascending = new Map<string, number>();
    const descending = new Map<string, number>();
    for (let i = 0; i < 500; i += 1) {
      ascending.set(`asc-${i}`, i + 1);
      descending.set(`desc-${i}`, 500 - i);
    }
    expect(getTopCounts(ascending, 20)).toEqual(baselineTopCounts(ascending, 20));
    expect(getTopCounts(descending, 20)).toEqual(baselineTopCounts(descending, 20));

    // Pseudorandom with heavy ties
    let seed = 0x12345678;
    const randomMap = new Map<string, number>();
    for (let i = 0; i < 2_000; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      randomMap.set(`k-${i}`, (seed % 50) + 1);
    }
    for (const limit of [1, 5, 12, 20, 64]) {
      expect(getTopCounts(randomMap, limit)).toEqual(baselineTopCounts(randomMap, limit));
    }
  });
});
