import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useSyncExternalStore } from "react";
import type { PluginExecutionDecision } from "./storage";
import {
  PluginExecutionApprovals,
  type PluginExecutionApprovalQueueState,
  type PluginExecutionApprovalRequest,
} from "./store";

export type {
  PluginExecutionApprovalQueueState,
  PluginExecutionApprovalRequest,
  PluginExecutionDecision,
};
export { PluginExecutionApprovals };

export const pluginExecutionApprovals = new PluginExecutionApprovals(AsyncStorage);

export function usePluginExecutionApprovalQueue(): PluginExecutionApprovalQueueState {
  return useSyncExternalStore(
    pluginExecutionApprovals.subscribe,
    pluginExecutionApprovals.getQueueState,
    pluginExecutionApprovals.getQueueState,
  );
}

export function usePluginExecutionDecision(
  serverId: string,
  pluginId: string,
): PluginExecutionDecision | null {
  const read = useCallback(
    () => pluginExecutionApprovals.getDecision(serverId, pluginId),
    [pluginId, serverId],
  );
  return useSyncExternalStore(pluginExecutionApprovals.subscribe, read, read);
}
