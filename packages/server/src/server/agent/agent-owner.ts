import { z } from "zod";

export const HubTriggerExecutionOwnerSchema = z.object({
  kind: z.literal("hub-trigger"),
  hubOrigin: z.url(),
  daemonId: z.uuid(),
  organizationId: z.uuid(),
  triggerId: z.uuid(),
  executionId: z.uuid(),
  runId: z.uuid(),
  configurationDigest: z.string().regex(/^[a-f0-9]{64}$/),
});

export const AgentOwnerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("daemon"),
    daemonId: z.string(),
    executionId: z.string(),
  }),
  HubTriggerExecutionOwnerSchema,
]);

export type AgentOwner = z.infer<typeof AgentOwnerSchema>;

export function getHubTriggerExecution(owner: AgentOwner | undefined) {
  return owner?.kind === "hub-trigger" ? owner : undefined;
}
export type DaemonAgentOwner = Extract<AgentOwner, { kind: "daemon" }>;

export function daemonExecutionKey(owner: DaemonAgentOwner): string {
  return `${owner.daemonId}\0${owner.executionId}`;
}
