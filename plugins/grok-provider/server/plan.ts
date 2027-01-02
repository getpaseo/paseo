import type {
  AcpRequestContext,
  AcpToolCallSnapshot,
  AcpToolCallTimelineResult,
} from "@getpaseo/plugin/server/acp";
import type {
  ProviderPermissionResponse,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { toolCallText } from "./tool-calls.js";

const requestSchema = z.object({
  toolCallId: z.string(),
  planContent: z.string().nullish(),
});

const ABANDONED = { outcome: "abandoned" };

type PlanOutcome = "approved" | "rejected" | "canceled";

// Grok keeps the plan file's YAML header in `planContent`.
function planMarkdown(content: string): string {
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "").trim();
  return body || content;
}

// The app draws `plan_approval` as the plan card. The card has its own ID so that a row Grok keeps
// for `CreatePlan` itself never replaces it.
function planRow({
  toolCallId,
  text,
  outcome,
}: {
  toolCallId: string;
  text: string;
  outcome: PlanOutcome;
}): ProviderTimelineItem {
  const id = `plan:${toolCallId}`;
  const row = {
    type: "tool_call",
    id,
    callId: id,
    name: "plan_approval",
    detail: { type: "plan", text },
    error: null,
  } as const;
  if (outcome === "canceled") return { ...row, status: "canceled" };
  return { ...row, status: "completed", metadata: { approved: outcome === "approved" } };
}

interface Decision {
  outcome: PlanOutcome;
  reply: Record<string, string>;
}

function decide(response: ProviderPermissionResponse): Decision {
  if (response.behavior === "allow") {
    return { outcome: "approved", reply: { outcome: "approved" } };
  }
  // Dismiss carries the app's own wording as its message, which is not feedback on the plan.
  // An interrupting denial asks Grok to stop, and a revision would keep it going.
  const stop = response.selectedActionId === "dismiss" || response.interrupt === true;
  const feedback = stop ? undefined : response.message?.trim();
  if (feedback) {
    return { outcome: "rejected", reply: { outcome: "revise", feedback } };
  }
  // A stopped turn or closed session denies without naming an action or a message.
  const withdrawn = response.selectedActionId === undefined && response.message === undefined;
  return { outcome: withdrawn ? "canceled" : "rejected", reply: ABANDONED };
}

/** Shows Grok's plan on the plan card and leaves the answered card in the timeline. */
async function approveGrokPlan(params: unknown, context: AcpRequestContext) {
  const { toolCallId, planContent } = requestSchema.parse(params);
  const plan = planMarkdown(planContent ?? "");
  const response = await context.promptPermission({
    name: "plan_approval",
    kind: "plan",
    title: "Plan",
    input: { plan },
    metadata: { planText: plan },
    actions: [
      { id: "dismiss", label: "Dismiss", behavior: "deny", variant: "danger", intent: "dismiss" },
      {
        id: "implement",
        label: "Implement",
        behavior: "allow",
        variant: "primary",
        intent: "implement",
      },
    ],
  });
  const { outcome, reply } = decide(response);
  context.emit({ type: "timeline", item: planRow({ toolCallId, text: plan, outcome }) });
  return reply;
}

export const grokPlanRequest = { answer: approveGrokPlan, refusal: ABANDONED };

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
  return { items: [planRow({ toolCallId: call.id, text: plan, outcome })] };
}
