import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import type { WorkspaceRef } from "@/workspace/ref";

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
  const { commands, tabMeasurements } = useWorkspaceScreenModel();
  const closingTabIds = useClosingWorkspaceTabIds(workspace.key);
  const toggleFocusMode = usePanelStore((state) => state.toggleFocusMode);
  const reloadAgent = useReloadAgent(workspace.serverId);
  const { presentations, handlePresentation } = useTabPresentations(tabs);

  const loadingName = t("common.states.loading");
  // A tab joins the strip once its panel has described it.
  const { items, pendingTabKeys } = useMemo(() => {
    const ready: TabStripItem[] = [];
    const pending: string[] = [];
    for (const tab of tabs) {
      const presentation = presentations.get(tab.key);
      if (!presentation) {
        pending.push(tab.key);
        continue;
      }
      const name = presentation.titleState === "loading" ? loadingName : presentation.tooltip;
      ready.push({
        tab,
        presentation,
        name: tab.target.kind === "agent" ? toSingleLineTitle(name) : name,
        isActive: tab.tabId === activeTabId,
        isClosing: closingTabIds.has(tab.tabId),
      });
    }
    return { items: ready, pendingTabKeys: pending };
  }, [activeTabId, closingTabIds, loadingName, presentations, tabs]);
  const panePanelKinds = useMemo(() => items.map((item) => item.tab.kind), [items]);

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
    (tabIds: string[]) => {
      if (paneId) {
        commands.tabs.reorder(paneId, tabIds);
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
    <>
      <TabStrip
        {...stripProps}
        tabs={items}
        pendingTabKeys={pendingTabKeys}
        paneId={paneId}
        availableWidth={availableWidth ?? centerChrome.tabRailWidth}
        rail={host === "explorer" ? "sidebar" : "surface"}
        measurements={tabMeasurements}
        onSelect={handleSelect}
        onClose={commands.tabs.close}
        onReorder={handleReorder}
        onExitFocusMode={toggleFocusMode}
        renderMenu={renderMenu}
        renderTooltip={renderTooltip}
        renderNewTabMenu={renderNewTabMenu}
      />
      {tabs.map((tab) => (
        <TabPresentationContainer
          key={`${tab.key}:${tab.kind}`}
          tab={tab}
          workspace={workspace}
          onResolve={handlePresentation}
        />
      ))}
    </>
  );
}

/**
 * Describing a tab takes its panel's hooks, so each tab needs a component of its own. The strip
 * needs every label to size any chip, so the descriptions are collected here, above it.
 */
function useTabPresentations(tabs: readonly WorkspaceTabDescriptor[]) {
  const [presentations, setPresentations] = useState(
    () => new Map<string, WorkspaceTabPresentation>(),
  );
  // Child layout effects run before the strip's. Collect their descriptions until
  // the strip commits. Between strip commits a child must publish synchronously.
  const pending = useRef<Map<string, WorkspaceTabPresentation> | null>(new Map());
  const publish = useCallback((entries: Iterable<[string, WorkspaceTabPresentation]>) => {
    setPresentations((current) => {
      let next = current;
      for (const [key, value] of entries) {
        if (next.get(key) === value) continue;
        if (next === current) next = new Map(current);
        next.set(key, value);
      }
      return next;
    });
  }, []);
  const handlePresentation = useCallback(
    (key: string, value: WorkspaceTabPresentation) => {
      if (pending.current) {
        pending.current.set(key, value);
        return;
      }
      publish([[key, value]]);
    },
    [publish],
  );

  function flushPresentations() {
    const batch = pending.current;
    pending.current = null;
    if (batch?.size) publish(batch);
    return () => {
      // Layout cleanup precedes the next commit's child layout effects.
      pending.current = new Map();
    };
  }
  useLayoutEffect(flushPresentations);
  useEffect(() => {
    const currentTabKeys = new Set(tabs.map((tab) => tab.key));
    let hasStale = false;
    for (const key of presentations.keys()) {
      if (!currentTabKeys.has(key)) {
        hasStale = true;
        break;
      }
    }
    if (!hasStale) {
      return;
    }
    setPresentations((current) => {
      let next: Map<string, WorkspaceTabPresentation> | null = null;
      for (const key of current.keys()) {
        if (currentTabKeys.has(key)) {
          continue;
        }
        if (!next) {
          next = new Map(current);
        }
        next.delete(key);
      }
      return next ?? current;
    });
  }, [presentations, tabs]);
  return { presentations, handlePresentation };
}

function TabPresentationContainer({
  tab,
  workspace,
  onResolve,
}: {
  tab: WorkspaceTabDescriptor;
  workspace: WorkspaceRef;
  onResolve: (tabKey: string, presentation: WorkspaceTabPresentation) => void;
}) {
  return (
    <WorkspaceTabPresentationResolver tab={tab} workspace={workspace}>
      {(presentation) => (
        <TabPresentationCommit tabKey={tab.key} presentation={presentation} onResolve={onResolve} />
      )}
    </WorkspaceTabPresentationResolver>
  );
}

function TabPresentationCommit({
  tabKey,
  presentation,
  onResolve,
}: {
  tabKey: string;
  presentation: WorkspaceTabPresentation;
  onResolve: (tabKey: string, presentation: WorkspaceTabPresentation) => void;
}) {
  useLayoutEffect(() => {
    onResolve(tabKey, presentation);
  }, [onResolve, presentation, tabKey]);
  return null;
}
