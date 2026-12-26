import {
  isTurnTerminalEvent,
  type AgentPermissionRequest,
  type AgentStreamEvent,
} from "../../../agent-sdk-types.js";

export interface RecordedTurn {
  prompt?: string;
  text: string;
  started: boolean;
  permissions: AgentPermissionRequest[];
  /** Every ending the turn reported. A turn must report exactly one. */
  ends: string[];
}

/** The turns subscribers saw, in order. Claude's words outside any turn are under undefined. */
export function recordedTurns(events: AgentStreamEvent[]): Map<string | undefined, RecordedTurn> {
  const turns = new Map<string | undefined, RecordedTurn>();
  for (const event of events) {
    const turnId = "turnId" in event ? event.turnId : undefined;
    const turn = turns.get(turnId) ?? { text: "", started: false, permissions: [], ends: [] };
    if (event.type === "turn_started") {
      turn.started = true;
    } else if (event.type === "permission_requested") {
      turn.permissions.push(event.request);
    } else if (event.type === "timeline" && event.item.type === "user_message") {
      turn.prompt = event.item.text;
    } else if (event.type === "timeline" && event.item.type === "assistant_message") {
      turn.text += event.item.text;
    } else if (isTurnTerminalEvent(event)) {
      turn.ends.push(event.type);
    } else {
      continue;
    }
    turns.set(turnId, turn);
  }
  return turns;
}
