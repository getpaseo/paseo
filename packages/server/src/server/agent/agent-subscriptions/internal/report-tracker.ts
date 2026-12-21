import {
  getPaseoToolLeafName,
  normalizeToolName,
} from "@getpaseo/protocol/tool-name-normalization";
import type { ToolCallTimelineItem } from "../../agent-sdk-types.js";

export type SubscriptionActivityEvent =
  | { type: "turn_started"; turnId?: string }
  | { type: "turn_completed"; turnId?: string }
  | {
      type: "tool_call";
      callId: string;
      name: string;
      status: ToolCallTimelineItem["status"];
      turnId?: string;
    };

export interface ReportTracker {
  /** The watched target sent an agent message to its subscriber during its current turn. */
  markReported(): void;
  /** Live target stream activity that shows whether substantive work continued after reporting. */
  onActivity(event: SubscriptionActivityEvent): void;
  /** True when the target already messaged its subscriber in `turnId` (or current/last untagged turn) and started no further tool work since. */
  isReported(turnId?: string): boolean;
}

interface TurnReportState {
  reported: boolean;
  workedAfterReport: boolean;
  awaitingSendTool: boolean;
  activeToolCalls: Set<string>;
  activeSendCalls: Set<string>;
}

const MAX_TRACKED_TURNS = 64;
const UNTAGGED_PREFIX = "__untagged:";

function createTurnState(): TurnReportState {
  return {
    reported: false,
    workedAfterReport: false,
    awaitingSendTool: false,
    activeToolCalls: new Set<string>(),
    activeSendCalls: new Set<string>(),
  };
}

export function isSendAgentPromptTool(name: string): boolean {
  const normalized = normalizeToolName(name);
  if (normalized === "send_agent_prompt") return true;
  if (getPaseoToolLeafName(normalized) === "send_agent_prompt") return true;
  return (
    normalized === "paseo_send_agent_prompt" ||
    normalized === "mcp_paseo_send_agent_prompt" ||
    normalized.endsWith("__send_agent_prompt") ||
    normalized.endsWith(".send_agent_prompt")
  );
}

/**
 * Tracks whether a watched target already reported directly to its subscriber in a given turn.
 * State is keyed by `turnId` (bounded to recent turns) and reports are filed under the target's
 * active turn on arrival, so a slow read for turn 1 can never overwrite or consume turn 2's state.
 * A target that calls `send_agent_prompt` and wraps up does not need a duplicate `finished`
 * wakeup; a target that runs further tools or starts a new turn records fresh state so its later
 * completion still fires. Durable subscriptions remain active regardless.
 */
export function createReportTracker(options: { remote: boolean }): ReportTracker {
  const turns = new Map<string, TurnReportState>();
  let currentTurnKey: string | null = null;
  let lastCompletedKey: string | null = null;
  let pendingTurn: TurnReportState | null = null;
  let untaggedSeq = 0;

  function setTurn(key: string, state: TurnReportState): void {
    turns.set(key, state);
    if (turns.size > MAX_TRACKED_TURNS) {
      const oldest = turns.keys().next().value;
      if (oldest !== undefined) turns.delete(oldest);
    }
  }

  function adoptOrCreateTurn(key: string): TurnReportState {
    const existing = turns.get(key);
    if (existing) return existing;
    const state = pendingTurn ?? createTurnState();
    pendingTurn = null;
    setTurn(key, state);
    return state;
  }

  function activeOrPendingState(): TurnReportState {
    if (currentTurnKey !== null) {
      const active = turns.get(currentTurnKey);
      if (active) return active;
    }
    pendingTurn ??= createTurnState();
    return pendingTurn;
  }

  function handleTurnStarted(turnId: string | undefined): void {
    if (turnId) {
      if (currentTurnKey === turnId && turns.has(turnId)) return;
      adoptOrCreateTurn(turnId);
      currentTurnKey = turnId;
      return;
    }
    if (currentTurnKey !== null) return;
    const key = `${UNTAGGED_PREFIX}${++untaggedSeq}`;
    adoptOrCreateTurn(key);
    currentTurnKey = key;
  }

  function promoteIntoCompletedTurn(turnId: string): void {
    if (turns.has(turnId)) return;
    if (pendingTurn) {
      setTurn(turnId, pendingTurn);
      pendingTurn = null;
      return;
    }
    if (!currentTurnKey?.startsWith(UNTAGGED_PREFIX)) return;
    const untagged = turns.get(currentTurnKey);
    if (!untagged) return;
    turns.delete(currentTurnKey);
    setTurn(turnId, untagged);
  }

  function handleTurnCompleted(turnId: string | undefined): void {
    if (turnId) {
      promoteIntoCompletedTurn(turnId);
      if (currentTurnKey === turnId || currentTurnKey?.startsWith(UNTAGGED_PREFIX)) {
        currentTurnKey = null;
      }
      lastCompletedKey = turnId;
      return;
    }
    if (currentTurnKey !== null) {
      lastCompletedKey = currentTurnKey;
      currentTurnKey = null;
    } else if (pendingTurn) {
      const key = `${UNTAGGED_PREFIX}${++untaggedSeq}`;
      setTurn(key, pendingTurn);
      pendingTurn = null;
      lastCompletedKey = key;
    }
  }

  function handleToolCall(event: Extract<SubscriptionActivityEvent, { type: "tool_call" }>): void {
    let state: TurnReportState;
    if (event.turnId) {
      state = adoptOrCreateTurn(event.turnId);
      if (currentTurnKey === null) currentTurnKey = event.turnId;
    } else {
      state = activeOrPendingState();
    }

    if (isSendAgentPromptTool(event.name)) {
      if (event.status === "running") state.activeSendCalls.add(event.callId);
      else state.activeSendCalls.delete(event.callId);
      if (state.awaitingSendTool) {
        state.awaitingSendTool = false;
        state.workedAfterReport = false;
      }
      return;
    }
    if (event.status === "running") {
      state.activeToolCalls.add(event.callId);
      if (state.reported) state.workedAfterReport = true;
    } else {
      const wasActive = state.activeToolCalls.delete(event.callId);
      if (!wasActive && state.reported) state.workedAfterReport = true;
    }
  }

  return {
    markReported() {
      const state = activeOrPendingState();
      state.reported = true;
      state.workedAfterReport = false;
      state.awaitingSendTool = options.remote && state.activeSendCalls.size === 0;
    },

    onActivity(event) {
      if (event.type === "turn_started") {
        handleTurnStarted(event.turnId);
        return;
      }
      if (event.type === "turn_completed") {
        handleTurnCompleted(event.turnId);
        return;
      }
      handleToolCall(event);
    },

    isReported(turnId) {
      if (turnId !== undefined) {
        const entry = turns.get(turnId);
        return Boolean(entry && entry.reported && !entry.workedAfterReport);
      }
      const entry =
        (currentTurnKey !== null ? turns.get(currentTurnKey) : undefined) ??
        pendingTurn ??
        (lastCompletedKey !== null ? turns.get(lastCompletedKey) : undefined);
      return Boolean(entry && entry.reported && !entry.workedAfterReport);
    },
  };
}
