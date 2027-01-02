import {
  planApprovalRow,
  promptPlanApproval,
  type AcpRequestContext,
  type AcpToolCallSnapshot,
  type AcpToolCallTimelineResult,
} from "@getpaseo/plugin/server/acp";
import type { ProviderPermissionResponse } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { toolCallText } from "./tool-calls.js";

const requestSchema = z.object({
  toolCallId: z.string(),
  planContent: z.string().nullish(),
});

// Grok keeps the plan file's YAML header in `planContent`.
function planMarkdown(content: string): string {
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
  return body || content;
}

function planReply(response: ProviderPermissionResponse): Record<string, string> {
  if (response.behavior === "allow") return { outcome: "approved" };
  // Dismiss carries the app's own wording as its message, which is not feedback on the plan.
  // An interrupting denial asks Grok to stop, and a revision would keep it going.
  const stop = response.selectedActionId === "dismiss" || response.interrupt === true;
  const feedback = stop ? undefined : response.message?.trim();
  return feedback ? { outcome: "revise", feedback } : { outcome: "abandoned" };
}

/** Shows Grok's plan on the plan card and leaves the answered card in the timeline. */
export async function approveGrokPlan(params: unknown, context: AcpRequestContext) {
  const { toolCallId, planContent } = requestSchema.parse(params);
  const plan = planMarkdown(planContent ?? "");
  const { response } = await promptPlanApproval(context, {
    id: `plan:${toolCallId}`,
    text: plan,
  });
  return planReply(response);
}

/**
 * Grok's `CreatePlan` call is the same plan as the card, so it never gets a row of its own. Once it
 * finishes it stands in for the card, which is what a reloaded session has.
 */
export function grokPlanTimeline(call: AcpToolCallSnapshot): AcpToolCallTimelineResult | undefined {
  if (call.name !== "CreatePlan") return undefined;
  const finished = call.status === "completed" || call.status === "failed";
  const plan = finished ? toolCallText(call.content) : undefined;
  // A failure with no plan to show keeps Grok's own row, which carries the error.
  if (call.status === "failed" && !plan) return undefined;
  if (!plan) return { items: [] };
  const outcome = call.status === "completed" ? "approved" : "rejected";
  return { items: [planApprovalRow({ id: `plan:${call.id}`, text: plan, outcome })] };
}
