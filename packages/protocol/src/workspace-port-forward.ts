import { z } from "zod";

const forwardId = z.string().min(1).max(255);
const scope = z.object({ serverId: forwardId, workspaceId: forwardId });
const port = z.number().int().min(1).max(65535);
const endpoint = z.object({ terminalId: forwardId, port });
const target = z.union([
  z.string().trim().min(1),
  z.object({
    via: z.string().trim().min(1),
    serverId: forwardId,
    originServerId: forwardId.optional(),
    originPassword: z.string().optional(),
  }),
]);

export const workspacePortForwardRequestSchema = z.discriminatedUnion("action", [
  scope.extend({ ...endpoint.shape, action: z.literal("get") }),
  scope.extend({ ...endpoint.shape, action: z.literal("stop") }),
  scope.extend({ ...endpoint.shape, action: z.literal("start"), target }),
  scope.extend({ action: z.literal("prune"), endpoints: z.array(endpoint).max(4096) }),
]);

export const workspacePortForwardResponseSchema = port.nullable();
export type WorkspacePortForwardRequest = z.infer<typeof workspacePortForwardRequestSchema>;
export type WorkspacePortForwardResponse = z.infer<typeof workspacePortForwardResponseSchema>;
export type WorkspacePortForwardScope = z.infer<typeof scope>;
export type WorkspacePortForwardEndpoint = z.infer<typeof endpoint>;
