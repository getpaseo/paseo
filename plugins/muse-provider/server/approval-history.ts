import { z } from "zod";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import { MspConnection } from "./connection.js";
import { pageSchema, itemNotificationSchema, type WireItem } from "./wire.js";

const requestSchema = z.object({
  approvalId: z.string(),
  toolName: z.string().optional(),
  subject: z
    .object({
      command: z.string().optional(),
      path: z.string().optional(),
      host: z.string().optional(),
    })
    .optional(),
});
export const resolutionSchema = z.object({
  approvalId: z.string(),
  itemId: z.string().optional(),
  decision: z.string().optional(),
  resolvedBy: z.string().optional(),
  stageEvidence: z.array(z.object({ argv: z.array(z.string()).optional() })).optional(),
});
type Request = z.infer<typeof requestSchema>;
type Resolution = z.infer<typeof resolutionSchema>;
export interface HistoricalDecision {
  approvalId: string;
  itemId?: string;
  item: ProviderTimelineItem;
}

const decisionLabels: Record<string, string> = {
  approved: "Approved",
  approvedForSession: "Approved for session",
  approvedPolicyAmendment: "Approved policy amendment",
  denied: "Denied",
  deniedPolicyAmendment: "Denied policy amendment",
  timedOut: "Timed out",
  abort: "Aborted",
};
const actors: Record<string, string> = {
  user: "user",
  policy: "policy",
  llmJudge: "approval judge",
};

export function describeDecision(
  resolution: Resolution,
  request?: Request,
): HistoricalDecision | undefined {
  if (!resolution.decision) return;
  const subject = request?.subject;
  const command =
    subject?.command ||
    subject?.path ||
    subject?.host ||
    resolution.stageEvidence
      ?.map((stage) => stage.argv?.join(" "))
      .filter(Boolean)
      .join(" · ");
  const target = [request?.toolName, command].filter(Boolean).join(" · ");
  const outcome = decisionLabels[resolution.decision] ?? resolution.decision;
  const actor = resolution.resolvedBy && (actors[resolution.resolvedBy] ?? resolution.resolvedBy);
  return {
    approvalId: resolution.approvalId,
    itemId: resolution.itemId,
    item: {
      id: "muse-approval:" + resolution.approvalId,
      type: "notification",
      level: "info",
      message: [outcome + (actor ? " by " + actor : ""), target].filter(Boolean).join(" · "),
    },
  };
}

// Inline history folds tool calls, but approval decisions live in the durable view.
// Never send a historical request through the live permission handler.
export async function readApprovalHistory(
  host: MspConnection,
  sessionId: string,
  head: string,
  collectItems: boolean,
) {
  const requests = new Map<string, Request>();
  const decisions = new Map<string, HistoricalDecision>();
  const items = new Map<string, WireItem>();
  function observe(method: string, params: Record<string, unknown>): void {
    if (method === "approval/requested" || method === "approval/updated") {
      const request = requestSchema.safeParse(params);
      if (request.success) requests.set(request.data.approvalId, request.data);
    } else if (method === "approval/resolved") {
      const resolution = resolutionSchema.safeParse(params);
      if (resolution.success && !decisions.has(resolution.data.approvalId)) {
        const decision = describeDecision(
          resolution.data,
          requests.get(resolution.data.approvalId),
        );
        if (decision) decisions.set(decision.approvalId, decision);
        requests.delete(resolution.data.approvalId);
      }
    } else if (
      collectItems &&
      ["item/started", "item/updated", "item/completed"].includes(method)
    ) {
      const parsed = itemNotificationSchema.safeParse(params);
      if (parsed.success) items.set(parsed.data.item.itemId, parsed.data.item);
    }
  }
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (;;) {
    const page: z.infer<typeof pageSchema> = await host.request(
      "view/page",
      { sessionId, cursor, direction: "forward", limit: 1000 },
      pageSchema,
    );
    for (const { method, params } of page.events) {
      if (params.sessionId && params.sessionId !== sessionId) continue;
      observe(method, params);
      if (params.viewCursor === head) return { decisions, items };
    }
    if (!page.events.length || !page.nextCursor || seenCursors.has(page.nextCursor)) break;
    cursor = page.nextCursor;
    seenCursors.add(cursor);
  }
  return { decisions, items };
}
