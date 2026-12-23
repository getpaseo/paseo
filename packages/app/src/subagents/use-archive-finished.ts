import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useToast } from "@/contexts/toast-context";
import { useHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import { toErrorMessage } from "@/utils/error-messages";
import {
  createArchiveFinishedSubagents,
  type ArchiveFinishedOutcome,
  type ArchiveFinishedState,
  type ArchiveFinishedSubagents,
} from "./archive-finished";
import type { SubagentRow } from "./select";

export type { ArchiveFinishedStatus } from "./archive-finished";

export interface UseArchiveFinishedSubagentsInput {
  serverId: string;
  parentAgentId: string;
  parentSubagentId?: string | null;
  rows: readonly SubagentRow[];
}

export interface ArchiveFinishedSubagentsCapability extends ArchiveFinishedState {
  archiveFinished: () => Promise<ArchiveFinishedOutcome>;
}

export function useArchiveFinishedSubagents({
  serverId,
  parentAgentId,
  parentSubagentId,
  rows,
}: UseArchiveFinishedSubagentsInput): ArchiveFinishedSubagentsCapability {
  const toast = useToast();
  const runtime = useHostRuntimeStore();
  const archiveFinished = useMemo<ArchiveFinishedSubagents>(
    () =>
      createArchiveFinishedSubagents(rows, {
        parentAgentId,
        getManagedSubagent: (address) => {
          const agent = useSessionStore
            .getState()
            .sessions[address.serverId]?.agents.get(address.agentId);
          if (!agent) return undefined;
          const parent = getParentAddressFromLabels(agent.labels, address.serverId);
          if (parent?.serverId !== serverId || parent.agentId !== parentAgentId) return undefined;
          return { ...agent, parentAgentId: parent.agentId };
        },
        archiveManagedSubagentsBatch: (items) => {
          runtime.setAgentArchiveDesiredBatch(
            items.map((item) => ({
              serverId: item.address.serverId,
              agentId: item.address.agentId,
              desired: "archived",
              onError: item.onError,
            })),
            { immediate: true },
          );
        },
        whenManagedSubagentSettled: (address) =>
          runtime.whenAgentArchiveSettled(address.serverId, address.agentId),
        archiveProviderSubagents: (ids) =>
          runtime.archiveProviderSubagents(serverId, parentAgentId, ids, {
            parentSubagentId,
          }),
        reportError: (error) => {
          toast.error(toErrorMessage(error));
        },
      }),
    // Seed this agent once. Later rows update the same model so a pending archive survives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [parentAgentId, parentSubagentId, runtime, serverId, toast],
  );
  const state = useSyncExternalStore(
    archiveFinished.subscribe,
    archiveFinished.getState,
    archiveFinished.getState,
  );

  useEffect(() => {
    archiveFinished.setRows(rows);
  }, [archiveFinished, rows]);

  return { ...state, archiveFinished: archiveFinished.archiveFinished };
}
