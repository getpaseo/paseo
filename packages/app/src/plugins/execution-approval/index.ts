import AsyncStorage from "@react-native-async-storage/async-storage";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { PluginExecutionDecision } from "./storage";
import {
  PluginExecutionApprovals,
  type PluginExecutionApprovalQueueState,
  type PluginExecutionApprovalRequest,
  type PluginExecutionCode,
  type PluginExecutionCodeVerdict,
} from "./store";

export type {
  PluginExecutionApprovalQueueState,
  PluginExecutionApprovalRequest,
  PluginExecutionCode,
  PluginExecutionCodeVerdict,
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

/**
 * Returns whether per-plugin client execution prompts are bypassed on this device,
 * or `null` while storage hydration is still in flight.
 */
export function usePluginExecutionApprovalBypass(): boolean | null {
  useEffect(() => {
    void pluginExecutionApprovals.load();
  }, []);
  return useSyncExternalStore(
    pluginExecutionApprovals.subscribe,
    pluginExecutionApprovals.getBypassState,
    pluginExecutionApprovals.getBypassState,
  );
}

/**
 * Returns true when turning bypass off is enforced in memory but clearing the persisted
 * bypass flag failed, so Settings can keep surfacing a retryable error across remounts.
 */
export function usePluginExecutionBypassDisableUnsaved(): boolean {
  return useSyncExternalStore(
    pluginExecutionApprovals.subscribe,
    pluginExecutionApprovals.isBypassDisableUnsaved,
    pluginExecutionApprovals.isBypassDisableUnsaved,
  );
}

/**
 * Returns the active per-plugin decision enforced on this device, or `null` when
 * unreviewed or when per-plugin approval prompts are bypassed on this device.
 */
export function usePluginExecutionDecision(
  serverId: string,
  pluginId: string,
): PluginExecutionDecision | null {
  const read = useCallback(
    () => pluginExecutionApprovals.getEffectiveDecision(serverId, pluginId),
    [pluginId, serverId],
  );
  return useSyncExternalStore(pluginExecutionApprovals.subscribe, read, read);
}

/**
 * Returns the hosts where `pluginId` is currently blocked on this device,
 * excluding hosts where approval prompts are bypassed or a prompt is queued.
 */
export function usePluginDeclinedServerIds(pluginId: string): readonly string[] {
  const read = useCallback(
    () => pluginExecutionApprovals.getDeclinedServerIds(pluginId),
    [pluginId],
  );
  return useSyncExternalStore(pluginExecutionApprovals.subscribe, read, read);
}
