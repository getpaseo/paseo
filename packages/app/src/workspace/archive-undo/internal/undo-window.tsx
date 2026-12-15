import type { DismissToast, ToastApi } from "@/components/toast-host";
import { i18n } from "@/i18n/i18next";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  beginOptimisticWorkspaceArchive,
  isWorkspaceListed,
  undoWorkspaceArchiveOptimistically,
  type WorkspaceArchiveTarget,
  type WorkspaceArchiveClient,
  type WorkspaceArchiveOutcome,
  type WorkspaceDirectoryLeftBehind,
} from "@/workspace/workspace-archive";
import { WorkspaceArchivedToast } from "./workspace-archived-toast";

/** How long the archived toast, and with it the chance to undo, stays up. */
export const WORKSPACE_ARCHIVE_UNDO_WINDOW_MS = 6000;

export interface UndoableWorkspaceArchiveClient extends WorkspaceArchiveClient {
  undoWorkspaceArchive: (workspaceId: string) => Promise<void>;
}

export interface UndoableWorkspaceArchiveEntryInput {
  client: UndoableWorkspaceArchiveClient;
  workspace: WorkspaceArchiveTarget;
  force?: boolean;
  onArchiveCommitted: () => void;
}

interface UndoWindowEntry extends UndoableWorkspaceArchiveEntryInput {
  hidden: WorkspaceDescriptor | null;
  archivedAgentIds: ReadonlySet<string>;
  archived: boolean;
  failed: boolean;
  committed: boolean;
}

type ArchivedWorkspaceOutcome = Extract<WorkspaceArchiveOutcome, { status: "archived" }>;

/** What the Undo toast says besides the archived count. */
interface ToastNote {
  message?: string;
  variant: "default" | "warning" | "error";
}

interface UndoWindowInput {
  entries: UndoWindowEntry[];
  toast: ToastApi;
}

let latest: UndoWindow | null = null;

/**
 * One archive batch's chance to be undone. It opens when the row(s) hide and closes when its toast
 * leaves the screen (timeout, replaced by another toast, or undo).
 *
 * - `open`: undo is offered.
 * - `closed`: undo is no longer offered; the archive stands.
 * - `undone`: the user took the archive back.
 */
class UndoWindow {
  phase: "open" | "closed" | "undone" = "open";
  private dismissToast: DismissToast = () => {};
  private toastToken: object | null = null;
  private toastNote: ToastNote = { variant: "default" };

  constructor(private readonly input: UndoWindowInput) {
    this.showToast(this.toastNote);
  }

  private showToast(note: ToastNote): void {
    const token = {};
    this.toastToken = token;
    this.toastNote = note;
    const remainingCount = this.input.entries.filter((entry) => !entry.failed).length;
    this.dismissToast = this.input.toast.show(
      <WorkspaceArchivedToast count={remainingCount} message={note.message} onUndo={this.undo} />,
      {
        variant: note.variant,
        layout: "action",
        durationMs: WORKSPACE_ARCHIVE_UNDO_WINDOW_MS,
        testID: "workspace-archived-toast",
        onDismiss: () => {
          // Replacing our own toast in place (for example to surface a partial failure) must not
          // close the undo window or purge surviving workspaces.
          if (this.toastToken !== token) return;
          this.close();
        },
      },
    );
  }

  /**
   * Surfaces a partial-failure message on the active undo toast without dismissing Undo for the
   * workspaces that did archive. Returns false once the window is closed, undone, or superseded.
   */
  showPartialFailure(message: string): boolean {
    if (this.phase !== "open" || latest !== this) return false;
    this.showToast({ message, variant: "error" });
    return true;
  }

  /**
   * Adds workspaces to this window while Undo is offered, so one Undo restores all of them.
   * Returns false once Undo is no longer offered.
   */
  join(entries: readonly UndoWindowEntry[]): boolean {
    if (this.phase !== "open" || latest !== this) return false;
    this.input.entries.push(...entries);
    this.showToast(this.toastNote);
    return true;
  }

  /** Notes a warning on this window's Undo toast while Undo is offered. */
  showWarning(message: string): boolean {
    if (this.phase !== "open" || latest !== this) return false;
    this.showToast({ message, variant: "warning" });
    return true;
  }

  /** The host finished archiving this entry. It commits now if undo is no longer offered. */
  entryFinished(entry: UndoWindowEntry, outcome: ArchivedWorkspaceOutcome): void {
    entry.archived = true;
    if (outcome.directoryLeftBehind) this.showDirectoryLeftBehind(outcome.directoryLeftBehind);
    if (this.phase === "closed") this.commitEntry(entry);
  }

  /**
   * The workspace is archived but its directory is still on disk. Says so on the Undo toast that is
   * up, this archive's or a newer one's, so the note never takes another archive's Undo away. With
   * no Undo toast up, it gets a toast of its own.
   */
  private showDirectoryLeftBehind(directory: WorkspaceDirectoryLeftBehind): void {
    if (this.phase === "undone") return;
    // The host logs the reason. The toast names the folder, which is what you clean up.
    const message = i18n.t("sidebar.workspace.toasts.archivedDirectoryLeftBehind", {
      path: directory.path,
    });
    if (latest?.showWarning(message)) return;
    this.input.toast.show(message, { variant: "warning" });
  }

  /** The archive failed on the host. Dismisses the toast once every entry has failed. */
  entryFailed(entry: UndoWindowEntry): void {
    entry.failed = true;
    if (this.input.entries.every((item) => item.failed)) {
      this.close();
      this.dismissToast();
    }
  }

