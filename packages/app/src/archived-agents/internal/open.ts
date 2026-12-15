import { findPaneContainingTab, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import type { ArchivedAgent } from "./fetch";

/** Opens an archived agent as a tab in its workspace, read-only, without unarchiving it. */
export function openArchivedAgent(agent: ArchivedAgent): void {
  navigateToAgent({
    serverId: agent.serverId,
    agentId: agent.id,
    workspaceId: agent.workspaceId,
    pin: true,
  });
}

/** Opens an archived agent in place of a New tab launcher, read-only, without unarchiving it. */
export function openArchivedAgentInTab(input: {
  serverId: string;
  workspaceId: string;
  agentId: string;
  replaceTabId: string;
}): void {
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: input.serverId,
    workspaceId: input.workspaceId,
  });
  if (!workspaceKey) return;

  const store = useWorkspaceLayoutStore.getState();
  const layout = store.layoutByWorkspace[workspaceKey];
  const pane = layout ? findPaneContainingTab(layout.root, input.replaceTabId) : null;
  const openedTabId = store.openTab({
    workspaceKey,
    target: { kind: "agent", agentId: input.agentId },
    intent: "reveal",
    pin: true,
    ...(pane
      ? {
          placement: { mode: "pane", paneId: pane.id },
          insertionPosition: { afterTabId: input.replaceTabId },
        }
      : {}),
  });
  if (openedTabId && openedTabId !== input.replaceTabId) {
    store.closeTab(workspaceKey, input.replaceTabId);
  }
}
