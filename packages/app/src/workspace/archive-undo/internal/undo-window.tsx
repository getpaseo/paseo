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
 * Notes from archives that finished while another archive's Undo toast was up. A note on that
 * toast would sit next to an Undo for a different workspace, so it waits until no Undo is up.
 */
const heldNotes: Array<{ message: string; toast: ToastApi }> = [];

/** Shows the held notes together, since the toast host shows one toast at a time. */
function showHeldNotes(): void {
  if (latest !== null) return;
  const notes = heldNotes.splice(0);
  const last = notes.at(-1);
  if (!last) return;
  const message = notes.map((note) => note.message).join("\n");
  last.toast.show(message, { variant: "warning" });
}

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
  /** Folders this batch's archives left on disk, listed together on its Undo toast. */
  private readonly foldersLeftBehind: string[] = [];

  private constructor(private readonly input: UndoWindowInput) {}

  static open(input: UndoWindowInput): UndoWindow {
    const window = new UndoWindow(input);
    // Takes over Undo before its toast replaces the previous one, so the previous window closes
    // knowing a newer Undo is up.
    latest = window;
    window.showToast(window.toastNote);
    return window;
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

  /** The host finished archiving this entry. It commits now if undo is no longer offered. */
  entryFinished(entry: UndoWindowEntry, outcome: ArchivedWorkspaceOutcome): void {
    entry.archived = true;
    if (outcome.directoryLeftBehind) this.showDirectoryLeftBehind(outcome.directoryLeftBehind);
    if (this.phase === "closed") this.commitEntry(entry);
  }

  /**
   * The workspace is archived but its directory is still on disk. Says so on this archive's Undo
   * toast while it is up. Otherwise it gets a toast of its own, once no other archive's Undo is up.
   */
  private showDirectoryLeftBehind(directory: WorkspaceDirectoryLeftBehind): void {
    if (this.phase === "undone") return;
    // The host logs the reason. The toast names the folder, which is what you clean up.
    const message = i18n.t("sidebar.workspace.toasts.archivedDirectoryLeftBehind", {
      path: directory.path,
    });
    if (this.phase === "open" && latest === this) {
      this.foldersLeftBehind.push(message);
      this.showToast({ message: this.foldersLeftBehind.join("\n"), variant: "warning" });
      return;
    }
    heldNotes.push({ message, toast: this.input.toast });
    showHeldNotes();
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
    showHeldNotes();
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
    showHeldNotes();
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
    window = UndoWindow.open({ entries: windowEntries, toast });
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
