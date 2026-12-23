import { useSyncExternalStore } from "react";
import { useWorkspaceSwitchSubscription } from "@/mobile-panels/switch-cover";
import { useActivatedStore } from "@/sync";
import { createAgentQueueModel, type AgentQueueModel, type AgentQueueSnapshot } from "./model";

export type { AgentQueueModel, AgentQueueSnapshot } from "./model";
export { optimisticEnqueueAgentMessage } from "./overlays";

/** Observes one agent's queue while the caller is mounted in a visible panel. */
export function useAgentQueue(
  serverId: string,
  agentId: string,
): { model: AgentQueueModel; queue: AgentQueueSnapshot } {
  const model = useActivatedStore(JSON.stringify([serverId, agentId]), (active) =>
    createAgentQueueModel({ serverId, agentId, initialActive: active }),
  );
  const subscribe = useWorkspaceSwitchSubscription(model.subscribe);
  const queue = useSyncExternalStore(subscribe, model.getSnapshot, model.getSnapshot);
  return { model, queue };
}
