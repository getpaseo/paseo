import React, { useCallback, useMemo, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { PaneHost } from "@/panels/panel-manifest";
import { AgentTabTooltipBody, toSingleLineTitle } from "@/screens/workspace/tabs/agent-tab-tooltip";
import { TabMenu } from "@/screens/workspace/tabs/tab-menu";
import {
  TabStrip,
  type TabMenuContext,
  type TabStripItem,
  type TabStripProps,
} from "@/screens/workspace/tabs/tab-strip";
import { useReloadAgent } from "@/workspace/use-reload-agent";
import { WorkspaceNewTabMenuContent } from "@/screens/workspace/workspace-new-tab-menu";
import {
  WorkspaceTabPresentationResolver,
  type WorkspaceTabPresentation,
} from "@/screens/workspace/workspace-tab-presentation";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import { useCenterChromeLayout } from "@/shell-layout/provider";
import { usePanelStore } from "@/stores/panel-store";
import { useClosingWorkspaceTabIds } from "@/workspace-tabs/close";
import type { WorkspaceTabLaunchPurpose } from "@/workspace-tabs/launcher";
import { useWorkspaceRef, useWorkspaceScreenModel } from "@/workspace/context";

export interface WorkspaceTabsProps extends Pick<
  TabStripProps,
  | "paneId"
  | "isFocused"
  | "externalDndContext"
  | "activeDragTabId"
  | "tabDropPreviewIndex"
  | "showPaneSplitActions"
  | "showPaneMaximizeAction"
  | "paneMaximized"
  | "onTogglePaneMaximized"
  | "onSplitRight"
  | "onSplitDown"
  | "focusModeEnabled"
> {
  /** Defaults to the center column's rail width. */
  availableWidth?: number;
  host?: PaneHost;
  launchPurpose?: WorkspaceTabLaunchPurpose;
  /** The pane's tabs in order. */
  tabs: readonly WorkspaceTabDescriptor[];
  activeTabId: string | null;
}

/** The tab strip of one pane of the enclosing workspace. */
export function WorkspaceTabs({
  host = "main",
  launchPurpose = "primary",
  tabs,
  activeTabId,
  paneId,
  availableWidth,
  ...stripProps
}: WorkspaceTabsProps) {
  const { t } = useTranslation();
  const workspace = useWorkspaceRef();
  const centerChrome = useCenterChromeLayout();
  const { commands } = useWorkspaceScreenModel();
  const closingTabIds = useClosingWorkspaceTabIds(workspace.key);
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);
  const reloadAgent = useReloadAgent(workspace.serverId);

  const loadingName = t("common.states.loading");
  const items = useMemo<TabStripItem[]>(
    () =>
      tabs.map((tab) => ({
        tab,
        isActive: tab.tabId === activeTabId,
        isClosing: closingTabIds.has(tab.tabId),
      })),
    [activeTabId, closingTabIds, tabs],
  );
  const panePanelKinds = useMemo(() => tabs.map((tab) => tab.kind), [tabs]);

  const resolvePresentation = useCallback(
    (
      tab: WorkspaceTabDescriptor,
      render: (presentation: WorkspaceTabPresentation, name: string) => ReactElement,
    ) => (
      <WorkspaceTabPresentationResolver tab={tab} workspace={workspace}>
        {(presentation) => {
          const rawName =
            presentation.titleState === "loading" ? loadingName : presentation.tooltip;
          const name = tab.target.kind === "agent" ? toSingleLineTitle(rawName) : rawName;
          return render(presentation, name);
        }}
      </WorkspaceTabPresentationResolver>
    ),
    [loadingName, workspace],
  );

  const handleSelect = useCallback(
    (tabId: string) => {
      // Selecting in the explorer must not move focus away from the main panes.
      if (host === "explorer" && paneId) {
        commands.tabs.selectInPane(paneId, tabId);
        return;
      }
      commands.tabs.reveal(tabId);
    },
    [commands, host, paneId],
  );
  const handleReorder = useCallback(
    (tabIds: string[], movedTabId: string) => {
      if (paneId) {
        commands.tabs.reorder(paneId, tabIds, movedTabId);
      }
    },
    [commands, paneId],
  );
  const renderMenu = useCallback(
    (tab: WorkspaceTabDescriptor, context: TabMenuContext) => (
      <TabMenu {...context} tab={tab} paneId={paneId} onReloadAgent={reloadAgent} />
    ),
    [paneId, reloadAgent],
  );
  const renderTooltip = useCallback(
    (tab: WorkspaceTabDescriptor, name: string) =>
      tab.target.kind === "agent" ? (
        <AgentTabTooltipBody
          serverId={workspace.serverId}
          agentId={tab.target.agentId}
          title={name}
        />
      ) : null,
    [workspace.serverId],
  );
  const renderNewTabMenu = useCallback(
    () => (
      <WorkspaceNewTabMenuContent
        workspace={workspace}
        purpose={launchPurpose}
        host={host}
        panePanelKinds={panePanelKinds}
        paneId={paneId}
      />
    ),
    [host, launchPurpose, paneId, panePanelKinds, workspace],
  );

  return (
    <TabStrip
      {...stripProps}
      tabs={items}
      resolvePresentation={resolvePresentation}
      paneId={paneId}
      availableWidth={availableWidth ?? centerChrome.tabRailWidth}
      rail={host === "explorer" ? "sidebar" : "surface"}
      onSelect={handleSelect}
      onClose={commands.tabs.close}
      onReorder={handleReorder}
      onExitFocusMode={toggleFocusMode}
      renderMenu={renderMenu}
      renderTooltip={renderTooltip}
      renderNewTabMenu={renderNewTabMenu}
    />
  );
}
