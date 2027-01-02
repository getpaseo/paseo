import type { WorkspaceTabTarget } from "@/workspace-tabs/model";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceHostPort, WorkspaceRenameSubject, WorkspaceRenameTarget } from "./host";
import { createSubscribers, type Readable } from "./readable";

/** The tab the rename dialog is open for, and the title it starts with. */
export interface RenamingTab {
  readonly kind: "terminal" | "agent";
  readonly id: string;
  readonly currentTitle: string;
}

/** Which dialogs of one workspace are open. Snapshots are replaced, never changed in place. */
export interface WorkspaceDialogsState {
  readonly isImportSheetOpen: boolean;
  readonly movingAgentId: string | null;
  readonly renamingTab: RenamingTab | null;
}

/** The dialogs of one workspace, as the mounted screen shows them. */
export interface WorkspaceDialogs extends Readable<WorkspaceDialogsState> {
  openMoveAgent(agentId: string): void;
  closeMoveAgent(): void;
  openImportSheet(): void;
  closeImportSheet(): void;
  /** Opens the rename dialog for a terminal or agent tab. Other tabs cannot be renamed. */
  openRenameTab(tab: { target: WorkspaceTabTarget }): void;
  /**
   * Renames the tab the dialog was opened for, even if the screen has moved on since. Does nothing
   * when no rename dialog is open. Rejects with the reason to show the user.
   */
  submitRenameTab(nextTitle: string): Promise<void>;
  closeRenameTab(): void;
}

export interface WorkspaceDialogsOwner extends WorkspaceDialogs {
  /** Closes every dialog. Later opens do nothing. A rename already submitted still finishes. */
  dispose(): void;
}

const INITIAL_STATE: WorkspaceDialogsState = {
  isImportSheetOpen: false,
  renamingTab: null,
  movingAgentId: null,
};

/** A rename the user opened: the target it will submit to, and what the dialog shows for it. */
interface OpenRename {
  target: WorkspaceRenameTarget;
  view: RenamingTab;
}

function renameViewOf(subject: WorkspaceRenameSubject, currentTitle: string): RenamingTab {
  return subject.kind === "terminal"
    ? { kind: "terminal", id: subject.terminalId, currentTitle }
    : { kind: "agent", id: subject.agentId, currentTitle };
}

function renameSubjectOf(tab: { target: WorkspaceTabTarget }): WorkspaceRenameSubject | null {
  const { target } = tab;
  return target.kind === "terminal" || target.kind === "agent" ? target : null;
}

/**
 * The dialogs of one workspace. A rename carries the host, workspace, directory and tab it was
 * opened for, so workspace A's rename dialog can never submit against workspace B.
 */
export function createWorkspaceDialogs(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
  /** The directory of the mounted screen, or null when none is bound. */
  directory: () => string | null,
): WorkspaceDialogsOwner {
  const { serverId, workspaceId } = workspace;
  const subscribers = createSubscribers();
  let state = INITIAL_STATE;
  let rename: OpenRename | null = null;
  let isDisposed = false;

  function update(patch: Partial<WorkspaceDialogsState>): void {
    state = { ...state, ...patch };
    subscribers.notify();
  }

  function showRename(next: OpenRename | null): void {
    rename = next;
    update({ renamingTab: next?.view ?? null });
  }

  return {
    getSnapshot: () => state,
    subscribe: subscribers.subscribe,
    openMoveAgent(agentId) {
      if (!isDisposed) update({ movingAgentId: agentId });
    },
    closeMoveAgent() {
      if (!isDisposed) update({ movingAgentId: null });
    },
    openImportSheet() {
      if (!isDisposed && !state.isImportSheetOpen) {
        update({ isImportSheetOpen: true });
      }
    },
    closeImportSheet() {
      if (state.isImportSheetOpen) {
        update({ isImportSheetOpen: false });
      }
    },
    openRenameTab(tab) {
      const subject = renameSubjectOf(tab);
      if (isDisposed || !subject) {
        return;
      }
      const target: WorkspaceRenameTarget = {
        serverId,
        workspaceId,
        directory: directory(),
        subject,
      };
      showRename({ target, view: renameViewOf(subject, host.renames.currentTitle(target)) });
    },
    async submitRenameTab(nextTitle) {
      if (!rename) {
        return;
      }
      await host.renames.rename({ ...rename.target, title: nextTitle.trim() });
    },
    closeRenameTab() {
      if (rename) {
        showRename(null);
      }
    },
    dispose() {
      isDisposed = true;
      rename = null;
      if (state !== INITIAL_STATE) {
        update(INITIAL_STATE);
      }
    },
  };
}