  readonly close = (): void => {
    if (this.phase !== "open") return;
    this.phase = "closed";
    this.release();
    for (const entry of this.input.entries) {
      if (entry.archived) this.commitEntry(entry);
    }
  };

  /** Commits unless the workspace is back by now, for example restored from another client. */
  private commitEntry(entry: UndoWindowEntry): void {
    if (entry.committed || entry.failed) return;
    if (isWorkspaceListed(entry.workspace)) return;
    entry.committed = true;
    entry.onArchiveCommitted();
  }

  readonly undo = (): boolean => {
    if (this.phase !== "open") return false;
    this.phase = "undone";
    this.release();
    this.dismissToast();
    const undoable = this.input.entries.filter((entry) => !entry.failed);
    void (async () => {
      const results = await Promise.allSettled(
        undoable.map((entry) => undoWorkspaceArchiveOptimistically(entry)),
      );
      const failed = results.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected",
      );
      if (failed.length > 0) {
        console.warn("[workspace-archive-undo] undo failed", failed[0]?.reason);
        this.input.toast.error(i18n.t("sidebar.workspace.toasts.undoArchiveFailed"));
      }
    })();
    return true;
  };

  private release(): void {
    if (latest === this) latest = null;
  }
}

export interface WorkspaceArchiveBatchFailure {
  workspace: WorkspaceArchiveTarget;
  error: unknown;
}

export interface WorkspaceArchiveBatch {
  /**
   * Updates this batch's live undo toast to show a partial-failure error while keeping Undo active
   * for the workspaces that succeeded. Returns false if the undo window is no longer open.
   */
  showPartialFailure: (message: string) => boolean;
  /**
   * Archives more workspaces as part of this batch. While its Undo is offered they join it, so one
   * Undo restores the whole batch. Once it is gone they get an Undo of their own.
   */
  archiveMore: (
    entries: readonly UndoableWorkspaceArchiveEntryInput[],
  ) => Promise<WorkspaceArchiveBatchResult>;
}

export interface WorkspaceArchiveBatchResult extends WorkspaceArchiveBatch {
  failures: WorkspaceArchiveBatchFailure[];
}

/**
 * Archives one or more workspaces together and offers one undo until the toast goes away.
 *
 * `onArchiveCommitted` runs per workspace once that archive both finished on the host and can no
 * longer be undone, and only if the workspace is still gone then. Returns failures for any
 * workspace whose archive failed while not undone; those rows are already restored.
 */
export function archiveWorkspacesWithUndo(input: {
  entries: readonly UndoableWorkspaceArchiveEntryInput[];
  toast: ToastApi;
}): Promise<WorkspaceArchiveBatchResult> {
  return archiveInUndoWindow({ ...input, joining: null });
}

async function archiveInUndoWindow(input: {
  entries: readonly UndoableWorkspaceArchiveEntryInput[];
  toast: ToastApi;
  joining: UndoWindow | null;
}): Promise<WorkspaceArchiveBatchResult> {
  const { toast } = input;
  if (input.entries.length === 0) {
    return {
      failures: [],
      showPartialFailure: () => false,
      archiveMore: (entries) => archiveInUndoWindow({ entries, toast, joining: input.joining }),
    };
  }

  const started = input.entries.map((entry) => {
    const archive = beginOptimisticWorkspaceArchive(entry);
    const windowEntry: UndoWindowEntry = {
      ...entry,
      hidden: archive.hidden,
      archivedAgentIds: archive.archivedAgentIds,
      archived: false,
      failed: false,
      committed: false,
    };
    return { windowEntry, done: archive.done };
  });
  const windowEntries = started.map((item) => item.windowEntry);

  let window: UndoWindow;
  if (input.joining?.join(windowEntries)) {
    window = input.joining;
  } else {
    window = new UndoWindow({ entries: windowEntries, toast });
    latest = window;
  }

  const failures: WorkspaceArchiveBatchFailure[] = [];
  await Promise.all(
    started.map(async ({ windowEntry, done }) => {
      let outcome: Awaited<typeof done>;
      try {
        outcome = await done;
      } catch (error) {
        if (window.phase === "undone") return;
        window.entryFailed(windowEntry);
        failures.push({ workspace: windowEntry.workspace, error });
        return;
      }
      if (outcome.status === "archived") window.entryFinished(windowEntry, outcome);
    }),
  );

  return {
    failures,
    showPartialFailure: (message) => window.showPartialFailure(message),
    archiveMore: (entries) => archiveInUndoWindow({ entries, toast, joining: window }),
  };
}

/**
 * Archives a workspace and offers to undo it until the toast goes away.
 *
 * `onArchiveCommitted` runs once the archive both finished on the host and can no longer be
 * undone, and only if the workspace is still gone then. Local state the undo would want back
 * (tabs, layout) survives the window, and survives a restore from another client.
 * Rejects when the archive fails and was not undone; the row is back by then.
 */
export async function archiveWorkspaceWithUndo(input: {
  client: UndoableWorkspaceArchiveClient;
  workspace: WorkspaceArchiveTarget;
  force?: boolean;
  toast: ToastApi;
  onArchiveCommitted: () => void;
}): Promise<void> {
  const { failures } = await archiveWorkspacesWithUndo({
    entries: [
      {
        client: input.client,
        workspace: input.workspace,
        force: input.force,
        onArchiveCommitted: input.onArchiveCommitted,
      },
    ],
    toast: input.toast,
  });
  if (failures[0]) {
    throw failures[0].error;
  }
}

/** Undoes the most recent archive while its toast is up. Returns false when there is none. */
export function undoLatestWorkspaceArchive(): boolean {
  return latest ? latest.undo() : false;
}

export function hasUndoableWorkspaceArchive(): boolean {
  return latest !== null;
}
