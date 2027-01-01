import type { ToolCallTimelineItem } from "../agent-sdk-types.js";

export interface StreamRetryState {
  callId: string;
  message: string;
  details?: string;
}

export type StreamRetryOutcome =
  | { status: "running" | "completed" | "canceled" }
  | { status: "failed"; error: string };

export function formatProviderRetryMessage(attempt: number, message: string): string {
  const trimmed = message.trim();
  return trimmed
    ? `Provider retry (attempt ${attempt}): ${trimmed}`
    : `Provider retry (attempt ${attempt})`;
}

/**
 * Maps an active provider reconnect/retry run to a single in-place updating status row.
 * Matches Codex's `mapCodexStreamRetryToStatusLine` shape so retry attempts update one card
 * instead of accumulating repeated error cards in the timeline.
 */
export function mapStreamRetryToStatusLine(
  retry: StreamRetryState,
  outcome: StreamRetryOutcome,
  identity: { name: string; source: string },
): ToolCallTimelineItem {
  const base = {
    type: "tool_call" as const,
    callId: retry.callId,
    name: identity.name,
    detail: {
      type: "plain_text" as const,
      label: outcome.status === "completed" ? "Reconnected" : retry.message,
      ...(retry.details ? { text: retry.details } : {}),
      icon: "sparkles" as const,
    },
    metadata: { synthetic: true, source: identity.source },
  };
  if (outcome.status === "failed") {
    return { ...base, status: "failed", error: outcome.error };
  }
  return { ...base, status: outcome.status, error: null };
}
