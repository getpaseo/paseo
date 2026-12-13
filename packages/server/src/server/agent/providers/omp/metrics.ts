import type { AgentMetric } from "../../agent-sdk-types.js";
import {
  type MeasuredStep,
  ReplayedTurns,
  sessionTotalsMetrics,
  type TurnMessageReader,
} from "../turn-metrics.js";
import type { OmpAgentMessage, OmpSessionStats } from "./rpc-types.js";

// Fields OMP records on a message that only metrics read. Each one falls back on its
// own: transcripts are read without validation, and a value of an unexpected shape
// should cost that metric, not the message.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonnegativeCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonEmptyLabel(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

const UNFINISHED_STOP_REASONS = new Set(["toolUse", "error", "aborted"]);

export function ompReplyStep(message: OmpAgentMessage): MeasuredStep | null {
  if (message.role !== "assistant") return null;
  const raw = message as Record<string, unknown>;
  let tokens: MeasuredStep["tokens"] = null;
  let costUsd: number | null = null;
  const rawUsage = raw.usage;
  if (isRecord(rawUsage)) {
    const input = nonnegativeCount(rawUsage.input);
    const output = nonnegativeCount(rawUsage.output);
    const cacheRead = nonnegativeCount(rawUsage.cacheRead);
    const cacheWrite = nonnegativeCount(rawUsage.cacheWrite);
    if (
      input !== undefined &&
      output !== undefined &&
      cacheRead !== undefined &&
      cacheWrite !== undefined
    ) {
      tokens = { input, output, cacheRead, cacheWrite };
      const rawCost = rawUsage.cost;
      if (isRecord(rawCost)) {
        costUsd = nonnegativeCount(rawCost.total) ?? null;
      }
    }
  }
  const timestamp = nonnegativeCount(raw.timestamp);
  const duration = nonnegativeCount(raw.duration);
  const ttft = nonnegativeCount(raw.ttft);
  const completedAt = nonnegativeCount(raw.completedAt);
  const endedAt =
    completedAt ??
    (timestamp !== undefined && duration !== undefined ? timestamp + duration : undefined);
  return {
    model: nonEmptyLabel(raw.upstreamModel) ?? nonEmptyLabel(raw.model) ?? null,
    tokens,
    costUsd,
    durationMs: duration ?? null,
    ttftMs: ttft ?? null,
    endedAt: endedAt ?? null,
  };
}

function isFinalReply(message: OmpAgentMessage): boolean {
  if (message.role !== "assistant" || message.errorMessage) return false;
  return !UNFINISHED_STOP_REASONS.has(message.stopReason ?? "");
}

const reader: TurnMessageReader<OmpAgentMessage> = {
  prompt: (message) =>
    message.role === "user"
      ? { startedAt: nonnegativeCount((message as Record<string, unknown>).timestamp) ?? null }
      : null,
  reply: (message) => {
    const step = ompReplyStep(message);
    return step
      ? {
          step,
          final: isFinalReply(message),
          endedOnTools: message.role === "assistant" && message.stopReason === "toolUse",
        }
      : null;
  },
};

/** Replays an OMP transcript's turns. OMP does not record how long tools ran. */
export function ompReplayedTurns(): ReplayedTurns<OmpAgentMessage> {
  return new ReplayedTurns(reader);
}

export function ompSessionMetrics(
  stats: OmpSessionStats,
  lastReply: MeasuredStep | null,
): AgentMetric[] {
  const metrics = sessionTotalsMetrics(
    {
      input: stats.tokens?.input ?? 0,
      output: stats.tokens?.output ?? 0,
      costUsd: stats.cost ?? null,
    },
    lastReply,
  );
  if (stats.toolCalls) metrics.push({ label: "Tool calls", value: String(stats.toolCalls) });
  if (stats.premiumRequests)
    metrics.push({ label: "Premium requests", value: String(stats.premiumRequests) });
  return metrics;
}
