import { randomUUID } from "node:crypto";
import type { AcpRequestContext } from "@getpaseo/plugin/server/acp";
import type {
  ProviderPermissionResponse,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";

const requestSchema = z.object({
  toolCallId: z.string().optional(),
  name: z.string().nullish(),
  plan: z.string().nullish(),
  overview: z.string().nullish(),
});

type PlanOutcome = "approved" | "rejected" | "canceled";

const EMPTY_PLAN_FALLBACK = "The agent finished planning without writing a plan.";

function planRow({
  id,
  text,
  outcome,
}: {
  id: string;
  text: string;
  outcome: PlanOutcome;
}): ProviderTimelineItem {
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

function resolveOutcome(response: ProviderPermissionResponse): {
  outcome: PlanOutcome;
  reply: { outcome: { outcome: "accepted" | "cancelled" } };
} {
  if (response.behavior === "allow") {
    return { outcome: "approved", reply: { outcome: { outcome: "accepted" } } };
  }
  // A stopped turn or closed session denies without naming an action or a message.
  const withdrawn = response.selectedActionId === undefined && response.message === undefined;
  return {
    outcome: withdrawn ? "canceled" : "rejected",
    reply: { outcome: { outcome: "cancelled" } },
  };
}

/** Shows Cursor's `cursor/create_plan` request on the plan card and leaves a resolved row in the timeline. */
export async function approveCursorPlan(
  params: unknown,
  context: AcpRequestContext,
): Promise<{ outcome: { outcome: "accepted" | "cancelled" } }> {
  const { toolCallId, name, plan, overview } = requestSchema.parse(params);
  const text = plan?.trim() || overview?.trim() || EMPTY_PLAN_FALLBACK;
  const response = await context.promptPermission({
    name: "plan_approval",
    kind: "plan",
    title: name?.trim() || "Plan",
    input: { plan: text },
    metadata: { planText: text },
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
  const { outcome, reply } = resolveOutcome(response);
  const id = toolCallId ? `plan:${toolCallId}` : `plan:${randomUUID()}`;
  context.emit({ type: "timeline", item: planRow({ id, text, outcome }) });
  return reply;
}
