import { useActivatedModel } from "@/synced-resource";
import { createAgentQueueModel, type AgentQueueModel, type AgentQueueSnapshot } from "./model";

export type { AgentQueueModel, AgentQueueSnapshot } from "./model";

/** Observes one agent's queue while the caller is mounted in an active panel. */
export function useAgentQueue(
  serverId: string,
  agentId: string,
): { model: AgentQueueModel; queue: AgentQueueSnapshot } {
  const { model, snapshot } = useActivatedModel(
    JSON.stringify([serverId, agentId]),
    (initialActive) => createAgentQueueModel({ serverId, agentId, initialActive }),
  );
  return { model, queue: snapshot };
}
