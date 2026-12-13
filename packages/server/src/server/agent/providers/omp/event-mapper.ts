import { createHash } from "node:crypto";

import type { AgentTimelineItem, ToolCallIconName } from "../../agent-sdk-types.js";
import {
  isOmpAutoCompactionEndEvent,
  isOmpAutoCompactionStartEvent,
  isOmpAutoRetryEndEvent,
  isOmpAutoRetryStartEvent,
  isOmpGoalUpdatedEvent,
  isOmpNoticeEvent,
  isOmpRetryFallbackAppliedEvent,
  isOmpRetryFallbackSucceededEvent,
  type OmpGoal,
  type OmpGoalUpdatedEvent,
} from "./rpc-types.js";

type OmpTelemetryToolCallItem = Extract<AgentTimelineItem, { type: "tool_call" }>;

export type OmpRuntimeEventMapping =
  | {
      handled: false;
    }
  | {
      handled: true;
      item: AgentTimelineItem;
    }
  | {
      handled: true;
      item: null;
      logReason: string;
    };

interface StatusLineInput {
  callId: string;
  name: string;
  label: string;
  text?: string;
  icon?: ToolCallIconName;
  status?: "running" | "completed" | "failed";
  error?: unknown;
  metadata?: Record<string, unknown>;
}

export function mapOmpRuntimeEventToTimelineItem(event: unknown): OmpRuntimeEventMapping {
  if (!isRecord(event) || typeof event.type !== "string") {
    return { handled: false };
  }
  switch (event.type) {
    case "notice":
      return mapNoticeEvent(event);
    case "goal_updated":
      return mapGoalUpdatedEvent(event);
    case "auto_retry_start":
      return mapAutoRetryStartEvent(event);
    case "auto_retry_end":
      return mapAutoRetryEndEvent(event);
    case "retry_fallback_applied":
      return mapRetryFallbackAppliedEvent(event);
    case "retry_fallback_succeeded":
      return mapRetryFallbackSucceededEvent(event);
    case "auto_compaction_start":
      return mapAutoCompactionStartEvent(event);
    case "auto_compaction_end":
      return mapAutoCompactionEndEvent(event);
    default:
      return { handled: false };
  }
}

function mapNoticeEvent(event: Record<string, unknown>): OmpRuntimeEventMapping {
  if (!isOmpNoticeEvent(event)) {
    return { handled: true, item: null, logReason: "malformed_omp_notice" };
  }
  return {
    handled: true,
    item: {
      type: "notification",
      level: event.level,
      message: event.message,
    },
  };
}

function mapGoalUpdatedEvent(event: Record<string, unknown>): OmpRuntimeEventMapping {
  if (!isOmpGoalUpdatedEvent(event)) {
    return { handled: true, item: null, logReason: "malformed_omp_goal_updated" };
  }
  const goal = resolveGoal(event);
  const label = goal?.status ? `OMP goal ${goal.status}` : "OMP goal updated";
  const text = formatGoalText(event, goal);
  return {
    handled: true,
    item: buildStatusLineItem({
      callId: `omp-goal:${goal?.id ?? hashParts(text)}`,
      name: "omp_goal_updated",
      label,
      text,
      icon: "brain",
      metadata: {
        synthetic: true,
        source: "omp_goal_updated",
        ...(goal?.id ? { goalId: goal.id } : {}),
        ...(goal?.status ? { goalStatus: goal.status } : {}),
      },
    }),
  };
}

function mapAutoRetryStartEvent(event: Record<string, unknown>): OmpRuntimeEventMapping {
  if (!isOmpAutoRetryStartEvent(event)) {
    return { handled: true, item: null, logReason: "malformed_omp_auto_retry_start" };
  }
  return {
    handled: true,
    item: buildStatusLineItem({
      callId: `omp-auto-retry:${event.attempt}`,
      name: "omp_auto_retry",
      label: `OMP retry ${event.attempt}/${event.maxAttempts}`,
      text: `Retrying in ${formatDelay(event.delayMs)}: ${event.errorMessage}`,
      icon: "sparkles",
      status: "running",
      metadata: {
        synthetic: true,
        source: "omp_auto_retry_start",
        attempt: event.attempt,
        maxAttempts: event.maxAttempts,
        delayMs: event.delayMs,
        ...(event.errorId !== undefined ? { errorId: event.errorId } : {}),
      },
    }),
  };
}

function mapAutoRetryEndEvent(event: Record<string, unknown>): OmpRuntimeEventMapping {
  if (!isOmpAutoRetryEndEvent(event)) {
    return { handled: true, item: null, logReason: "malformed_omp_auto_retry_end" };
  }
  const status = event.success ? "completed" : "failed";
  return {
    handled: true,
    item: buildStatusLineItem({
      callId: `omp-auto-retry:${event.attempt}`,
      name: "omp_auto_retry",
      label: event.success
        ? `OMP retry ${event.attempt} recovered`
        : `OMP retry ${event.attempt} failed`,
      text: event.finalError ?? (event.success ? "Retry recovered." : "Retry failed."),
      icon: "sparkles",
      status,
      error: event.success ? undefined : (event.finalError ?? "OMP retry failed"),
      metadata: {
        synthetic: true,
        source: "omp_auto_retry_end",
        attempt: event.attempt,
        success: event.success,
      },
    }),
  };
}

