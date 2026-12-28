import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { RetainedPanel } from "@/components/retained-panel";
import { useIsCompactFormFactor } from "@/constants/layout";
import { mountedTabsPerPane } from "@/constants/resource-budget";
import { useModifiedPanelTabIds } from "@/panels/panel-instance-attributes";
import {
  useTabPanelRevision,
  WorkspacePaneContent,
} from "@/screens/workspace/workspace-pane-content";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useMountedTabs } from "@/screens/workspace/use-mounted-tabs";
import { workspaceTabTargetsEqual } from "@/workspace-tabs/identity";
import { RenderProfile } from "@/utils/render-profiler";
import { useWorkspaceScreenModel } from "@/workspace/context";
import type { WorkspaceRef } from "@/workspace/ref";

interface WorkspacePanelHostProps {
  paneId: string;
  tabs: WorkspaceTabDescriptor[];
  activeTabId: string | null;
  workspace: WorkspaceRef;
  isWorkspaceFocused: boolean;
  isPaneFocused: boolean;
  onFocusPane?: (paneId: string) => void;
  host: "main" | "explorer";
}

interface MountedTabProps {
  tab: WorkspaceTabDescriptor;
  paneId: string;
  visible: boolean;
  interactive: boolean;
  isWorkspaceFocused: boolean;
  onFocusPane?: (paneId: string) => void;
  host: WorkspacePanelHostProps["host"];
  workspaceKey: string;
}

const MountedTab = memo(function MountedTab({
  tab,
  paneId,
  visible,
  interactive,
  isWorkspaceFocused,
  onFocusPane,
  host,
  workspaceKey,
}: MountedTabProps) {
  const panelRevision = useTabPanelRevision(workspaceKey, tab.tabId);
  const isCompact = useIsCompactFormFactor();
  const handleFocusPane = useCallback(() => onFocusPane?.(paneId), [onFocusPane, paneId]);
  return (
    <RenderProfile id={`DesktopMountedTab:${tab.kind}:${tab.tabId}`}>
      <RetainedPanel active={visible}>
        <WorkspacePaneContent
          tab={tab}
          panelRevision={panelRevision}
          paneId={paneId}
          host={host}
          focusPaneBeforeOpen={!isCompact}
          isWorkspaceFocused={isWorkspaceFocused}
          isPaneFocused={interactive}
          onFocusPane={onFocusPane ? handleFocusPane : undefined}
        />
      </RetainedPanel>
    </RenderProfile>
  );
});

function useStableTabs(tabs: WorkspaceTabDescriptor[]) {
  const cacheRef = useRef(new Map<string, WorkspaceTabDescriptor>());
  const stableTabs = useMemo(() => {
    const next = new Map<string, WorkspaceTabDescriptor>();
    for (const tab of tabs) {
      const cached = cacheRef.current.get(tab.tabId);
      next.set(
        tab.tabId,
        cached &&
          cached.key === tab.key &&
          cached.kind === tab.kind &&
          cached.state === tab.state &&
          workspaceTabTargetsEqual(cached.target, tab.target)
          ? cached
          : tab,
      );
    }
    return next;
  }, [tabs]);
  useEffect(() => {
    cacheRef.current = stableTabs;
  }, [stableTabs]);
  return stableTabs;
}

/**
 * The tabs a pane keeps mounted, in mount order. A descriptor keeps its identity while the tab is
 * unchanged. Tabs with unsaved changes stay mounted beyond the cap.
 */
export function useMountedPaneTabs({
  workspace,
  tabs,
  activeTabId,
}: {
  workspace: WorkspaceRef;
  tabs: WorkspaceTabDescriptor[];
  activeTabId: string | null;
}): WorkspaceTabDescriptor[] {
  const tabIds = useMemo(() => tabs.map((tab) => tab.tabId), [tabs]);
  const retainedTabIds = useModifiedPanelTabIds({
    workspace,
    tabIds,
  });
  const stableTabs = useStableTabs(tabs);
  const { mountedTabs } = useWorkspaceScreenModel();
  const mountedTabIds = useMountedTabs(mountedTabs, {
    activeTabId,
    tabIds,
    retainedTabIds,
    cap: mountedTabsPerPane,
  });
  return mountedTabIds.flatMap((tabId) => stableTabs.get(tabId) ?? []);
}

/** Mounts panel implementations behind the shared host contract and retains modified tabs. */
export function WorkspacePanelHost({
  paneId,
  tabs,
  activeTabId,
  workspace,
  isWorkspaceFocused,
  isPaneFocused,
  onFocusPane,
  host,
}: WorkspacePanelHostProps) {
  const mountedTabs = useMountedPaneTabs({ workspace, tabs, activeTabId });

  return mountedTabs.map((tab) => {
    const visible = tab.tabId === activeTabId;
    return (
      <MountedTab
        key={tab.tabId}
        tab={tab}
        paneId={paneId}
        visible={visible}
        interactive={isPaneFocused && visible}
        isWorkspaceFocused={isWorkspaceFocused}
        onFocusPane={onFocusPane}
        host={host}
        workspaceKey={workspace.key}
      />
    );
  });
}
