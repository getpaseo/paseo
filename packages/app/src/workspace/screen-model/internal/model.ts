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
import { createPendingCreations, type PendingCreations } from "./pending-creations";
import { createScriptOperations, type ScriptOperations } from "./script-operations";

export interface WorkspaceScreenModel {
  readonly workspace: WorkspaceRef;
  readonly commands: WorkspaceCommands;
  /**
   * The terminals being created that the terminal list does not show yet. New terminals are
   * requested through `commands.create`, which decides where their tab goes.
   */
  readonly pendingCreations: PendingCreations;
  /** The import sheet and tab rename dialog. Their state lives and dies with this workspace. */
  readonly dialogs: WorkspaceDialogs;
  /** Script, tunnel and restart operations. Their state lives and dies with this workspace. */
  readonly scripts: ScriptOperations;
  /** Which panels each pane host keeps mounted. Tab ids repeat across workspaces; these do not. */
  readonly mountedTabs: MountedTabs;
  /** Parsed diff documents and typography resources. File paths repeat across workspaces. */
  readonly diffDocuments: DiffDocumentWorkspaceCache;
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
  const pendingCreations = createPendingCreations(workspace, host);
  const unbindPendingTerminals = host.tabs.bindPendingTerminals?.(workspace.key, {
    has: (terminalId) => pendingCreations.get(terminalId) !== null,
    cancel: pendingCreations.cancel,
  });
  const { commands, dispose } = createWorkspaceCommands(
    workspace,
    host,
    live,
    mainPanes,
    pendingCreations,
  );
  const dialogs = createWorkspaceDialogs(workspace, host, () => screenLive?.directory ?? null);
  const scripts = createScriptOperations(workspace, host, commands.tabs, pendingCreations);
  const mountedTabs = createMountedTabs();
  const diffDocuments = createDiffDocumentWorkspaceCache();
  return {
    workspace,
    commands,
    pendingCreations: {
      getSnapshot: pendingCreations.getSnapshot,
      subscribe: pendingCreations.subscribe,
      observe: pendingCreations.observe,
      start: pendingCreations.start,
      get: pendingCreations.get,
      retry: pendingCreations.retry,
      cancel: pendingCreations.cancel,
    },
    dialogs: {
      getSnapshot: dialogs.getSnapshot,
      subscribe: dialogs.subscribe,
      openMoveAgent: dialogs.openMoveAgent,
      closeMoveAgent: dialogs.closeMoveAgent,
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
      unbindPendingTerminals?.();
      dialogs.dispose();
      scripts.dispose();
      pendingCreations.dispose();
      mountedTabs.dispose();
      diffDocuments.clear();
      dispose();
    },
  };
}
