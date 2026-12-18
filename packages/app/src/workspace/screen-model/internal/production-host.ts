import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import {
  closeWorkspacePane,
  closeWorkspaceTab,
  closeWorkspaceTabs,
  reopenClosedWorkspaceTab,
} from "@/workspace-tabs/close";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import type { WorkspaceHostPort } from "./commands";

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

export function createWorkspaceHostPort(input: { onUserAction: () => void }): WorkspaceHostPort {
  return {
    layout: useWorkspaceLayoutStore,
    revealTab: revealWorkspaceTab,
    tabs: PRODUCTION_TAB_CLOSE_HOST,
    onUserAction: input.onUserAction,
    scheduleNextFrame: scheduleAnimationFrame,
  };
}
