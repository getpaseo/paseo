import type { AgentMetric } from "../../agent-sdk-types.js";
import {
  type MeasuredStep,
  ReplayedTurns,
  sessionTotalsMetrics,
  type TurnMessageReader,
} from "../turn-metrics.js";
import type { PiAgentMessage, PiSessionStats } from "./rpc-types.js";

// Fields Pi records on a message that only metrics read. Each one falls back on its
// own: a value of an unexpected shape should cost that metric, not the message.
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

function modelName(raw: Record<string, unknown>): string | null {
  const model = nonEmptyLabel(raw.responseModel) ?? nonEmptyLabel(raw.model);
  if (!model) return null;
  const level = nonEmptyLabel(raw.thinkingLevel);
  return level && level !== "off" ? `${model} (${level})` : model;
}

/** A reply as a step. Pi does not record time to first token; live turns time it. */
export function piReplyStep(
  message: PiAgentMessage,
  ttftMs: number | null = null,
): MeasuredStep | null {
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
  const durationMs = nonnegativeCount(raw.durationMs);
  return {
    model: modelName(raw),
    tokens,
    costUsd,
    durationMs: durationMs ?? null,
    ttftMs,
    endedAt: timestamp !== undefined && durationMs !== undefined ? timestamp + durationMs : null,
  };
}

function isFinalReply(message: PiAgentMessage): boolean {
  if (message.role !== "assistant" || message.errorMessage) return false;
  return !UNFINISHED_STOP_REASONS.has(message.stopReason ?? "");
}

const reader: TurnMessageReader<PiAgentMessage> = {
  prompt: (message) =>
    message.role === "user"
      ? { startedAt: nonnegativeCount((message as Record<string, unknown>).timestamp) ?? null }
      : null,
  reply: (message) => {
    const step = piReplyStep(message);
    return step
      ? {
          step,
          final: isFinalReply(message),
          endedOnTools: message.role === "assistant" && message.stopReason === "toolUse",
        }
      : null;
  },
  // A tool result is stamped when the tool finished.
  toolRun: (message) => {
    if (message.role !== "toolResult") return undefined;
    const raw = message as Record<string, unknown>;
    const timestamp = nonnegativeCount(raw.timestamp);
    const durationMs = nonnegativeCount(raw.durationMs);
    if (timestamp === undefined || durationMs === undefined || durationMs > timestamp) return null;
    return [timestamp - durationMs, timestamp];
  },
};

export function piReplayedTurns(): ReplayedTurns<PiAgentMessage> {
  return new ReplayedTurns(reader);
}

export function piSessionMetrics(
  stats: PiSessionStats,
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
  return metrics;
}

const CONTENT_START_EVENTS = new Set(["text_start", "thinking_start", "toolcall_start"]);

/**
 * Times a live reply's first token, on the adapter's clock: from when the request went out
 * (`turn_start`) to the reply's first content. A reply's `message_start` only arrives once
 * the response headers have, so it stands in for the request only when no `turn_start` came.
 */
export class PiFirstTokenTimer {
  private startedAt: number | null = null;
  private firstTokenAt: number | null = null;

  requestSent(now: number): void {
    this.startedAt = now;
    this.firstTokenAt = null;
  }

  replyStarted(now: number): void {
    if (this.startedAt === null) this.requestSent(now);
  }

  replyUpdated(event: { type: string; delta?: unknown }, now: number): void {
    if (this.startedAt === null || this.firstTokenAt !== null) return;
    const delta = typeof event.delta === "string" && event.delta.length > 0;
    if (CONTENT_START_EVENTS.has(event.type) || delta) this.firstTokenAt = now;
  }

  /** The reply's time to first token, once it ended; null when unseen. */
  replyEnded(): number | null {
    const ttft =
      this.startedAt !== null && this.firstTokenAt !== null
        ? this.firstTokenAt - this.startedAt
        : null;
    this.startedAt = null;
    this.firstTokenAt = null;
    return ttft;
  }
}
