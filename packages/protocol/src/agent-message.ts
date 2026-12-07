import { z } from "zod";

/** Semantic provenance, independent of provider envelopes and timeline presentation. */
export const AgentMessageSchema = z.object({
  event: z.enum(["message", "finished", "errored", "permission-required", "closed"]),
  sender: z.object({
    id: z.string().min(1),
    serverId: z.string().min(1).optional(),
    title: z.string().min(1).optional(),
  }),
  text: z.string(),
});

export type AgentMessage = z.infer<typeof AgentMessageSchema>;

export const DaemonAgentMessagesConfigSchema = z.object({
  defaultBehavior: z.enum(["queue", "steer"]).optional(),
  defaultNotifyOnFinish: z.boolean().optional(),
});
