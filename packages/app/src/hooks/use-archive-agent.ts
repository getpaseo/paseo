import { useCallback, useMemo, useSyncExternalStore } from "react";
import { getHostRuntimeStore } from "@/runtime/host-runtime";

export interface ArchiveAgentInput {
  serverId: string;
  agentId: string;
}

const EMPTY_PENDING_ARCHIVE_AGENT_IDS = new Set<string>();

export function toArchiveKey(input: ArchiveAgentInput): string {
  const serverId = input.serverId.trim();
  const agentId = input.agentId.trim();
  if (!serverId || !agentId) {
    return "";
  }
  return `${serverId}:${agentId}`;
}

export function selectPendingArchiveAgentIds(
  pendingKeys: ReadonlySet<string>,
  serverId: string,
): ReadonlySet<string> {
  const normalizedServerId = serverId.trim();
  if (!normalizedServerId) {
    return EMPTY_PENDING_ARCHIVE_AGENT_IDS;
  }

  const prefix = `${normalizedServerId}:`;
  let agentIds: string[] | null = null;
  for (const key of pendingKeys) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const agentId = key.slice(prefix.length);
    if (!agentId) {
      continue;
    }
    agentIds ??= [];
    agentIds.push(agentId);
  }

  if (!agentIds || agentIds.length === 0) {
    return EMPTY_PENDING_ARCHIVE_AGENT_IDS;
  }
  return new Set(agentIds);
}

export function isAgentArchiving(input: ArchiveAgentInput): boolean {
  const serverId = input.serverId.trim();
  const agentId = input.agentId.trim();
  if (!serverId || !agentId) {
    return false;
  }
  return getHostRuntimeStore().isAgentArchiving(serverId, agentId);
}

export function usePendingArchiveAgentKeys(): ReadonlySet<string> {
  const subscribe = useCallback(
    (listener: () => void) => getHostRuntimeStore().subscribeAgentArchive(listener),
    [],
  );
  const getSnapshot = useCallback(() => getHostRuntimeStore().getPendingArchiveAgentKeys(), []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function usePendingArchiveAgentIds(serverId: string): ReadonlySet<string> {
  const pendingKeys = usePendingArchiveAgentKeys();
  return useMemo(
    () => selectPendingArchiveAgentIds(pendingKeys, serverId),
    [pendingKeys, serverId],
  );
}

/**
 * Archives an agent immediately through the host runtime archive reconciler.
 */
export async function archiveAgent(input: ArchiveAgentInput): Promise<void> {
  const serverId = input.serverId.trim();
  const agentId = input.agentId.trim();
  if (!serverId || !agentId) {
    return;
  }
  const runtime = getHostRuntimeStore();
  let capturedError: unknown = null;
  let hasError = false;
  runtime.setAgentArchiveDesired(serverId, agentId, "archived", {
    immediate: true,
    onError: (error) => {
      capturedError = error;
      hasError = true;
    },
  });
  await runtime.whenAgentArchiveSettled(serverId, agentId);
  if (hasError) {
    throw capturedError;
  }
}

export function useArchiveAgent() {
  const pendingKeys = usePendingArchiveAgentKeys();

  const archive = useCallback((input: ArchiveAgentInput): Promise<void> => archiveAgent(input), []);

  const isArchivingAgent = useCallback(
    (input: ArchiveAgentInput): boolean => {
      const key = toArchiveKey(input);
      return key ? pendingKeys.has(key) : false;
    },
    [pendingKeys],
  );

  return {
    archiveAgent: archive,
    isArchivingAgent,
  };
}
