import type { AgentMetric } from "../../agent-sdk-types.js";
import {
  type MeasuredStep,
  type MeasuredTokens,
  measuredTurnMetrics,
  sessionTotalsMetrics,
  TurnMeter,
} from "../turn-metrics.js";

/**
 * Turn and session metrics from Codex's `thread/tokenUsage/updated`, which the app
 * server sends once after each model request with that request's usage (`last`) and
 * the thread's running total (`total`). Codex reports no timing or cost per request,
 * so a turn shows its elapsed time, steps, tokens and cache hit. Tool runs are not
 * timed: a Codex turn's commands can outlive it.
 */

interface CodexTokenBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
}

function amount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readBreakdown(value: unknown): CodexTokenBreakdown | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const totalTokens = amount(record.totalTokens);
  const inputTokens = amount(record.inputTokens);
  const outputTokens = amount(record.outputTokens);
  if (totalTokens === null || inputTokens === null || outputTokens === null) return null;
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    cachedInputTokens: amount(record.cachedInputTokens) ?? 0,
    // Older app servers do not send cache writes.
    cacheWriteInputTokens: amount(record.cacheWriteInputTokens) ?? 0,
  };
}

/**
 * `totalTokens` is `inputTokens + outputTokens`, so the input count already holds the
 * cached reads and writes. Reasoning is part of the output.
 */
function measured(breakdown: CodexTokenBreakdown): MeasuredTokens | null {
  const uncached =
    breakdown.inputTokens - breakdown.cachedInputTokens - breakdown.cacheWriteInputTokens;
  if (uncached < 0) return null;
  return {
    input: uncached,
    output: breakdown.outputTokens,
    cacheRead: breakdown.cachedInputTokens,
    cacheWrite: breakdown.cacheWriteInputTokens,
  };
}

export class CodexMetricsMeter {
  private readonly turn = new TurnMeter();
  private turnRunning = false;
  private sessionTotalTokens: number | null = null;

  turnStarted(now: number): void {
    this.turn.begin(now);
    this.turnRunning = true;
  }

  /**
   * Records the request the notification reports and returns the session metrics, or
   * null when the notification repeats the last total or cannot be read.
   */
  usageUpdated(tokenUsage: unknown, now: number): AgentMetric[] | null {
    if (typeof tokenUsage !== "object" || tokenUsage === null) return null;
    const usage = tokenUsage as Record<string, unknown>;
    const total = readBreakdown(usage.total);
    const last = readBreakdown(usage.last);
    if (!total || !last || total.totalTokens === this.sessionTotalTokens) return null;
    this.sessionTotalTokens = total.totalTokens;
    const step: MeasuredStep = {
      // The daemon names the turn's model.
      model: null,
      tokens: measured(last),
      costUsd: null,
      durationMs: null,
      ttftMs: null,
      endedAt: now,
    };
    if (this.turnRunning) this.turn.step(step, now);
    const totalTokens = measured(total);
    if (!totalTokens) return null;
    return sessionTotalsMetrics(
      { input: totalTokens.input, output: totalTokens.output, costUsd: null },
      step,
    );
  }

  /** The metrics of the turn that just completed; none when its start was not seen. */
  turnCompleted(now: number): AgentMetric[] {
    if (!this.turnRunning) return [];
    const metrics = measuredTurnMetrics(this.turn.finish(now));
    this.turnEnded();
    return metrics;
  }

  /** A turn that failed or was interrupted reports no metrics. */
  turnEnded(): void {
    this.turn.reset();
    this.turnRunning = false;
  }
}
