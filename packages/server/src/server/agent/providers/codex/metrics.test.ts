import { describe, expect, test } from "vitest";
import { CodexMetricsMeter } from "./metrics.js";

interface Breakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens?: number;
  outputTokens: number;
  reasoningOutputTokens?: number;
}

function tokenUsage(total: Breakdown, last: Breakdown) {
  return { total, last, modelContextWindow: 258_400 };
}

// Two requests of one turn, as Codex 0.177 reported them after an earlier turn.
const firstRequest = tokenUsage(
  { totalTokens: 32_991, inputTokens: 32_902, cachedInputTokens: 26_518, outputTokens: 89 },
  { totalTokens: 17_855, inputTokens: 17_773, cachedInputTokens: 15_126, outputTokens: 82 },
);
const secondRequest = tokenUsage(
  { totalTokens: 50_996, inputTokens: 50_834, cachedInputTokens: 44_288, outputTokens: 162 },
  { totalTokens: 18_005, inputTokens: 17_932, cachedInputTokens: 17_770, outputTokens: 73 },
);

describe("Codex metrics", () => {
  test("a turn sums its requests, counting cached tokens out of the input", () => {
    const meter = new CodexMetricsMeter();
    meter.turnStarted(1_000);
    meter.usageUpdated(firstRequest, 3_000);
    meter.usageUpdated(secondRequest, 5_500);

    expect(meter.turnCompleted(6_000)).toEqual([
      { label: "Elapsed", value: "5.0s" },
      { label: "Steps", value: "2" },
      // 2,647 + 162 uncached input tokens, 82 + 73 output tokens.
      { label: "Tokens", value: "2.8K ↑ · 155 ↓" },
      // 32,896 cached of 35,705 prompt tokens.
      { label: "Cache", value: "92%", tone: "ok" },
    ]);
  });

  test("session metrics show the thread's totals and the last request's cache hit", () => {
    const meter = new CodexMetricsMeter();

    expect(meter.usageUpdated(secondRequest, 5_500)).toEqual([
      // 50,834 input less 44,288 cached.
      { label: "Tokens", value: "6.5K ↑ · 162 ↓" },
      // 17,770 cached of 17,932 prompt tokens.
      { label: "Cache (last reply)", value: "99%", tone: "ok" },
    ]);
  });

  test("cache writes are part of the input and count as uncached prompt", () => {
    const meter = new CodexMetricsMeter();
    meter.turnStarted(0);
    meter.usageUpdated(
      tokenUsage(
        {
          totalTokens: 1_100,
          inputTokens: 1_000,
          cachedInputTokens: 600,
          cacheWriteInputTokens: 300,
          outputTokens: 100,
        },
        {
          totalTokens: 1_100,
          inputTokens: 1_000,
          cachedInputTokens: 600,
          cacheWriteInputTokens: 300,
          outputTokens: 100,
        },
      ),
      1_000,
    );

    expect(meter.turnCompleted(1_000)).toEqual([
      { label: "Elapsed", value: "1.0s" },
      { label: "Tokens", value: "100 ↑ · 100 ↓" },
      { label: "Cache", value: "60%", tone: "ok" },
    ]);
  });

  test("a repeated total is not another request", () => {
    const meter = new CodexMetricsMeter();
    meter.turnStarted(0);
    expect(meter.usageUpdated(firstRequest, 1_000)).not.toBeNull();
    expect(meter.usageUpdated(firstRequest, 1_500)).toBeNull();

    expect(meter.turnCompleted(2_000)).not.toContainEqual(
      expect.objectContaining({ label: "Steps" }),
    );
  });

  test("a turn whose start was not seen, or that did not complete, reports nothing", () => {
    const meter = new CodexMetricsMeter();
    meter.usageUpdated(firstRequest, 1_000);
    expect(meter.turnCompleted(2_000)).toEqual([]);

    meter.turnStarted(3_000);
    meter.usageUpdated(secondRequest, 4_000);
    meter.turnEnded();
    expect(meter.turnCompleted(5_000)).toEqual([]);
  });

  test("usage it cannot read is ignored", () => {
    const meter = new CodexMetricsMeter();
    meter.turnStarted(0);

    expect(meter.usageUpdated(null, 1_000)).toBeNull();
    expect(meter.usageUpdated({ last: firstRequest.last }, 1_000)).toBeNull();
    expect(
      meter.usageUpdated(
        tokenUsage(firstRequest.total, { ...firstRequest.last, outputTokens: -1 }),
        1_000,
      ),
    ).toBeNull();
    // With no request read there is nothing to measure.
    expect(meter.turnCompleted(2_000)).toEqual([]);
  });
});
