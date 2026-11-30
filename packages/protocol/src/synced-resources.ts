import type { AgentQueueState } from "./messages.js";
import { createSyncedResourceDescriptor } from "./synced-resource-descriptor.js";

/** Zero-Zod runtime descriptor for the per-agent message queue resource. */
export const AgentQueueResource = createSyncedResourceDescriptor<
  "agent.queue",
  { agentId: string },
  AgentQueueState
>({
  prefix: "agent.queue",
  scopeKeys: ["agentId"],
});
