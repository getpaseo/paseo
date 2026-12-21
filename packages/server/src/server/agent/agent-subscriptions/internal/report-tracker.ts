import {
  getPaseoToolLeafName,
  normalizeToolName,
} from "@getpaseo/protocol/tool-name-normalization";
import type { ToolCallTimelineItem } from "../../agent-sdk-types.js";

export type SubscriptionActivityEvent =
  | { type: "turn_started"; turnId?: string }
  | { type: "turn_ended"; turnId?: string }
  | {
      type: "tool_call";
      turnId?: string;
      callId: string;
      name: string;
      status: ToolCallTimelineItem["status"];
    };

export interface ReportTracker {
  /** The target messaged its subscriber. The message counts for the latest turn seen so far. */
  markReported(): void;
  /** Live target stream activity that shows whether substantive work continued after reporting. */
  onActivity(event: SubscriptionActivityEvent): void;
  /** True when the target messaged its subscriber in that turn and did no further tool work. */
  isReported(turnId?: string): boolean;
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

interface TurnReport {
  /** Unset until a frame names the turn. */
  id?: string;
  ended: boolean;
  reported: boolean;
  workedAfterReport: boolean;
  awaitingSendTool: boolean;
  activeToolCalls: Set<string>;
  activeSendCalls: Set<string>;
}

const MAX_TRACKED_TURNS = 32;

function createTurnReport(): TurnReport {
  return {
    ended: false,
    reported: false,
    workedAfterReport: false,
    awaitingSendTool: false,
    activeToolCalls: new Set(),
    activeSendCalls: new Set(),
  };
}

/**
 * Tracks whether a watched target already reported directly to its subscriber at the end of a turn.
 * A target that calls `send_agent_prompt` and wraps up does not need a duplicate `finished` wakeup;
 * a target that runs further tools or starts a new turn still gets one. Each turn keeps its own
 * record, so handling one turn late does not depend on what later turns did.
 */
export function createReportTracker(options: { remote: boolean }): ReportTracker {
  let latest = createTurnReport();
  const turns = [latest];

  function beginTurn(): TurnReport {
    latest = createTurnReport();
    turns.push(latest);
    if (turns.length > MAX_TRACKED_TURNS) turns.shift();
    return latest;
  }

  /** A report can arrive before the first frame of its turn; that frame then names the record. */
  function turnFor(turnId: string | undefined): TurnReport {
    if (!turnId) return latest;
    const known = turns.find((turn) => turn.id === turnId);
    if (known) return known;
    const turn = latest.ended || latest.id ? beginTurn() : latest;
    turn.id = turnId;
    return turn;
  }

  return {
    markReported() {
      latest.reported = true;
      latest.workedAfterReport = false;
      latest.awaitingSendTool = options.remote && latest.activeSendCalls.size === 0;
    },
    onActivity(event) {
      if (event.type === "turn_started" && !event.turnId && latest.ended) {
        beginTurn();
        return;
      }
      const turn = turnFor(event.turnId);
      if (event.type === "turn_started") return;
      if (event.type === "turn_ended") {
        turn.ended = true;
        return;
      }
      if (isSendAgentPromptTool(event.name)) {
        if (event.status === "running") turn.activeSendCalls.add(event.callId);
        else turn.activeSendCalls.delete(event.callId);
        if (turn.awaitingSendTool) {
          turn.awaitingSendTool = false;
          turn.workedAfterReport = false;
        }
        return;
      }
      const wasActive = turn.activeToolCalls.delete(event.callId);
      if (event.status === "running") turn.activeToolCalls.add(event.callId);
      if (turn.reported && (event.status === "running" || !wasActive)) {
        turn.workedAfterReport = true;
      }
    },
    isReported(turnId) {
      const named = turnId ? turns.find((turn) => turn.id === turnId) : latest;
      const turn = named ?? (latest.id ? undefined : latest);
      return turn !== undefined && turn.reported && !turn.workedAfterReport;
    },
  };
}
