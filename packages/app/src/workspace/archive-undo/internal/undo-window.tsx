import type { DismissToast, ToastApi, ToastDismissReason } from "@/components/toast-host";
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
import {
  DIRECTORY_LEFT_BEHIND_TOAST_DURATION_MS,
  flushDirectoryLeftBehindNotices,
  formatDirectoryLeftBehindMessage,
  presentDirectoryLeftBehindNotice,
} from "./directory-left-behind-notices";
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

/** Derived presentation for an Undo toast besides the archived count. */
interface DerivedToastNote {
  message?: string;
  variant: "default" | "warning" | "error";
}

interface UndoWindowInput {
  entries: UndoWindowEntry[];
  toast: ToastApi;
  onDirectoryLeftBehindAfterClose: (
    toast: ToastApi,
    directory: WorkspaceDirectoryLeftBehind,
  ) => void;
  onSettled: (toast: ToastApi, reason?: ToastDismissReason) => void;
}

/** Active Undo window per toast host, so independent hosts (sidebar vs app-shell) stay isolated. */
const activeWindowByHost = new WeakMap<ToastApi, UndoWindow>();
/** Open Undo windows in open order; Cmd+Z undoes the most recently opened live window. */
const openWindows: UndoWindow[] = [];

function registerOpenWindow(window: UndoWindow, toast: ToastApi): void {
  activeWindowByHost.set(toast, window);
  openWindows.push(window);
}

function unregisterOpenWindow(window: UndoWindow, toast: ToastApi): void {
  if (activeWindowByHost.get(toast) === window) {
    activeWindowByHost.delete(toast);
  }
  const index = openWindows.lastIndexOf(window);
  if (index >= 0) {
    openWindows.splice(index, 1);
  }
}

function isWindowActiveOnHost(window: UndoWindow, toast: ToastApi): boolean {
  return window.phase === "open" && activeWindowByHost.get(toast) === window;
}

function handleUndoWindowSettled(toast: ToastApi, reason?: ToastDismissReason): void {
  if (activeWindowByHost.has(toast)) return;
  if (reason === "replaced") {
    // Another toast (such as an error) just replaced this Undo toast; wait until the host clears
    // instead of overwriting the replacing toast before it renders.
    if (toast.whenIdle) {
      toast.whenIdle(() => {
        if (!activeWindowByHost.has(toast)) {
          flushDirectoryLeftBehindNotices(toast);
        }
      });
      return;
    }
  }
  flushDirectoryLeftBehindNotices(toast);
}

/**
 * Reports a post-archive directory-left-behind diagnostic on `toast`. Defers it on `toast`'s queue
 * when an Undo toast currently owns `toast`, and otherwise shows it immediately.
 */
export function presentWorkspaceDirectoryLeftBehindNotice(
  toast: ToastApi,
  directory: WorkspaceDirectoryLeftBehind,
): void {
  presentDirectoryLeftBehindNotice(toast, directory, { defer: activeWindowByHost.has(toast) });
}

/**
 * One archive batch's chance to be undone. It opens when the row(s) hide and closes when its toast
 * leaves the screen (timeout, replaced by another toast on the same host, or undo).
 *
 * - `open`: undo is offered on this batch's toast host.
 * - `closed`: undo is no longer offered; the archive stands.
 * - `undone`: the user took the archive back.
 */
class UndoWindow {
  phase: "open" | "closed" | "undone" = "open";
  private dismissToast: DismissToast = () => {};
  private toastToken: object | null = null;
  private toastUpdateKey: object = {};
  private timerStartedAt = 0;
  private partialFailure: string | null = null;
  /** Folders this batch's archives left on disk, listed together on its Undo toast. */
  private readonly foldersLeftBehind: string[] = [];
  /**
   * Directories whose warning arrived with less than `DIRECTORY_LEFT_BEHIND_TOAST_DURATION_MS`
   * remaining on the Undo timer. Re-queued when Undo closes (not when undone) so the user gets a
   * full readable notice without extending the Undo deadline.
   */
  private readonly lateDirectoriesLeftBehind: WorkspaceDirectoryLeftBehind[] = [];

  private constructor(private readonly input: UndoWindowInput) {}

  static open(input: UndoWindowInput): UndoWindow {
    const window = new UndoWindow(input);
    // Claim this toast host before `show` replaces any previous window on the same host, so the
    // previous window settles knowing a newer Undo owns this host.
    registerOpenWindow(window, input.toast);
    window.renderToast({ refreshTimer: true });
    return window;
  }

  private deriveToastNote(): DerivedToastNote {
    const parts: string[] = [];
    if (this.partialFailure !== null) {
      parts.push(this.partialFailure);
    }
    parts.push(...this.foldersLeftBehind);
    let variant: DerivedToastNote["variant"] = "default";
    if (this.partialFailure !== null) {
      variant = "error";
    } else if (this.foldersLeftBehind.length > 0) {
      variant = "warning";
    }
    return {
      message: parts.length > 0 ? parts.join("\n") : undefined,
      variant,
    };
  }

