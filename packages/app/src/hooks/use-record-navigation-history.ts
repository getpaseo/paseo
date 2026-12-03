import { useEffect } from "react";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { useNavigationHistoryStore } from "@/stores/navigation-history-store";

interface NavigationHistoryTab {
  descriptor: {
    tabId: string;
    target: WorkspaceTabTarget;
  };
}

interface RecordNavigationHistoryInput {
  serverId: string;
  workspaceId: string;
  enabled: boolean;
  /** Entries recorded before the layout hydrates would point at tabs that are about to change. */
  layoutHydrated: boolean;
  tab: NavigationHistoryTab | null;
}

/**
 * Records the active tab of the focused pane as the user moves through the workspace. It observes
 * the settled tab instead of individual call sites, so sidebar clicks, the Sessions list, tab
 * clicks, file links, new terminals/browsers, deep links, and plugin navigation all land here.
 */
export function useRecordNavigationHistory(input: RecordNavigationHistoryInput): void {
  const { serverId, workspaceId, enabled, layoutHydrated, tab } = input;
  const tabId = tab?.descriptor.tabId ?? null;
  const target = tab?.descriptor.target ?? null;

  useEffect(() => {
    if (!enabled || !layoutHydrated || !serverId || !workspaceId || !tabId || !target) {
      return;
    }
    useNavigationHistoryStore.getState().record({ serverId, workspaceId, tabId, target });
  }, [enabled, layoutHydrated, serverId, workspaceId, tabId, target]);
}
