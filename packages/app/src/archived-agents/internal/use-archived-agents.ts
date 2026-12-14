import { useHostFeature } from "@/runtime/host-features";

export interface WorkspaceRef {
  serverId: string;
  workspaceId: string;
}

/**
 * Whether the workspace's host can list only its archived agents. A host without the filter would
 * answer with its active agents too, so the feature is absent there.
 */
export function useCanListArchivedAgents(serverId: string | null): boolean {
  // COMPAT(archivedAgentsFilter): added in v0.21.0, remove gate after 2027-06-08.
  return useHostFeature(serverId, "archivedAgentsFilter");
}
