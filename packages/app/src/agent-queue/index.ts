import { useMemo, useSyncExternalStore } from "react";
import { createHostAgentQueueModel } from "./host";
import type { AgentQueueModel, AgentQueueSnapshot } from "./model";

export type { AgentQueueModel, AgentQueueSnapshot } from "./model";

/** Observes one agent's queue for as long as the caller is mounted. */
export function useAgentQueue(
  serverId: string,
  agentId: string,
): { model: AgentQueueModel; queue: AgentQueueSnapshot } {
  const model = useMemo(() => createHostAgentQueueModel(serverId, agentId), [serverId, agentId]);
  const queue = useSyncExternalStore(model.subscribe, model.getSnapshot, model.getSnapshot);
  return { model, queue };
}