  private renderToast(options: { refreshTimer: boolean }): void {
    const token = {};
    this.toastToken = token;
    if (options.refreshTimer) {
      this.toastUpdateKey = {};
      this.timerStartedAt = Date.now();
      this.lateDirectoriesLeftBehind.length = 0;
    }
    const note = this.deriveToastNote();
    const remainingCount = this.input.entries.filter((entry) => !entry.failed).length;
    this.dismissToast = this.input.toast.show(
      <WorkspaceArchivedToast count={remainingCount} message={note.message} onUndo={this.undo} />,
      {
        variant: note.variant,
        layout: "action",
        durationMs: WORKSPACE_ARCHIVE_UNDO_WINDOW_MS,
        testID: "workspace-archived-toast",
        updateKey: this.toastUpdateKey,
        onDismiss: (reason) => {
          // Replacing our own toast on a fake host that ignores updateKey must not close the undo
          // window or purge surviving workspaces.
          if (this.toastToken !== token) return;
          this.close(reason);
        },
      },
    );
  }

  /**
   * Surfaces a partial-failure message on the active undo toast without dismissing Undo for the
   * workspaces that did archive. Returns false once the window is closed, undone, or superseded.
   */
  showPartialFailure(message: string): boolean {
    if (!isWindowActiveOnHost(this, this.input.toast)) return false;
    this.partialFailure = message;
    this.renderToast({ refreshTimer: false });
    return true;
  }

  /**
   * Adds workspaces to this window while Undo is offered, so one Undo restores all of them.
   * Returns false once Undo is no longer offered on this host.
   */
  join(entries: readonly UndoWindowEntry[]): boolean {
    if (!isWindowActiveOnHost(this, this.input.toast)) return false;
    this.input.entries.push(...entries);
    this.renderToast({ refreshTimer: true });
    return true;
  }

  /** The host finished archiving this entry. It commits now if undo is no longer offered. */
  entryFinished(entry: UndoWindowEntry, outcome: ArchivedWorkspaceOutcome): void {
    entry.archived = true;
    if (outcome.directoryLeftBehind) {
      this.recordDirectoryLeftBehind(outcome.directoryLeftBehind);
    }
    if (this.phase === "closed") this.commitEntry(entry);
  }

  /**
   * Records a folder that stayed on disk after archive. Renders on this batch's Undo toast while
   * it owns its host; delegates to the host notice presenter once this Undo window has closed.
   */
  private recordDirectoryLeftBehind(directory: WorkspaceDirectoryLeftBehind): void {
    if (this.phase === "undone") return;
    if (isWindowActiveOnHost(this, this.input.toast)) {
      const remainingUndoMs = WORKSPACE_ARCHIVE_UNDO_WINDOW_MS - (Date.now() - this.timerStartedAt);
      if (remainingUndoMs < DIRECTORY_LEFT_BEHIND_TOAST_DURATION_MS) {
        this.lateDirectoriesLeftBehind.push(directory);
      }
      this.foldersLeftBehind.push(formatDirectoryLeftBehindMessage(directory));
      this.renderToast({ refreshTimer: false });
      return;
    }
    this.input.onDirectoryLeftBehindAfterClose(this.input.toast, directory);
  }

  /** The archive failed on the host. Dismisses the toast once every entry has failed. */
  entryFailed(entry: UndoWindowEntry): void {
    entry.failed = true;
    if (this.input.entries.every((item) => item.failed)) {
      this.close();
      this.dismissToast();
    }
  }

  readonly close = (reason?: ToastDismissReason): void => {
    if (this.phase !== "open") return;
    this.phase = "closed";
    unregisterOpenWindow(this, this.input.toast);
    for (const entry of this.input.entries) {
      if (entry.archived) this.commitEntry(entry);
    }
    for (const directory of this.lateDirectoriesLeftBehind.splice(0)) {
      presentDirectoryLeftBehindNotice(this.input.toast, directory, { defer: true });
    }
    this.input.onSettled(this.input.toast, reason);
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
    unregisterOpenWindow(this, this.input.toast);
    this.dismissToast();
    this.input.onSettled(this.input.toast);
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
    window = UndoWindow.open({
      entries: windowEntries,
      toast,
      onDirectoryLeftBehindAfterClose: presentWorkspaceDirectoryLeftBehindNotice,
      onSettled: handleUndoWindowSettled,
    });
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
  const latest = openWindows.at(-1);
  return latest ? latest.undo() : false;
}

export function hasUndoableWorkspaceArchive(toast?: ToastApi): boolean {
  return toast ? activeWindowByHost.has(toast) : openWindows.length > 0;
}
