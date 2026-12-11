import { create } from "zustand";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { navigateToWorkspace } from "@/stores/navigation-active-workspace-store";
import { usePanelStore } from "@/stores/panel-store";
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
  } else {
    navigateToWorkspace({ serverId, workspaceId });
  }
  // The host's workspace list leaves an archived workspace out, so navigation defers its tab and
  // reveals nothing: on a phone, show it over whatever was opened to choose it.
  usePanelStore.getState().showMobileAgent();
}

/** The keys of the workspaces being unarchived, so a row that remounts still shows the restore. */
const useUnarchiving = create<{ keys: ReadonlySet<string> }>(() => ({ keys: new Set() }));

function markUnarchiving(workspaceKey: string, unarchiving: boolean): void {
  useUnarchiving.setState(({ keys }) => {
    const next = new Set(keys);
    if (unarchiving) next.add(workspaceKey);
    else next.delete(workspaceKey);
    return { keys: next };
  });
}

export async function unarchiveWorkspace(workspace: ArchivedWorkspace): Promise<void> {
  markUnarchiving(workspace.key, true);
  try {
    const client = getHostRuntimeStore().getClient(workspace.serverId);
    if (!client) throw new Error("The host disconnected before the workspace could be unarchived.");
    await client.restoreWorkspace(workspace.workspaceId);
    refreshArchivedWorkspaces(workspace.serverId);
  } finally {
    markUnarchiving(workspace.key, false);
  }
}

/** Whether the workspace is being unarchived, wherever the restore was started. */
export function useWorkspaceUnarchiving(workspaceKey: string): boolean {
  return useUnarchiving((state) => state.keys.has(workspaceKey));
}
