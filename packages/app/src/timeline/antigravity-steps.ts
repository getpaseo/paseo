import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { z } from "zod";

const taskStatus = {
  pending: "pending",
  in_progress: "in_progress",
  done: "completed",
  completed: "completed",
  failed: "pending",
  skipped: "completed",
} as const;

const stepInput = z.object({
  steps: z.array(
    z.object({
      title: z.string().trim().min(1),
      status: z.enum(["pending", "in_progress", "done", "completed", "failed", "skipped"]),
    }),
  ),
});

// COMPAT(antigravityStepHistory): added December 2026. Remove once supported transcripts
// no longer contain agy's update_steps tool calls, including previously persisted rows.
export function isAntigravityStepCall(
  provider: string,
  item: AgentTimelineItem,
): item is Extract<AgentTimelineItem, { type: "tool_call" }> {
  return (
    provider === "antigravity" &&
    item.type === "tool_call" &&
    !item.mcp &&
    item.name === "update_steps"
  );
}

export function antigravityStepItem(provider: string, item: AgentTimelineItem): AgentTimelineItem {
  if (
    !isAntigravityStepCall(provider, item) ||
    item.status !== "completed" ||
    item.detail.type !== "unknown"
  )
    return item;
  const parsed = stepInput.safeParse(item.detail.input);
  if (!parsed.success) return item;
  const occurrences = new Map<string, number>();
  return {
    type: "todo",
    items: parsed.data.steps.map(({ title, status }) => {
      const occurrence = (occurrences.get(title) ?? 0) + 1;
      occurrences.set(title, occurrence);
      const normalized = taskStatus[status];
      return {
        id: JSON.stringify([title, occurrence]),
        text: status === "skipped" || status === "failed" ? `${title} (${status})` : title,
        status: normalized,
        completed: normalized === "completed",
      };
    }),
  };
}
