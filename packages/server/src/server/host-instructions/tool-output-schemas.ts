import { z } from "zod";
import { SummaryPage } from "./activity-summary.js";

export const HostInstructionConversationTarget = z.object({
  agentId: z.string(),
  workspaceId: z.string(),
  workspaceName: z.string().optional(),
  title: z.string().optional(),
});
export type HostInstructionConversationTarget = z.infer<typeof HostInstructionConversationTarget>;

export const HostInstructionTargetsSchema = z.object({
  targets: z.array(HostInstructionConversationTarget.extend({ destinationId: z.string() })),
  nextPages: z.array(z.object({ serverId: z.string(), afterAgentId: z.string() })).optional(),
});

export const HostActivitySummariesSchema = z.union([
  z.object({
    registrations: z.array(z.object({ serverId: z.string(), workspaceId: z.string().optional() })),
    truncated: z.boolean(),
    nextWorkspaceId: z.string().optional(),
    unavailable: z.array(z.string()).optional(),
  }),
  z.object({
    serverId: z.string(),
    workspaceId: z.string(),
    coverage: z.enum(["denied", "unknown"]),
  }),
  SummaryPage.extend({
    serverId: z.string(),
    workspaceId: z.string(),
    coverage: z.literal("available"),
  }),
]);
