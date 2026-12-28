import { useCallback, useSyncExternalStore } from "react";
import {
  getHostRuntimeStore,
  useHostRuntimeClient,
  useHostRuntimeIsConnected,
} from "@/runtime/host-runtime";

export interface UnarchiveAgentTarget {
  serverId: string;
  agentId: string;
}

export function isAgentUnarchiving({ serverId, agentId }: UnarchiveAgentTarget): boolean {
  const trimmedServer = serverId.trim();
  const trimmedAgent = agentId.trim();
  if (!trimmedServer || !trimmedAgent) {
    return false;
  }
  return getHostRuntimeStore().isAgentUnarchiving(trimmedServer, trimmedAgent);
}

export async function unarchiveAgent(input: {
  serverId: string;
  agentId: string;
  optimisticProjection?: boolean;
  onRefreshed?: (result: { historyDiverged?: boolean }) => void;
}): Promise<boolean> {
  const runtime = getHostRuntimeStore();
  const serverId = input.serverId.trim();
  const agentId = input.agentId.trim();
  if (!serverId || !agentId || runtime.isAgentUnarchiving(serverId, agentId)) {
    return false;
  }

  let capturedError: unknown = null;
  let hasError = false;
  runtime.setAgentArchiveDesired(serverId, agentId, "active", {
    immediate: true,
    optimisticProjection: input.optimisticProjection ?? false,
    onHistoryDiverged: () => input.onRefreshed?.({ historyDiverged: true }),
    onError: (error) => {
      capturedError = error;
      hasError = true;
    },
  });
  await runtime.whenAgentArchiveSettled(serverId, agentId);
  if (hasError) {
    throw capturedError;
  }
  return true;
}

export function useUnarchiveAgent({ serverId, agentId }: UnarchiveAgentTarget) {
  const client = useHostRuntimeClient(serverId);
  const isConnected = useHostRuntimeIsConnected(serverId);
  const subscribe = useCallback(
    (listener: () => void) => getHostRuntimeStore().subscribeAgentArchive(listener),
    [],
  );
  const read = useCallback(() => isAgentUnarchiving({ serverId, agentId }), [agentId, serverId]);
  const isUnarchiving = useSyncExternalStore(subscribe, read, read);

  const unarchive = useCallback(
    async (options?: {
      onRefreshed?: (result: { historyDiverged?: boolean }) => void;
    }): Promise<boolean> => {
      if (!client || !isConnected) {
        return false;
      }
      return unarchiveAgent({
        serverId,
        agentId,
        optimisticProjection: false,
        onRefreshed: options?.onRefreshed,
      });
    },
    [agentId, client, isConnected, serverId],
  );

  return {
    unarchive,
    isUnarchiving,
    isConnected,
    canUnarchive: Boolean(client && isConnected && !isUnarchiving),
  };
}
