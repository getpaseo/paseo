import { collectAllTabs, useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { workspaceTabTargetsEqual } from "@/workspace-tabs/identity";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { retainProviderSubagentTimeline } from "./provider-store";

const retainedTabs = new Set<string>();
const noop = () => {};

/** An open tab keeps its loaded transcript when its view is unmounted. */
export function retainWorkspaceSubagentTranscript({
  serverId,
  workspaceId,
  tabId,
  parentAgentId,
  subagentId,
}: {
  serverId: string;
  workspaceId: string;
  tabId: string;
  parentAgentId: string;
  subagentId: string;
}): () => void {
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const target = { kind: "provider_subagent", parentAgentId, subagentId } as const;
  const isOpen = (state: ReturnType<typeof useWorkspaceLayoutStore.getState>) => {
    if (!workspaceKey) return false;
    const layout = state.layoutByWorkspace[workspaceKey];
    const openTabs = layout ? collectAllTabs(layout.root) : [];
    const tab =
      openTabs.find((openTab) => openTab.tabId === tabId) ??
      state.sheetsByWorkspace[workspaceKey]?.find((sheet) => sheet.tab.tabId === tabId)?.tab;
    return tab !== undefined && workspaceTabTargetsEqual(tab.target, target);
  };

  const key = JSON.stringify([workspaceKey, tabId, parentAgentId, subagentId]);
  if (retainedTabs.has(key)) return noop;

  const release = retainProviderSubagentTimeline(serverId, parentAgentId, subagentId);
  // Transient previews have no tab in the layout store and live as long as their view.
  if (!isOpen(useWorkspaceLayoutStore.getState())) return release;

  retainedTabs.add(key);
  const unsubscribe = useWorkspaceLayoutStore.subscribe((state, previous) => {
    if (
      workspaceKey &&
      state.layoutByWorkspace[workspaceKey] === previous.layoutByWorkspace[workspaceKey] &&
      state.sheetsByWorkspace[workspaceKey] === previous.sheetsByWorkspace[workspaceKey]
    )
      return;
    if (isOpen(state)) return;
    unsubscribe();
    retainedTabs.delete(key);
    release();
  });
  return noop;
}
