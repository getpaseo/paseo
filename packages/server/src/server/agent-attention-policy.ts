import type { AgentAttentionReason } from "@getpaseo/protocol/agent-attention-notification";

export const PRESENCE_THRESHOLD_MS = 180_000;

export interface ClientPresenceState {
  appVisible: boolean;
  lastActivityAtMs: number | null;
  focusedAgentId: string | null;
  focusedTerminalId: string | null;
}

export type AttentionFocusTarget = { kind: "agent"; id: string } | { kind: "terminal"; id: string };

export interface NotificationPlan {
  inAppRecipientIndex: number | null;
  shouldPush: boolean;
  // The user is looking at the target. Having nobody to notify is not suppression.
  suppressedByFocus: boolean;
}

interface ComputeNotificationPlanInput {
  allStates: ClientPresenceState[];
  // A present, app-visible client focused on the attention target suppresses the
  // notification entirely. Pass null when the target should not suppress notifications.
  focusTarget: AttentionFocusTarget | null;
  // Whether a push notification is allowed when no client is present.
  pushEligible: boolean;
  nowMs: number;
}

function isFocusedOnTarget(
  state: ClientPresenceState,
  target: AttentionFocusTarget | null,
): boolean {
  if (target === null) {
    return false;
  }
  if (target.kind === "agent") {
    return state.focusedAgentId === target.id;
  }
  return state.focusedTerminalId === target.id;
}

// Plugins read the same rule through `server.presence()`, so a plugin that pushes elsewhere
// stays quiet exactly when Paseo's own push does.
export function isClientPresent(lastActivityAtMs: number | null, nowMs: number): boolean {
  return (
    lastActivityAtMs !== null && nowMs - Math.min(lastActivityAtMs, nowMs) <= PRESENCE_THRESHOLD_MS
  );
}

export function computeNotificationPlan({
  allStates,
  focusTarget,
  pushEligible,
  nowMs,
}: ComputeNotificationPlanInput): NotificationPlan {
  let mostRecentPresentIndex: number | null = null;
  let mostRecentPresentAtMs = Number.NEGATIVE_INFINITY;

  for (const [clientIndex, state] of allStates.entries()) {
    if (state.lastActivityAtMs === null || !isClientPresent(state.lastActivityAtMs, nowMs)) {
      continue;
    }
    const clampedActivityAtMs = Math.min(state.lastActivityAtMs, nowMs);

    if (state.appVisible && isFocusedOnTarget(state, focusTarget)) {
      return { inAppRecipientIndex: null, shouldPush: false, suppressedByFocus: true };
    }

    if (clampedActivityAtMs > mostRecentPresentAtMs) {
      mostRecentPresentIndex = clientIndex;
      mostRecentPresentAtMs = clampedActivityAtMs;
    }
  }

  if (mostRecentPresentIndex !== null) {
    return {
      inAppRecipientIndex: mostRecentPresentIndex,
      shouldPush: false,
      suppressedByFocus: false,
    };
  }

  return { inAppRecipientIndex: null, shouldPush: pushEligible, suppressedByFocus: false };
}

export function isPushEligibleAttentionReason(_reason: AgentAttentionReason): boolean {
  return true;
}
