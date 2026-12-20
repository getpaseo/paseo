import {
  createDiffDocumentWorkspaceCache,
  type DiffDocumentWorkspaceCache,
} from "@/git/diff-document/workspace-cache";
import type { WorkspaceRef } from "@/workspace/ref";
import { createWorkspaceCommands, type WorkspaceCommands } from "./commands";
import { createWorkspaceDialogs, type WorkspaceDialogs } from "./dialogs";
import type { WorkspaceHostPort, WorkspaceScreenLive } from "./host";
import { createMainPaneHistory } from "./main-pane-history";
import { createMountedTabs, type MountedTabs } from "./mounted-tabs";
import { createScriptOperations, type ScriptOperations } from "./script-operations";
import { createTabMeasurements, type TabMeasurements } from "./tab-measurements";
import type { TerminalCreateView } from "./terminal-create-queue";

export interface WorkspaceScreenModel {
  readonly workspace: WorkspaceRef;
  readonly commands: WorkspaceCommands;
  /** Terminal creation as the mounted screen sees it. Requests go through `commands.create`. */
  readonly terminals: TerminalCreateView;
  /** The import sheet and tab rename dialog. Their state lives and dies with this workspace. */
  readonly dialogs: WorkspaceDialogs;
  /** Script, tunnel and restart operations. Their state lives and dies with this workspace. */
  readonly scripts: ScriptOperations;
  /** Which panels each pane host keeps mounted. Tab ids repeat across workspaces; these do not. */
  readonly mountedTabs: MountedTabs;
  /** Parsed diff documents and typography resources. File paths repeat across workspaces. */
  readonly diffDocuments: DiffDocumentWorkspaceCache;
  /** Measured tab chip label widths, shared by every tab row of this workspace. */
  readonly tabMeasurements: TabMeasurements;
  /**
   * Publishes what the mounted screen's hooks know. Commands read it when they run. Returns the
   * unbind function, which only unbinds the same `live` object.
   */
  bindScreen(live: WorkspaceScreenLive): () => void;
  dispose(): void;
}

export function createWorkspaceScreenModel(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
): WorkspaceScreenModel {
  let screenLive: WorkspaceScreenLive | null = null;
  const live = () => screenLive;
  const mainPanes = createMainPaneHistory(workspace.key, host.layout);
  const { commands, terminals, dispose } = createWorkspaceCommands(
    workspace,
    host,
    live,
    mainPanes,
  );
  const dialogs = createWorkspaceDialogs(workspace, host, () => screenLive?.directory ?? null);
  const scripts = createScriptOperations(workspace, host, commands.tabs);
  const mountedTabs = createMountedTabs();
  const diffDocuments = createDiffDocumentWorkspaceCache();
  const tabMeasurements = createTabMeasurements();
  return {
    workspace,
    commands,
    terminals: {
      getSnapshot: terminals.getSnapshot,
      subscribe: terminals.subscribe,
      observe: terminals.observe,
    },
    dialogs: {
      getSnapshot: dialogs.getSnapshot,
      subscribe: dialogs.subscribe,
      openImportSheet: dialogs.openImportSheet,
      closeImportSheet: dialogs.closeImportSheet,
      openRenameTab: dialogs.openRenameTab,
      submitRenameTab: dialogs.submitRenameTab,
      closeRenameTab: dialogs.closeRenameTab,
    },
    scripts: {
      getSnapshot: scripts.getSnapshot,
      subscribe: scripts.subscribe,
      observe: scripts.observe,
      start: scripts.start,
      stop: scripts.stop,
      restart: scripts.restart,
      openTunnel: scripts.openTunnel,
      closeTunnel: scripts.closeTunnel,
      viewTerminal: scripts.viewTerminal,
    },
    mountedTabs: { open: mountedTabs.open },
    diffDocuments: {
      buildModel: diffDocuments.buildModel,
      typography: diffDocuments.typography,
    },
    tabMeasurements: { read: tabMeasurements.read, record: tabMeasurements.record },
    bindScreen(next) {
      screenLive = next;
      const unfollowPanes = mainPanes.follow();
      return () => {
        unfollowPanes();
        if (screenLive === next) {
          screenLive = null;
        }
      };
    },
    dispose() {
      screenLive = null;
      dialogs.dispose();
      scripts.dispose();
      mountedTabs.dispose();
      diffDocuments.clear();
      tabMeasurements.dispose();
      dispose();
    },
  };
}
