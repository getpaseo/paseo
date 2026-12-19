import * as Clipboard from "expo-clipboard";
import { getIsElectron } from "@/constants/platform";
import { createWorkspaceBrowser, getBrowserRecord } from "@/desktop/browser/store";
import { useSessionStore } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  closeWorkspacePane,
  closeWorkspaceTab,
  closeWorkspaceTabs,
  reopenClosedWorkspaceTab,
} from "@/workspace-tabs/close";
import { openExplorerSidebarView, toggleExplorerSidebar } from "@/workspace-tabs/explorer-sidebar";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import {
  openPreferredWorkspaceTarget,
  openWorkspaceTargetBeside,
} from "@/workspace-tabs/open-beside";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceHostPort } from "./host";

const PRODUCTION_TAB_CLOSE_HOST = {
  closeTab: closeWorkspaceTab,
  closeTabs: closeWorkspaceTabs,
  closePane: closeWorkspacePane,
  reopenClosedTab: reopenClosedWorkspaceTab,
};

function scheduleAnimationFrame(callback: () => void): () => void {
  const handle = requestAnimationFrame(callback);
  return () => {
    cancelAnimationFrame(handle);
  };
}

function createBrowser(input?: { url?: string; sourceBrowserId?: string }): string {
  const sourceRecord = input?.sourceBrowserId ? getBrowserRecord(input.sourceBrowserId) : null;
  const { browserId } = createWorkspaceBrowser({
    ...(input?.url !== undefined ? { initialUrl: input.url } : {}),
    ...(sourceRecord?.profileSlug ? { profileSlug: sourceRecord.profileSlug } : {}),
    ...(sourceRecord?.routingMode ? { routingMode: sourceRecord.routingMode } : {}),
  });
  return browserId;
}

export function createWorkspaceHostPort(input: {
  workspace: WorkspaceRef;
  onUserAction: () => void;
  notify: WorkspaceHostPort["notify"];
  translate: WorkspaceHostPort["translate"];
}): WorkspaceHostPort {
  return {
    layout: useWorkspaceLayoutStore,
    revealTab: revealWorkspaceTab,
    tabs: PRODUCTION_TAB_CLOSE_HOST,
    onUserAction: input.onUserAction,
    scheduleNextFrame: scheduleAnimationFrame,
    notify: input.notify,
    translate: input.translate,
    clipboard: { copy: (text) => Clipboard.setStringAsync(text).then(() => undefined) },
    agents: {
      resumeSource(agentId) {
        const agent =
          useSessionStore.getState().sessions[input.workspace.serverId]?.agents?.get(agentId) ??
          null;
        const sessionId = agent?.runtimeInfo?.sessionId ?? agent?.persistence?.sessionId ?? null;
        return agent && sessionId ? { provider: agent.provider, sessionId } : null;
      },
    },
    browsers: { isSupported: getIsElectron, create: createBrowser },
    explorer: { toggle: toggleExplorerSidebar, openView: openExplorerSidebarView },
    openTarget: { preferred: openPreferredWorkspaceTarget, beside: openWorkspaceTargetBeside },
  };
}
