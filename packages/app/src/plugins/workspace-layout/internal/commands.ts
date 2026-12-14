/** The handle's commands, each one a call into the module that already owns that operation. */
import type {
  PluginOpenTabOptions,
  PluginTabLocation,
  PluginTabPlacement,
} from "@getpaseo/plugin/client";
import {
  revealWorkspaceExplorerEntry,
  buildWorkspaceExplorerStateKey,
} from "@/file-explorer/workspace-tree";
import { getPanelManifest, panelResourceKey } from "@/panels/panel-manifest";
import {
  collectAllPanes,
  findPaneById,
  useWorkspaceLayoutStore,
  type WorkspaceTabPlacement,
} from "@/stores/workspace-layout-store";
import { closeWorkspacePane, closeWorkspaceTab } from "@/workspace-tabs/close";
import {
  hideExplorerSidebar,
  showExplorerSidebar,
  toggleExplorerSidebar,
  type ExplorerSidebarCommand,
} from "@/workspace-tabs/explorer-sidebar";
import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import { revealWorkspaceTab } from "@/workspace-tabs/navigation";
import { describePanel, panelLocations, type ResolvedPanel } from "./panels";
import {
  appOverlaysFor,
  hasSplitPanes,
  isCompactLayout,
  listOpenTabs,
  readExplorerPaneId,
  readLayout,
  readSheets,
  type Workspace,
} from "./workspace";

type OpenIntent = NonNullable<PluginOpenTabOptions["intent"]>;

/** Where a placement lands for one panel, after checking the panel and the layout allow it. */
type Destination =
  | { type: "explorer" }
  | { type: "focused" }
  | Extract<PluginTabPlacement, { type: "pane" | "beside" | "split" }>;

export function openTab(
  workspace: Workspace,
  panel: ResolvedPanel,
  options: PluginOpenTabOptions = {},
): PluginTabLocation {
  const { target } = panel;
  const destination = resolveDestination(workspace, target, options.placement);
  const intent = resolveIntent(target, options.intent ?? "reveal");
  // An open tab stays where the user has it; placement only decides where a new one goes.
  const existing =
    intent === "new"
      ? null
      : listOpenTabs(workspace).find(
          (open) => panelResourceKey(open.tab.target) === panelResourceKey(target),
        );

  let tabId: string;
  if (existing && existing.paneId === null && intent === "background") {
    // Opening over a sheet would add a second tab for what the sheet already shows.
    tabId = existing.tab.tabId;
  } else {
    const placement = existing ? undefined : preparePlacement(workspace, destination, intent);
    const opened = useWorkspaceLayoutStore.getState().openTab({
      workspaceKey: workspace.key,
      target,
      intent,
      placement,
      // An agent the plugin asked for stays, even before the agent list has caught up.
      pin: true,
    });
    if (!opened) throw new Error(`Panel "${panel.panelId}" could not be opened`);
    tabId = opened;
    if (intent !== "background") reveal(workspace, tabId);
  }

  if (panel.revealPath) revealFile(workspace, panel.revealPath);
  return locateTab(workspace, tabId);
}

export function focusTab(workspace: Workspace, tabId: string): void {
  const sheets = readSheets(workspace);
  const sheet = sheets.find((candidate) => candidate.tab.tabId === tabId);
  if (sheet) {
    // Revealing what a lower sheet shows closes the sheets covering it.
    if (sheet !== sheets.at(-1)) {
      useWorkspaceLayoutStore
        .getState()
        .openTab({ workspaceKey: workspace.key, target: sheet.tab.target, intent: "reveal" });
    }
    return;
  }
  reveal(workspace, tabId);
}

export function closeTab(workspace: Workspace, tabId: string): void {
  void closeWorkspaceTab(workspace.key, tabId);
}

export function moveTab(
  workspace: Workspace,
  tabId: string,
  placement: PluginTabPlacement,
): PluginTabLocation {
  const open = listOpenTabs(workspace).find((candidate) => candidate.tab.tabId === tabId);
  if (!open) throw new Error(`Tab "${tabId}" is not open`);
  const destination = resolveDestination(workspace, open.tab.target, placement);

  const sheet = readSheets(workspace).find((candidate) => candidate.tab.tabId === tabId);
  if (sheet) useWorkspaceLayoutStore.getState().openTabInFront(workspace.key, sheet);
  placeOpenTab(workspace, tabId, destination);
  return locateTab(workspace, tabId);
}

export function closePane(workspace: Workspace, paneId: string): void {
  if (!findPaneById(readLayout(workspace).root, paneId)) return;
  // The Explorer is put away with its tabs, never torn down.
  if (paneId === readExplorerPaneId(workspace)) {
    hideExplorer(workspace);
    return;
  }
  void closeWorkspacePane(workspace.key, paneId);
}

export function showExplorer(workspace: Workspace): void {
  showExplorerSidebar(explorerCommand(workspace));
}

export function hideExplorer(workspace: Workspace): void {
  hideExplorerSidebar(explorerCommand(workspace));
}

export function toggleExplorer(workspace: Workspace): void {
  toggleExplorerSidebar(explorerCommand(workspace));
}

function explorerCommand(workspace: Workspace): ExplorerSidebarCommand {
  return {
    isCompact: isCompactLayout(),
    workspaceKey: workspace.key,
    overlays: appOverlaysFor(workspace),
  };
}

