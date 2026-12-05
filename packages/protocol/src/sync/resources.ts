// Zero-Zod descriptors for the resources the daemon ships. Only type imports from messages.ts.
import type { QueuedAgentMessagePayload } from "../messages.js";
import { defineSyncCollection } from "./descriptor.js";

/** One agent's message queue, in delivery order, plus whether it waits for the next prompt. */
export const AgentQueueCollection = defineSyncCollection<
  "agent.queue",
  { agentId: string },
  QueuedAgentMessagePayload,
  { held: boolean }
>({
  prefix: "agent.queue",
  key: ({ agentId }) => agentId,
  itemId: (item) => item.id,
  compare: (left, right) => left.seq - right.seq,
});
