import { randomUUID } from "node:crypto";
import type { ToolCallTimelineItem } from "../agent-sdk-types.js";

export interface StreamRetryState {
  callId: string;
  message: string;
  details?: string | null;
}

export interface StreamRetryUpdateInput {
  message: string;
  details?: string | null;
}

export type StreamRetryTerminalOutcome =
  | { status: "completed" }
  | { status: "canceled" }
  | { status: "failed"; error: string };

export type StreamRetryOutcome = { status: "running" } | StreamRetryTerminalOutcome;

export interface StreamRetryIdentity {
  name: string;
  source: string;
  callIdPrefix: string;
}

export interface MapStreamRetryToStatusLineInput {
  retry: StreamRetryState;
  outcome: StreamRetryOutcome;
  identity: Pick<StreamRetryIdentity, "name" | "source">;
}

export function formatProviderRetryMessage(attempt: number, message: string): string {
  const trimmed = message.trim();
  return trimmed
    ? `Provider retry (attempt ${attempt}): ${trimmed}`
    : `Provider retry (attempt ${attempt})`;
}

/**
 * Maps an active provider reconnect/retry run to a single in-place updating status row so retry
 * attempts update one card instead of accumulating repeated error cards in the timeline.
 */
export function mapStreamRetryToStatusLine({
  retry,
  outcome,
  identity,
}: MapStreamRetryToStatusLineInput): ToolCallTimelineItem {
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

/**
 * Owns retry row identity and lifecycle for one provider session: reuses one call ID across
 * attempts within a burst and accepts only terminal outcomes on settlement.
 */
export class StreamRetryTracker {
  private active: StreamRetryState | null = null;

  constructor(private readonly identity: StreamRetryIdentity) {}

  get currentMessage(): string | undefined {
    return this.active?.message;
  }

  update(input: StreamRetryUpdateInput): ToolCallTimelineItem {
    this.active = {
      callId: this.active?.callId ?? `${this.identity.callIdPrefix}:${randomUUID()}`,
      message: input.message,
      ...(input.details !== undefined ? { details: input.details } : {}),
    };
    return mapStreamRetryToStatusLine({
      retry: this.active,
      outcome: { status: "running" },
      identity: this.identity,
    });
  }

  settle(outcome: StreamRetryTerminalOutcome): ToolCallTimelineItem | null {
    const retry = this.active;
    if (!retry) return null;
    this.active = null;
    return mapStreamRetryToStatusLine({ retry, outcome, identity: this.identity });
  }

  clear(): void {
    this.active = null;
  }
}
