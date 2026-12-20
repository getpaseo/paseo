import { queryClient } from "@/data/query-client";
import { agentHistoryQueryKey, allAgentHistoryQueryRootKey } from "@/hooks/agent-history-query-key";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import {
  getWorkspaceArchiveUndoArchivedAgentIds,
  isWorkspaceArchiveIntentCurrent,
  markWorkspaceArchivePending,
  markWorkspaceArchiveUndoPending,
  settleWorkspaceArchiveIntent,
  type WorkspaceArchiveIntent,
} from "@/contexts/session-workspace-upserts";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import {
  normalizeWorkspaceOpaqueId,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";
import { i18n } from "@/i18n/i18next";
import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";

export interface WorkspaceArchiveTarget {
  serverId: string;
  workspaceId: string;
}

export interface WorkspaceArchiveConfirmContext {
  /** Call before opening a confirmation dialog so waiting-on-host spinners stop. */
  onAwaitingConfirmation: () => void;
}

/** Delay before showing the archiving spinner so fast local checks finish without flashing. */
export const ARCHIVE_PENDING_INDICATOR_DELAY_MS = 150;

interface PendingArchiveAttempt {
  phase: "checking" | "awaiting-confirmation";
  showIndicator: boolean;
  indicatorTimer: ReturnType<typeof setTimeout> | null;
}

const pendingArchiveAttempts = new Map<string, Map<string, PendingArchiveAttempt>>();
const archiveAttemptListeners = new Set<() => void>();

function getPendingArchiveAttempt(
  workspace: WorkspaceArchiveTarget,
): PendingArchiveAttempt | undefined {
  return pendingArchiveAttempts.get(workspace.serverId)?.get(workspace.workspaceId);
}

function setPendingArchiveAttempt(
  workspace: WorkspaceArchiveTarget,
  entry: PendingArchiveAttempt,
): void {
  let serverAttempts = pendingArchiveAttempts.get(workspace.serverId);
  if (!serverAttempts) {
    serverAttempts = new Map();
    pendingArchiveAttempts.set(workspace.serverId, serverAttempts);
  }
  serverAttempts.set(workspace.workspaceId, entry);
}

function deletePendingArchiveAttempt(workspace: WorkspaceArchiveTarget): void {
  const serverAttempts = pendingArchiveAttempts.get(workspace.serverId);
  if (!serverAttempts) return;
  serverAttempts.delete(workspace.workspaceId);
  if (serverAttempts.size === 0) {
    pendingArchiveAttempts.delete(workspace.serverId);
  }
}

function notifyArchiveAttemptListeners(): void {
  for (const listener of archiveAttemptListeners) listener();
}

/**
 * True from the press until the archive starts or you cancel it, including while any
 * confirmation dialog is open, so duplicate archive triggers stay locked out.
 */
export function isWorkspaceArchiveAttemptPending(workspace: WorkspaceArchiveTarget): boolean {
  return getPendingArchiveAttempt(workspace) !== undefined;
}

/**
 * True only while waiting on the host's pre-archive check for longer than
 * `ARCHIVE_PENDING_INDICATOR_DELAY_MS`. Clears as soon as a confirmation dialog opens or the
 * attempt settles.
 */
export function isWorkspaceArchiveIndicatorVisible(workspace: WorkspaceArchiveTarget): boolean {
  return getPendingArchiveAttempt(workspace)?.showIndicator === true;
}

/** Calls `listener` whenever any workspace's archive attempt starts, updates, or settles. */
export function subscribeWorkspaceArchiveAttempts(listener: () => void): () => void {
  archiveAttemptListeners.add(listener);
  return () => {
    archiveAttemptListeners.delete(listener);
  };
}

/** Checks and starts one archive at a time for a workspace. */
export async function runWorkspaceArchiveAttempt(input: {
  workspace: WorkspaceArchiveTarget;
  confirm?: (context: WorkspaceArchiveConfirmContext) => Promise<{ force: boolean } | null>;
  archive: (options?: { force: boolean }) => Promise<void>;
}): Promise<void> {
  if (getPendingArchiveAttempt(input.workspace) !== undefined) return;

  const entry: PendingArchiveAttempt = {
    phase: "checking",
    showIndicator: false,
    indicatorTimer: null,
  };
  if (input.confirm) {
    entry.indicatorTimer = setTimeout(() => {
      if (getPendingArchiveAttempt(input.workspace) !== entry || entry.phase !== "checking") return;
      entry.indicatorTimer = null;
      entry.showIndicator = true;
      notifyArchiveAttemptListeners();
    }, ARCHIVE_PENDING_INDICATOR_DELAY_MS);
  }
  setPendingArchiveAttempt(input.workspace, entry);
  notifyArchiveAttemptListeners();
  try {
    const confirmed = input.confirm
      ? await input.confirm({
          onAwaitingConfirmation: () => {
            if (getPendingArchiveAttempt(input.workspace) !== entry || entry.phase !== "checking")
              return;
            if (entry.indicatorTimer !== null) {
              clearTimeout(entry.indicatorTimer);
              entry.indicatorTimer = null;
            }
            entry.phase = "awaiting-confirmation";
            entry.showIndicator = false;
            notifyArchiveAttemptListeners();
          },
        })
      : undefined;
    if (confirmed === null) return;
    if (!isWorkspaceListed(input.workspace)) return;
    // Archive hides the row synchronously. Undo can restore it and start a new
    // archive while the previous daemon request is still settling.
    return input.archive(confirmed);
  } finally {
    if (entry.indicatorTimer !== null) {
      clearTimeout(entry.indicatorTimer);
      entry.indicatorTimer = null;
    }
    deletePendingArchiveAttempt(input.workspace);
    notifyArchiveAttemptListeners();
  }
}

export interface WorkspaceDirectoryLeftBehind {
  path: string;
  reason: string;
}

export interface WorkspaceArchiveClient {
  archiveWorkspace: (
    workspaceId: string,
    requestId?: string,
    options?: { force?: boolean },
  ) => Promise<{
    error: string | null;
    canceled?: boolean;
    warnings?: WorkspaceArchiveWarning[];
    directoryLeftBehind?: WorkspaceDirectoryLeftBehind;
  }>;
}

/**
 * The host refused a non-forced archive because archiving now would lose something, for example
 * when a file changed after the app's inspect. Nothing was changed. Archive again with `force` once
 * the user confirms the warnings.
 */
export class WorkspaceArchiveBlockedError extends Error {
  constructor(
    readonly warnings: WorkspaceArchiveWarning[],
    message: string,
  ) {
    super(message);
    this.name = "WorkspaceArchiveBlockedError";
  }
}

interface WorkspaceArchiveUndoClient {
  undoWorkspaceArchive: (workspaceId: string) => Promise<void>;
}

/**
 * `archived` carries the directory the host could not remove after archiving, if any.
 * `canceled`: an undo stopped the archive on the host before it finished.
 */
export type WorkspaceArchiveOutcome =
  | { status: "archived"; directoryLeftBehind: WorkspaceDirectoryLeftBehind | null }
  | { status: "canceled" };

export interface OptimisticWorkspaceArchive {
  /** The row as it was before the archive hid it, for undo to put back. */
  hidden: WorkspaceDescriptor | null;
  /** Active agents in this workspace at archive time, so undo only marks them as unarchiving. */
  archivedAgentIds: ReadonlySet<string>;
  done: Promise<WorkspaceArchiveOutcome>;
}

interface OptimisticWorkspaceArchiveSnapshot {
  workspace: WorkspaceDescriptor | null;
  archivedAgentIds: ReadonlySet<string>;
  intent: WorkspaceArchiveIntent;
}

export interface WorkspaceArchiveFailure {
  serverId: string;
  workspaceId: string;
  error: unknown;
}

function isWorkspaceArchiveFailure(error: unknown): error is WorkspaceArchiveFailure {
  return (
    typeof error === "object" &&
    error !== null &&
    "serverId" in error &&
    typeof error.serverId === "string" &&
    "workspaceId" in error &&
    typeof error.workspaceId === "string" &&
    "error" in error
  );
}

function findListedWorkspace(workspace: WorkspaceArchiveTarget): WorkspaceDescriptor | null {
  const workspaces = useSessionStore.getState().sessions[workspace.serverId]?.workspaces;
  const workspaceKey = resolveWorkspaceMapKeyByIdentity({
    workspaces,
    workspaceId: workspace.workspaceId,
  });
  return workspaceKey ? (workspaces?.get(workspaceKey) ?? null) : null;
}

/** True when the workspace is in this client's list, for example after another client restored it. */
export function isWorkspaceListed(workspace: WorkspaceArchiveTarget): boolean {
  return findListedWorkspace(workspace) !== null;
}

function listActiveWorkspaceAgentIds(workspace: WorkspaceArchiveTarget): Set<string> {
  const agents = useSessionStore.getState().sessions[workspace.serverId]?.agents;
  const activeAgentIds = new Set<string>();
  const targetWorkspaceId = normalizeWorkspaceOpaqueId(workspace.workspaceId);
  if (!agents || !targetWorkspaceId) return activeAgentIds;
  for (const agent of agents.values()) {
    if (normalizeWorkspaceOpaqueId(agent.workspaceId) === targetWorkspaceId && !agent.archivedAt) {
      activeAgentIds.add(agent.id);
    }
  }
  return activeAgentIds;
}

function hideWorkspaceOptimistically(
  workspace: WorkspaceArchiveTarget,
): OptimisticWorkspaceArchiveSnapshot {
  const snapshot = findListedWorkspace(workspace);
  const archivedAgentIds = listActiveWorkspaceAgentIds(workspace);
  const pendingUndoArchivedAgentIds = getWorkspaceArchiveUndoArchivedAgentIds(workspace);
  if (pendingUndoArchivedAgentIds) {
    for (const agentId of pendingUndoArchivedAgentIds) {
      archivedAgentIds.add(agentId);
    }
  }
  const intent = markWorkspaceArchivePending({
    serverId: workspace.serverId,
    workspaceId: workspace.workspaceId,
  });
  getHostRuntimeStore().removeWorkspaceSnapshot(workspace.serverId, workspace.workspaceId);
  return { workspace: snapshot, archivedAgentIds, intent };
}

/**
 * Puts back a row whose archive did not happen. Skipped when a newer request on this client
 * (an undo, or another archive) owns the row by now.
 */
function restoreOptimisticallyHiddenWorkspace(input: {
  serverId: string;
  snapshot: OptimisticWorkspaceArchiveSnapshot;
}): void {
  if (!isWorkspaceArchiveIntentCurrent(input.snapshot.intent)) return;
  settleWorkspaceArchiveIntent(input.snapshot.intent);
  if (input.snapshot.workspace) {
    getHostRuntimeStore().acceptWorkspaceSnapshots(input.serverId, [input.snapshot.workspace]);
  }
}

/** History fetched before the archive still lists the workspace's agents as active. */
function invalidateAgentHistory(serverId: string): void {
  void queryClient.invalidateQueries({ queryKey: agentHistoryQueryKey(serverId) });
  void queryClient.invalidateQueries({ queryKey: allAgentHistoryQueryRootKey() });
}

async function archiveWorkspaceOrThrow(input: {
  client: WorkspaceArchiveClient;
  workspaceId: string;
  force?: boolean;
}): Promise<WorkspaceArchiveOutcome> {
  const payload = input.force
    ? await input.client.archiveWorkspace(input.workspaceId, undefined, { force: true })
    : await input.client.archiveWorkspace(input.workspaceId);
  if (payload.canceled) {
    return { status: "canceled" };
  }
  if (payload.warnings && payload.warnings.length > 0) {
    throw new WorkspaceArchiveBlockedError(
      payload.warnings,
      payload.error ?? payload.warnings[0]!.message,
    );
  }
  if (payload.error) {
    throw new Error(payload.error);
  }
  return { status: "archived", directoryLeftBehind: payload.directoryLeftBehind ?? null };
}

/**
 * Hides the row now and archives it on the host. A failed archive puts the row back, and so
 * does a canceled one: an undo from another client stopped it, so the workspace stays.
 */
export function beginOptimisticWorkspaceArchive(input: {
  client: WorkspaceArchiveClient;
  workspace: WorkspaceArchiveTarget;
  force?: boolean;
}): OptimisticWorkspaceArchive {
  const snapshot = hideWorkspaceOptimistically(input.workspace);
  const done = (async () => {
    try {
      const outcome = await archiveWorkspaceOrThrow({
        client: input.client,
        workspaceId: input.workspace.workspaceId,
        force: input.force,
      });
      if (outcome.status === "canceled") {
        restoreOptimisticallyHiddenWorkspace({ serverId: input.workspace.serverId, snapshot });
      } else {
        invalidateAgentHistory(input.workspace.serverId);
      }
      return outcome;
    } catch (error) {
      restoreOptimisticallyHiddenWorkspace({ serverId: input.workspace.serverId, snapshot });
      throw error;
    }
  })();
  return { hidden: snapshot.workspace, archivedAgentIds: snapshot.archivedAgentIds, done };
}

export async function archiveWorkspaceOptimistically(input: {
  client: WorkspaceArchiveClient;
  workspace: WorkspaceArchiveTarget;
  force?: boolean;
}): Promise<WorkspaceArchiveOutcome> {
  return beginOptimisticWorkspaceArchive(input).done;
}

/**
 * Puts the archived row back now and asks the host to undo the archive, whether it is still
 * running or already finished. A failed undo hides the row again, unless the user archived
 * it again in the meantime.
 */
export async function undoWorkspaceArchiveOptimistically(input: {
  client: WorkspaceArchiveUndoClient;
  workspace: WorkspaceArchiveTarget;
  hidden: WorkspaceDescriptor | null;
  archivedAgentIds?: ReadonlySet<string>;
}): Promise<void> {
  const { serverId, workspaceId } = input.workspace;
  const intent = markWorkspaceArchiveUndoPending({
    serverId,
    workspaceId,
    archivedAgentIds: input.archivedAgentIds,
  });
  if (input.hidden) {
    getHostRuntimeStore().acceptWorkspaceSnapshots(serverId, [input.hidden]);
  }
  try {
    await input.client.undoWorkspaceArchive(workspaceId);
  } catch (error) {
    if (isWorkspaceArchiveIntentCurrent(intent)) {
      getHostRuntimeStore().removeWorkspaceSnapshot(serverId, workspaceId);
    }
    throw error;
  } finally {
    settleWorkspaceArchiveIntent(intent);
  }
}

export async function archiveWorkspacesOptimistically(input: {
  getClient: (serverId: string) => WorkspaceArchiveClient | null;
  workspaces: WorkspaceArchiveTarget[];
}): Promise<WorkspaceArchiveFailure[]> {
  const results = await Promise.allSettled(
    input.workspaces.map(async (workspace) => {
      const client = input.getClient(workspace.serverId);
      if (!client) {
        throw {
          serverId: workspace.serverId,
          workspaceId: workspace.workspaceId,
          error: new Error(i18n.t("sidebar.workspace.toasts.hostDisconnected")),
        } satisfies WorkspaceArchiveFailure;
      }

      try {
        await archiveWorkspaceOptimistically({
          client,
          workspace,
        });
      } catch (error) {
        throw {
          serverId: workspace.serverId,
          workspaceId: workspace.workspaceId,
          error,
        } satisfies WorkspaceArchiveFailure;
      }
    }),
  );

  return results.flatMap((result) =>
    result.status === "rejected" && isWorkspaceArchiveFailure(result.reason) ? [result.reason] : [],
  );
}
