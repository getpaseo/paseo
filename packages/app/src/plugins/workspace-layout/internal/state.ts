/** The layout as a plugin reads it, and when to read it again. */
import type {
  PluginLayoutTab,
  PluginPane,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import {
  getWorkspacePanelAttributes,
  subscribeAllPanelInstanceAttributes,
} from "@/panels/panel-instance-attributes";
import { readTabTitle, subscribeTabTitles } from "@/panels/tab-title";
import { usePanelStore } from "@/stores/panel-store";
import {
  collectAllPanes,
  findPaneById,
  useWorkspaceLayoutStore,
  type SplitPane,
} from "@/stores/workspace-layout-store";
import { isExplorerSidebarOpen } from "@/workspace-tabs/explorer-sidebar";
import { describePanel, panelLocations } from "./panels";
import {
  isCompactLayout,
  listOpenTabs,
  readExplorerPaneId,
  readLayout,
  readSheets,
  type OpenTab,
  type Workspace,
} from "./workspace";

export const UNAVAILABLE_STATE: PluginWorkspaceLayoutState = Object.freeze({
  panes: Object.freeze([]),
  tabs: Object.freeze([]),
  focusedPaneId: null,
  focusedTabId: null,
  explorer: Object.freeze({ visible: false }),
});

export function readState(workspace: Workspace): PluginWorkspaceLayoutState {
  const layout = readLayout(workspace);
  const explorerPaneId = readExplorerPaneId(workspace);
  const explorerVisible = isExplorerSidebarOpen({
    isCompact: isCompactLayout(),
    workspaceKey: workspace.key,
  });

  const panes = collectAllPanes(layout.root)
    .filter((pane) => pane.id !== explorerPaneId)
    .map((pane) => toPane(pane, "main"));
  const explorerPane = findPaneById(layout.root, explorerPaneId);
  if (explorerVisible && explorerPane) panes.push(toPane(explorerPane, "explorer"));

  const focusedPane = findPaneById(layout.root, layout.focusedPaneId);
  const topSheet = readSheets(workspace).at(-1);

  return {
    panes,
    tabs: listOpenTabs(workspace).map((open) => toTab(workspace, open)),
    focusedPaneId: layout.focusedPaneId,
    focusedTabId: topSheet?.tab.tabId ?? focusedPane?.focusedTabId ?? null,
    explorer: { visible: explorerVisible },
  };
}

/** Calls back whenever anything `readState` reads may have changed. */
export function subscribeStateSources(listener: () => void): () => void {
  const releases = [
    useWorkspaceLayoutStore.subscribe(listener),
    useWorkspaceLayoutStore.persist.onFinishHydration(listener),
    usePanelStore.subscribe(listener),
    subscribeAllPanelInstanceAttributes(listener),
    // Covers the session and the plugin registry, which titles come from.
    subscribeTabTitles(listener),
  ];
  return () => {
    for (const release of releases) release();
  };
}

function toPane(pane: SplitPane, kind: PluginPane["kind"]): PluginPane {
  return { id: pane.id, kind, tabIds: [...pane.tabIds], activeTabId: pane.focusedTabId };
}

function toTab(workspace: Workspace, { tab, paneId }: OpenTab): PluginLayoutTab {
  const attributes = getWorkspacePanelAttributes(workspace.key, tab.tabId);
  return {
    id: tab.tabId,
    paneId,
    ...describePanel(workspace.serverId, tab.target),
    locations: panelLocations(workspace.serverId, tab.target),
    title: attributes.title ?? readTabTitle({ ...workspace, target: tab.target }),
    modified: attributes.modified,
  };
}
