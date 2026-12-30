import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import {
  collectAllTabs,
  findPaneById,
  type WorkspaceLayout,
} from "@/stores/workspace-layout-store";

export interface FocusedTabInfo {
  agentId: string | null;
  tabKind: string | null;
  tabTargetId: string | null;
  panelId: string | null;
}

function targetId(target: WorkspaceTabTarget): string | null {
  switch (target.kind) {
    case "agent":
      return target.agentId;
    case "provider_subagent":
      return target.subagentId;
    case "draft":
      return target.draftId;
    case "terminal":
      return target.terminalId;
    case "browser":
      return target.browserId;
    case "plugin":
      return target.panelId;
    case "setup":
      return target.workspaceId;
    case "commit_diff":
      return target.sha;
    case "file":
      return target.path ?? null;
    case "working_diff":
      return target.focusPath ?? null;
    default:
      return null;
  }
}

export function getFocusedTabInfo(layout: WorkspaceLayout | null): FocusedTabInfo {
  const empty: FocusedTabInfo = {
    agentId: null,
    tabKind: null,
    tabTargetId: null,
    panelId: null,
  };
  if (!layout) return empty;
  const pane = findPaneById(layout.root, layout.focusedPaneId);
  if (!pane?.focusedTabId) return empty;
  const tab = collectAllTabs(layout.root).find(
    (candidate) => candidate.tabId === pane.focusedTabId,
  );
  const target = tab?.target;
  if (!target) return empty;
  let agentId: string | null = null;
  if (target.kind === "agent") agentId = target.agentId;
  else if (target.kind === "plugin" && target.context === "agent") agentId = target.agentId;
  const panelId = target.kind === "plugin" ? `${target.pluginId}/${target.panelId}` : null;
  return {
    agentId,
    tabKind: target.kind,
    tabTargetId: targetId(target),
    panelId,
  };
}

export function getFocusedAgentId(layout: WorkspaceLayout | null): string | null {
  return getFocusedTabInfo(layout).agentId;
}
