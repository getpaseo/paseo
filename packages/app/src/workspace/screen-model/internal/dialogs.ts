import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";
import type { WorkspaceRef } from "@/workspace/ref";
import type { WorkspaceHostPort, WorkspaceRenameTarget, WorkspaceScreenLive } from "./host";
import type { Readable } from "./readable";

/** The tab the rename dialog is open for, and the title it starts with. */
export interface RenamingTab {
  readonly kind: "terminal" | "agent";
  readonly id: string;
  readonly currentTitle: string;
}

/** Which dialogs of one workspace are open. Snapshots are replaced, never changed in place. */
export interface WorkspaceDialogsState {
  readonly isImportSheetOpen: boolean;
  readonly renamingTab: RenamingTab | null;
}

/** The dialogs of one workspace, as the mounted screen shows them. */
export interface WorkspaceDialogs extends Readable<WorkspaceDialogsState> {
  openImportSheet(): void;
  closeImportSheet(): void;
  /** Opens the rename dialog for a terminal or agent tab. Other tabs cannot be renamed. */
  openRenameTab(tab: Pick<WorkspaceTabDescriptor, "target">): void;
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

const INITIAL_STATE: WorkspaceDialogsState = { isImportSheetOpen: false, renamingTab: null };

/**
 * The dialogs of one workspace. A rename carries the host, workspace and tab it was opened for, so
 * workspace A's rename dialog can never submit against workspace B.
 */
export function createWorkspaceDialogs(
  workspace: WorkspaceRef,
  host: WorkspaceHostPort,
  live: () => WorkspaceScreenLive | null,
): WorkspaceDialogsOwner {
  const { serverId, workspaceId } = workspace;
  const listeners = new Set<() => void>();
  let state = INITIAL_STATE;
  let renameTarget: WorkspaceRenameTarget | null = null;
  let isDisposed = false;

  function update(patch: Partial<WorkspaceDialogsState>): void {
    state = { ...state, ...patch };
    for (const listener of Array.from(listeners)) {
      listener();
    }
  }

  function openRename(target: WorkspaceRenameTarget): void {
    const { subject } = target;
    const currentTitle = host.renames.currentTitle(target);
    renameTarget = target;
    update({
      renamingTab:
        subject.kind === "terminal"
          ? { kind: "terminal", id: subject.terminalId, currentTitle }
          : { kind: "agent", id: subject.agentId, currentTitle },
    });
  }

  function closeRename(): void {
    renameTarget = null;
    if (state.renamingTab) {
      update({ renamingTab: null });
    }
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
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
      if (isDisposed) {
        return;
      }
      const { target } = tab;
      const place = { serverId, workspaceId, directory: live()?.directory ?? null };
      if (target.kind === "terminal") {
        openRename({ ...place, subject: { kind: "terminal", terminalId: target.terminalId } });
      } else if (target.kind === "agent") {
        openRename({ ...place, subject: { kind: "agent", agentId: target.agentId } });
      }
    },
    async submitRenameTab(nextTitle) {
      if (!renameTarget) {
        return;
      }
      await host.renames.rename({ ...renameTarget, title: nextTitle.trim() });
    },
    closeRenameTab: closeRename,
    dispose() {
      isDisposed = true;
      renameTarget = null;
      if (state !== INITIAL_STATE) {
        update(INITIAL_STATE);
      }
    },
  };
}
