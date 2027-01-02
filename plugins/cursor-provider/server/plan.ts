import { randomUUID } from "node:crypto";
import { promptPlanApproval, type AcpRequestContext } from "@getpaseo/plugin/server/acp";
import { z } from "zod";

const requestSchema = z.object({
  toolCallId: z.string().optional(),
  name: z.string().nullish(),
  plan: z.string().nullish(),
  overview: z.string().nullish(),
});

const EMPTY_PLAN_FALLBACK = "The agent finished planning without writing a plan.";

/** Shows Cursor's `cursor/create_plan` request on the plan card and leaves a resolved row in the timeline. */
export async function approveCursorPlan(
  params: unknown,
  context: AcpRequestContext,
): Promise<{ outcome: { outcome: "accepted" | "cancelled" } }> {
  const { toolCallId, name, plan, overview } = requestSchema.parse(params);
  const text = plan?.trim() || overview?.trim() || EMPTY_PLAN_FALLBACK;
  const id = toolCallId ? `plan:${toolCallId}` : `plan:${randomUUID()}`;
  const { outcome } = await promptPlanApproval(context, {
    id,
    title: name?.trim() || undefined,
    text,
  });
  return {
    outcome: { outcome: outcome === "approved" ? "accepted" : "cancelled" },
  };
}