function mapRetryFallbackAppliedEvent(event: Record<string, unknown>): OmpRuntimeEventMapping {
  if (!isOmpRetryFallbackAppliedEvent(event)) {
    return { handled: true, item: null, logReason: "malformed_omp_retry_fallback_applied" };
  }
  return {
    handled: true,
    item: buildStatusLineItem({
      callId: `omp-retry-fallback:${hashParts(event.role, event.from, event.to)}`,
      name: "omp_retry_fallback",
      label: `OMP fallback applied for ${event.role}`,
      text: `${event.from} -> ${event.to}`,
      icon: "sparkles",
      metadata: {
        synthetic: true,
        source: "omp_retry_fallback_applied",
        role: event.role,
        from: event.from,
        to: event.to,
      },
    }),
  };
}

function mapRetryFallbackSucceededEvent(event: Record<string, unknown>): OmpRuntimeEventMapping {
  if (!isOmpRetryFallbackSucceededEvent(event)) {
    return { handled: true, item: null, logReason: "malformed_omp_retry_fallback_succeeded" };
  }
  return {
    handled: true,
    item: buildStatusLineItem({
      callId: `omp-retry-fallback-succeeded:${hashParts(event.role, event.model)}`,
      name: "omp_retry_fallback",
      label: `OMP fallback succeeded for ${event.role}`,
      text: `Using ${event.model}`,
      icon: "sparkles",
      metadata: {
        synthetic: true,
        source: "omp_retry_fallback_succeeded",
        role: event.role,
        model: event.model,
      },
    }),
  };
}

function mapAutoCompactionStartEvent(event: Record<string, unknown>): OmpRuntimeEventMapping {
  if (!isOmpAutoCompactionStartEvent(event)) {
    return { handled: true, item: null, logReason: "malformed_omp_auto_compaction_start" };
  }
  return {
    handled: true,
    item: {
      type: "compaction",
      status: "loading",
      trigger: "auto",
    },
  };
}

function mapAutoCompactionEndEvent(event: Record<string, unknown>): OmpRuntimeEventMapping {
  if (!isOmpAutoCompactionEndEvent(event)) {
    return { handled: true, item: null, logReason: "malformed_omp_auto_compaction_end" };
  }
  const preTokens = readCompactionPreTokens(event.result);
  // Wire compaction items only support loading/completed, so every end event clears loading.
  return {
    handled: true,
    item: {
      type: "compaction",
      status: "completed",
      trigger: "auto",
      ...(preTokens !== undefined ? { preTokens } : {}),
    },
  };
}

function buildStatusLineItem(input: StatusLineInput): OmpTelemetryToolCallItem {
  const base = {
    type: "tool_call" as const,
    callId: input.callId,
    name: input.name,
    detail: {
      type: "plain_text" as const,
      label: input.label,
      ...(input.text ? { text: input.text } : {}),
      icon: input.icon ?? "sparkles",
    },
    metadata: input.metadata,
  };
  if (input.status === "running") {
    return { ...base, status: "running", error: null };
  }
  if (input.status === "failed") {
    return { ...base, status: "failed", error: input.error ?? input.text ?? input.label };
  }
  return { ...base, status: "completed", error: null };
}

function resolveGoal(event: OmpGoalUpdatedEvent): OmpGoal | null {
  return event.goal ?? event.state?.goal ?? null;
}

function formatGoalText(event: OmpGoalUpdatedEvent, goal: OmpGoal | null): string {
  if (!goal) {
    return "OMP goal cleared.";
  }
  const parts = [
    goal.objective?.trim() || "OMP goal updated.",
    goal.status ? `Status: ${goal.status}` : null,
    goal.tokensUsed !== undefined ? `Tokens used: ${goal.tokensUsed}` : null,
    goal.tokenBudget !== undefined ? `Token budget: ${goal.tokenBudget}` : null,
    goal.timeUsedSeconds !== undefined ? `Time used: ${goal.timeUsedSeconds}s` : null,
    event.state?.mode ? `Mode: ${event.state.mode}` : null,
  ].filter((part): part is string => part !== null);
  return parts.join("\n");
}

function readCompactionPreTokens(value: unknown): number | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return typeof value.tokensBefore === "number" ? value.tokensBefore : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatDelay(delayMs: number): string {
  if (delayMs < 1000) {
    return `${delayMs}ms`;
  }
  if (delayMs % 1000 === 0) {
    return `${delayMs / 1000}s`;
  }
  return `${(delayMs / 1000).toFixed(1)}s`;
}

function hashParts(...parts: string[]): string {
  const hash = createHash("sha1");
  for (const part of parts) {
    hash.update(part);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}
