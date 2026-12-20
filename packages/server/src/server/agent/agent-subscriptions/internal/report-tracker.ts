import {
  getPaseoToolLeafName,
  normalizeToolName,
} from "@getpaseo/protocol/tool-name-normalization";
import type { ToolCallTimelineItem } from "../../agent-sdk-types.js";

export type SubscriptionActivityEvent =
  | { type: "turn_started" }
  | { type: "turn_completed" }
  | {
      type: "tool_call";
      callId: string;
      name: string;
      status: ToolCallTimelineItem["status"];
    };

export interface ReportTracker {
  /** The watched target sent an agent message to its subscriber during this turn. */
  markReported(): void;
  /** Live target stream activity that shows whether substantive work continued after reporting. */
  onActivity(event: SubscriptionActivityEvent): void;
  /** True when the target already messaged its subscriber and started no further tool work since. */
  isReported(): boolean;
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
 * Tracks whether a watched target already reported directly to its subscriber at the end of its
 * current turn. A target that calls `send_agent_prompt` and wraps up does not need a duplicate
 * `finished` wakeup; a target that runs further tools or starts a new turn clears the mark so its
 * later completion still fires. Durable subscriptions remain active regardless.
 */
export function createReportTracker(options: { remote: boolean }): ReportTracker {
  let reported = false;
  let workedAfterReport = false;
  // Only a turn_started after a completed turn resets per-turn state. Ignoring the first turn's
  // turn_started prevents a late remote observation frame from clearing a report that already
  // arrived over the send route.
  let turnEnded = false;
  let awaitingSendTool = false;
  const activeToolCalls = new Set<string>();
  const activeSendCalls = new Set<string>();

  return {
    markReported() {
      reported = true;
      workedAfterReport = false;
      turnEnded = false;
      awaitingSendTool = options.remote && activeSendCalls.size === 0;
    },
    onActivity(event) {
      if (event.type === "turn_completed") {
        turnEnded = true;
        return;
      }
      if (event.type === "turn_started") {
        if (!turnEnded) return;
        turnEnded = false;
        reported = false;
        workedAfterReport = false;
        awaitingSendTool = false;
        activeToolCalls.clear();
        activeSendCalls.clear();
        return;
      }
      if (isSendAgentPromptTool(event.name)) {
        if (event.status === "running") activeSendCalls.add(event.callId);
        else activeSendCalls.delete(event.callId);
        if (awaitingSendTool) {
          awaitingSendTool = false;
          workedAfterReport = false;
        }
        return;
      }
      if (event.status === "running") {
        activeToolCalls.add(event.callId);
        if (reported) workedAfterReport = true;
      } else {
        const wasActive = activeToolCalls.delete(event.callId);
        if (!wasActive && reported) workedAfterReport = true;
      }
    },
    isReported() {
      return reported && !workedAfterReport;
    },
  };
}
