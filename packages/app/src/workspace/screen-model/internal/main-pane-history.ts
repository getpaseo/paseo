import { selectExplorerSidebarPaneId } from "@/stores/workspace-layout-store";
import type { WorkspaceLayoutStoreApi } from "./host";

export interface MainPaneHistory {
  /** The pane outside the Explorer sidebar that had focus last. */
  lastPaneId(): string | null;
  /** Records focus as it moves, until the returned function runs. */
  follow(): () => void;
}

export function createMainPaneHistory(
  workspaceKey: string,
  layout: WorkspaceLayoutStoreApi,
): MainPaneHistory {
  let lastPaneId: string | null = null;

  function record() {
    const state = layout.getState();
    const focusedPaneId = state.layoutByWorkspace[workspaceKey]?.focusedPaneId;
    if (focusedPaneId && focusedPaneId !== selectExplorerSidebarPaneId(state, workspaceKey)) {
      lastPaneId = focusedPaneId;
    }
  }

  return {
    lastPaneId: () => lastPaneId,
    follow() {
      record();
      return layout.subscribe(record);
    },
  };
}
