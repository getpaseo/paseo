import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import type { ArchivedWorkspace } from "./hosts";
import { refreshArchivedWorkspaces } from "./live-hosts";

/** Opens an archived workspace without unarchiving it: on its latest chat, when it has one. */
export function openArchivedWorkspace(
  workspace: ArchivedWorkspace,
  agentId: string | undefined = workspace.agents[0]?.id,
): void {
  const { serverId, workspaceId } = workspace;
  if (agentId) {
    navigateToAgent({ serverId, agentId, workspaceId, pin: true });
    return;
  }
  navigateToWorkspace({ serverId, workspaceId });
}

export async function unarchiveWorkspace(workspace: ArchivedWorkspace): Promise<void> {
  const client = getHostRuntimeStore().getClient(workspace.serverId);
  if (!client) throw new Error("The host disconnected before the workspace could be unarchived.");
  await client.restoreWorkspace(workspace.workspaceId);
  refreshArchivedWorkspaces(workspace.serverId);
}