function reveal(workspace: Workspace, tabId: string): void {
  revealWorkspaceTab(workspace.key, tabId, { overlays: appOverlaysFor(workspace) });
}

function resolveIntent(target: WorkspaceTabTarget, intent: OpenIntent): OpenIntent {
  if (intent === "new" && getPanelManifest(target.kind).oneTabPerInstance) return "reveal";
  return intent;
}

function resolveDestination(
  workspace: Workspace,
  target: WorkspaceTabTarget,
  placement: PluginTabPlacement = { type: "focused" },
): Destination {
  const locations = panelLocations(workspace.serverId, target);
  const explorerPaneId = readExplorerPaneId(workspace);
  const { panelId } = describePanel(workspace.serverId, target);

  // The Explorer is never the focused pane, so a panel that cannot be in a main pane goes there.
  const wantsExplorer =
    placement.type === "explorer" ||
    (placement.type === "pane" && placement.paneId === explorerPaneId) ||
    (placement.type === "focused" && !locations.includes("workspace"));
  if (wantsExplorer) {
    if (!locations.includes("explorer")) {
      throw new Error(`Panel "${panelId}" does not allow the Explorer`);
    }
    return { type: "explorer" };
  }
  if (!locations.includes("workspace")) {
    throw new Error(`Panel "${panelId}" does not allow a main pane`);
  }
  if (placement.type === "split" && placement.paneId === explorerPaneId) {
    throw new Error("The Explorer cannot be split");
  }
  if (!hasSplitPanes()) return { type: "focused" };
  if (placement.type === "pane" || placement.type === "split") {
    const panes = collectAllPanes(readLayout(workspace).root);
    if (!panes.some((pane) => pane.id === placement.paneId)) {
      throw new Error(`Pane "${placement.paneId}" does not exist`);
    }
  }
  return placement;
}

/** Makes the destination exist, and names it the way an open asks for it. */
function preparePlacement(
  workspace: Workspace,
  destination: Destination,
  intent: OpenIntent,
): WorkspaceTabPlacement | undefined {
  const store = useWorkspaceLayoutStore.getState();
  const takeFocus = intent !== "background";
  switch (destination.type) {
    case "focused":
      // Left unplaced so a compact layout can still choose a sheet.
      return undefined;
    case "explorer": {
      const paneId = takeFocus
        ? showExplorerSidebar(explorerCommand(workspace))
        : store.ensureExplorerSidebar(workspace.key);
      return paneId ? { mode: "pane", paneId } : undefined;
    }
    case "pane":
      return { mode: "pane", paneId: destination.paneId };
    case "beside": {
      const paneId = store.ensureSidePane(workspace.key, { focus: takeFocus });
      return paneId ? { mode: "pane", paneId } : undefined;
    }
    case "split": {
      const paneId = store.splitPaneEmpty(workspace.key, {
        targetPaneId: destination.paneId,
        position: destination.side,
        newPaneShare: destination.size,
        focus: takeFocus,
      });
      if (!paneId) throw splitRefused(destination.paneId);
      return { mode: "pane", paneId };
    }
  }
}

function placeOpenTab(workspace: Workspace, tabId: string, destination: Destination): void {
  const store = useWorkspaceLayoutStore.getState();
  const current = store.getTabDestination(workspace.key, tabId);
  const currentPaneId = current?.kind === "pane" ? current.paneId : null;
  const moveTo = (paneId: string | null) => {
    if (paneId && paneId !== currentPaneId) store.moveTabToPane(workspace.key, tabId, paneId);
  };

  switch (destination.type) {
    case "explorer":
      moveTo(store.ensureExplorerSidebar(workspace.key));
      return;
    case "focused": {
      // Without splits, any main pane is already "the" main pane.
      const alreadyInMain = current?.kind === "pane" && current.host === "main";
      if (!hasSplitPanes() && alreadyInMain) return;
      moveTo(readLayout(workspace).focusedPaneId);
      return;
    }
    case "pane":
      moveTo(destination.paneId);
      return;
    case "beside":
      moveTo(store.ensureSidePane(workspace.key, { focus: false }));
      return;
    case "split": {
      const paneId = store.splitPane(workspace.key, {
        tabId,
        targetPaneId: destination.paneId,
        position: destination.side,
        newPaneShare: destination.size,
      });
      if (!paneId) throw splitRefused(destination.paneId);
    }
  }
}

function splitRefused(paneId: string): Error {
  return new Error(`Pane "${paneId}" cannot be split any further`);
}

function locateTab(workspace: Workspace, tabId: string): PluginTabLocation {
  const destination = useWorkspaceLayoutStore.getState().getTabDestination(workspace.key, tabId);
  return { tabId, paneId: destination?.kind === "pane" ? destination.paneId : null };
}

function revealFile(workspace: Workspace, path: string): void {
  const stateKey = buildWorkspaceExplorerStateKey({ workspaceId: workspace.workspaceId });
  if (!stateKey) return;
  // The tree shows its own listing errors.
  void revealWorkspaceExplorerEntry(
    { serverId: workspace.serverId, stateKey, workspaceRoot: workspace.directory },
    path,
  );
}
