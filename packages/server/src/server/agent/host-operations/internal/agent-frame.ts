import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import {
  isTurnTerminalEvent,
  type AgentPermissionRequest,
  type AgentStreamEvent,
  type ToolCallTimelineItem,
  type TurnTerminalEvent,
} from "../../agent-sdk-types.js";

/** An agent as its host describes it. */
export interface ObservedAgent {
  snapshot: AgentSnapshotPayload;
  /** The agent is running, needs a permission, or waits for work its host counts. */
  active: boolean;
}

export type AgentFrame =
  | { kind: "out_of_band_completed"; commandId: string; agent: ObservedAgent }
  /** The agent changed state. It is null once the agent is gone. */
  | { kind: "state"; agent: ObservedAgent | null }
  /** What the agent waits for after its turn changed. */
  | { kind: "waits_changed"; agent: ObservedAgent }
  | { kind: "turn_started"; turnId: string | undefined }
  | { kind: "tool_call"; turnId: string | undefined; item: ToolCallTimelineItem }
  | { kind: "permission_requested"; agent: ObservedAgent; request: AgentPermissionRequest }
  | { kind: "permission_resolved"; requestId: string }
  | { kind: "turn_ended"; agent: ObservedAgent; event: TurnTerminalEvent };

export function observeAgent(snapshot: AgentSnapshotPayload, waitingOn: number): ObservedAgent {
  const active =
    snapshot.status === "running" ||
    snapshot.status === "initializing" ||
    waitingOn > 0 ||
    snapshot.pendingPermissions.length > 0;
  return { snapshot, active };
}

/** The frame for a stream event, or null when observers do not follow that event. */
export function streamEventFrame(
  event: AgentStreamEvent,
  readAgent: () => ObservedAgent | null,
): AgentFrame | null {
  if (event.type === "turn_started") return { kind: "turn_started", turnId: event.turnId };
  if (event.type === "timeline") {
    // A message the agent received is also stored as a tool call.
    if (event.item.type !== "tool_call" || event.item.agentMessage) return null;
    return { kind: "tool_call", turnId: event.turnId, item: event.item };
  }
  if (event.type === "permission_resolved") {
    return { kind: "permission_resolved", requestId: event.requestId };
  }
  if (event.type !== "permission_requested" && !isTurnTerminalEvent(event)) return null;
  const agent = readAgent();
  if (!agent) return null;
  if (event.type === "permission_requested") {
    return { kind: "permission_requested", agent, request: event.request };
  }
  return { kind: "turn_ended", agent, event };
}
