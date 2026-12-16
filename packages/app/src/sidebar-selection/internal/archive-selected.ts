import type { ToastApi } from "@/components/toast-host";
import type { CheckoutStatusClient } from "@/git/checkout-status-cache";
import {
  buildWorktreeArchiveRiskReasons,
  readWorktreeArchiveRisk,
  type WorktreeArchiveRisk,
} from "@/git/worktree-archive-warning";
import type { SidebarWorkspaceEntry } from "@/hooks/use-sidebar-workspaces-list";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { redirectIfArchivingActiveWorkspace } from "@/utils/sidebar-workspace-archive-redirect";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import {
  archiveWorkspacesWithUndo,
  hasUndoableWorkspaceArchive,
  presentWorkspaceDirectoryLeftBehindNotice,
  supportsWorkspaceArchiveUndo,
  type UndoableWorkspaceArchiveClient,
  type UndoableWorkspaceArchiveEntryInput,
  type WorkspaceArchiveBatch,
  type WorkspaceArchiveBatchResult,
} from "@/workspace/archive-undo";
import {
  confirmWorkspaceArchiveWarnings,
  describeWorkspaceArchiveWarning,
  inspectWorkspaceArchiveWarnings,
  supportsWorkspaceArchiveWarnings,
  type WorkspaceArchiveInspectClient,
} from "@/workspace/archive-warnings";
import {
  archiveWorkspaceOptimistically,
  WorkspaceArchiveBlockedError,
  type WorkspaceArchiveTarget,
} from "@/workspace/workspace-archive";
import { getCurrentWorkspaceArchiveImpact } from "@/workspace/archive-impact";

export interface BulkArchiveClient
  extends UndoableWorkspaceArchiveClient, CheckoutStatusClient, WorkspaceArchiveInspectClient {}

export interface BulkArchiveWorkspacesDeps {
  getClient: (serverId: string) => BulkArchiveClient | null;
  supportsUndo: (serverId: string) => boolean;
  supportsArchiveWarnings: (serverId: string) => boolean;
  readWorktreeRisk: typeof readWorktreeArchiveRisk;
  confirmArchiveWarnings: typeof confirmWorkspaceArchiveWarnings;
  archiveWithUndo: typeof archiveWorkspacesWithUndo;
  archiveWithoutUndo: typeof archiveWorkspaceOptimistically;
  hasActiveUndo: () => boolean;
  purgeWorkspaceState: (workspace: WorkspaceArchiveTarget) => void;
  redirectActiveWorkspace: (workspace: WorkspaceArchiveTarget) => void;
}

function defaultPurgeWorkspaceState(workspace: WorkspaceArchiveTarget): void {
  const workspaceKey = buildWorkspaceTabPersistenceKey(workspace);
  if (workspaceKey) {
    useWorkspaceLayoutStore.getState().purgeWorkspace(workspaceKey);
  }
}

export function createDefaultBulkArchiveDeps(
  getActiveWorkspaceSelection: () => ActiveWorkspaceSelection | null,
): BulkArchiveWorkspacesDeps {
  return {
    getClient: (serverId) => getHostRuntimeStore().getClient(serverId),
    supportsUndo: supportsWorkspaceArchiveUndo,
    supportsArchiveWarnings: supportsWorkspaceArchiveWarnings,
    readWorktreeRisk: readWorktreeArchiveRisk,
    confirmArchiveWarnings: confirmWorkspaceArchiveWarnings,
    archiveWithUndo: archiveWorkspacesWithUndo,
    archiveWithoutUndo: archiveWorkspaceOptimistically,
    hasActiveUndo: hasUndoableWorkspaceArchive,
    purgeWorkspaceState: defaultPurgeWorkspaceState,
    redirectActiveWorkspace: (workspace) => {
      redirectIfArchivingActiveWorkspace({
        serverId: workspace.serverId,
        workspaceId: workspace.workspaceId,
        activeWorkspaceSelection: getActiveWorkspaceSelection(),
      });
    },
  };
}

function formatArchiveFailureMessage(failures: ReadonlyArray<{ error: unknown }>): string {
  if (failures.length > 1) {
    return i18n.t("sidebar.workspace.toasts.archiveMultipleFailed", { count: failures.length });
  }
  const error = failures[0]?.error;
  return error instanceof Error ? error.message : i18n.t("sidebar.workspace.toasts.archiveFailed");
}

interface ResolvedWorkspaceTarget {
  entry: SidebarWorkspaceEntry;
  client: BulkArchiveClient;
}

/** One selected workspace, what archiving it would lose, and whether to archive it anyway. */
interface PlannedWorkspaceArchive extends ResolvedWorkspaceTarget {
  /** In the user's words. Empty when nothing warns. */
  reasons: string[];
  force: boolean;
}

interface PlannedArchiveFailure {
  item: PlannedWorkspaceArchive;
  error: unknown;
}

function groupByHost(
  items: readonly ResolvedWorkspaceTarget[],
): Map<string, ResolvedWorkspaceTarget[]> {
  const groups = new Map<string, ResolvedWorkspaceTarget[]>();
  for (const item of items) {
    const group = groups.get(item.entry.serverId);
    if (group) {
      group.push(item);
    } else {
      groups.set(item.entry.serverId, [item]);
    }
  }
  return groups;
}

/**
 * Asks each host once about its whole part of the selection, so two selected workspaces on one
 * worktree are judged together. A warned workspace is forced once the user confirms.
 */
async function planWithHostWarnings(
  items: readonly ResolvedWorkspaceTarget[],
): Promise<PlannedWorkspaceArchive[]> {
  const groups = await Promise.all(
    [...groupByHost(items).values()].map(async (group) => {
      const warnings = await inspectWorkspaceArchiveWarnings(
        group[0]!.client,
        group.map(({ entry }) => entry.workspaceId),
      );
      return group.map((item): PlannedWorkspaceArchive => {
        const workspaceWarnings = warnings.get(item.entry.workspaceId) ?? [];
        return {
          ...item,
          reasons: workspaceWarnings.map(describeWorkspaceArchiveWarning),
          force: workspaceWarnings.length > 0,
        };
      });
    }),
  );
  return groups.flat();
}

/**
 * COMPAT(workspaceArchiveWarnings): hosts before v0.22.0 do not check archives. The app reads git
 * status and running agents itself and forces only a dirty worktree. Remove after 2027-06-15.
 */
async function planWithClientChecks(
  items: readonly ResolvedWorkspaceTarget[],
  readWorktreeRisk: BulkArchiveWorkspacesDeps["readWorktreeRisk"],
): Promise<PlannedWorkspaceArchive[]> {
  return Promise.all(
    items.map(async (item): Promise<PlannedWorkspaceArchive> => {
      const { entry } = item;
      const { runningAgentCount } = getCurrentWorkspaceArchiveImpact({
        serverId: entry.serverId,
        workspaceId: entry.workspaceId,
      });
      const worktreeRisk: WorktreeArchiveRisk =
        entry.workspaceKind === "worktree"
          ? {
              diffStat: entry.diffStat,
              ...(await readWorktreeRisk(item.client, entry.workspaceDirectory)),
            }
          : {};
      return {
        ...item,
        reasons: buildWorktreeArchiveRiskReasons({ ...worktreeRisk, runningAgentCount }),
        force: worktreeRisk.isDirty === true,
      };
    }),
  );
}

async function planBulkArchive(
  items: readonly ResolvedWorkspaceTarget[],
  deps: BulkArchiveWorkspacesDeps,
): Promise<PlannedWorkspaceArchive[]> {
  const checkedByHost = items.filter((item) => deps.supportsArchiveWarnings(item.entry.serverId));
  const checkedByApp = items.filter((item) => !deps.supportsArchiveWarnings(item.entry.serverId));
  const planned = (
    await Promise.all([
      planWithHostWarnings(checkedByHost),
      planWithClientChecks(checkedByApp, deps.readWorktreeRisk),
    ])
  ).flat();
  // Keep the selection's order, so the dialog lists workspaces as the user sees them.
  const plannedByEntry = new Map(planned.map((item) => [item.entry, item]));
  return items.map((item) => plannedByEntry.get(item.entry)!);
}

function listWarnedWorkspaces(items: readonly PlannedWorkspaceArchive[]) {
  return items
    .filter((item) => item.reasons.length > 0)
    .map((item) => ({ workspaceName: item.entry.name, reasons: item.reasons }));
}

function toTarget(entry: SidebarWorkspaceEntry): WorkspaceArchiveTarget {
  return { serverId: entry.serverId, workspaceId: entry.workspaceId };
}

type ArchiveWithUndo = (
  entries: readonly UndoableWorkspaceArchiveEntryInput[],
) => Promise<WorkspaceArchiveBatchResult>;

interface PlannedArchiveResult {
  failures: PlannedArchiveFailure[];
  /** The Undo batch these archives went into. A retry joins it. */
  batch: WorkspaceArchiveBatch;
}

function directoryDepth(directory: string): number {
  return directory
    .replaceAll("\\", "/")
    .split("/")
    .filter((segment) => segment.length > 0).length;
}

/**
 * Orders nested child workspaces before their enclosing ancestor so a bulk archive of a managed
 * directory and a workspace nested inside it removes the child reference before the parent checks
 * whether its folder can be disposed. Equal-depth siblings keep their selection order.
 */
function sortDeeperPathsFirst(
  items: readonly PlannedWorkspaceArchive[],
): PlannedWorkspaceArchive[] {
  return [...items].sort(
    (left, right) =>
      directoryDepth(right.entry.workspaceDirectory) -
      directoryDepth(left.entry.workspaceDirectory),
  );
}

/**
 * Archives the planned workspaces. `archiveWithUndo` starts their Undo batch, or adds them to an
 * earlier one.
 */
async function archivePlanned(input: {
  items: readonly PlannedWorkspaceArchive[];
  archiveWithUndo: ArchiveWithUndo;
  toast: ToastApi;
  deps: BulkArchiveWorkspacesDeps;
}): Promise<PlannedArchiveResult> {
  const { items, toast, deps } = input;
  const ordered = sortDeeperPathsFirst(items);
  const undoable = ordered.filter((item) => deps.supportsUndo(item.entry.serverId));
  const legacy = ordered.filter((item) => !deps.supportsUndo(item.entry.serverId));

  const failures: PlannedArchiveFailure[] = [];
  let batch: WorkspaceArchiveBatch = {
    showPartialFailure: () => false,
    archiveMore: input.archiveWithUndo,
  };

  await Promise.all([
    undoable.length > 0
      ? (async () => {
          const result = await input.archiveWithUndo(
            undoable.map(({ entry, client, force }) => {
              const workspace = toTarget(entry);
              return {
                client,
                workspace,
                force,
                onArchiveCommitted: () => deps.purgeWorkspaceState(workspace),
              };
            }),
          );
          for (const failure of result.failures) {
            const item = undoable.find(
              ({ entry }) =>
                entry.serverId === failure.workspace.serverId &&
                entry.workspaceId === failure.workspace.workspaceId,
            );
            if (item) failures.push({ item, error: failure.error });
          }
          batch = result;
        })()
      : Promise.resolve(),
    // COMPAT(workspaceArchiveUndo): hosts before v0.15.3 cannot undo; remove after 2027-05-06.
    ...legacy.map(async (item) => {
      const workspace = toTarget(item.entry);
      try {
        const outcome = await deps.archiveWithoutUndo({
          client: item.client,
          workspace,
          force: item.force,
        });
        if (outcome.status === "archived" && outcome.directoryLeftBehind) {
          presentWorkspaceDirectoryLeftBehindNotice(toast, outcome.directoryLeftBehind);
        }
        deps.purgeWorkspaceState(workspace);
      } catch (error) {
        failures.push({ item, error });
      }
    }),
  ]);

  return { failures, batch };
}

function reportArchiveFailures(input: {
  failures: readonly PlannedArchiveFailure[];
  showPartialFailure: (message: string) => boolean;
  toast: ToastApi;
  fallbackErrorToast?: ToastApi;
  deps: BulkArchiveWorkspacesDeps;
}): void {
  if (input.failures.length === 0) return;
  const errorMessage = formatArchiveFailureMessage(input.failures);
  if (input.showPartialFailure(errorMessage)) return;
  // If a newer batch now owns the sidebar Undo toast, surface this older failure on the
  // app-level toast instead of displacing the active Undo window and purging its layouts.
  const errorToast = input.deps.hasActiveUndo()
    ? (input.fallbackErrorToast ?? input.toast)
    : input.toast;
  errorToast.error(errorMessage);
}

export async function archiveSelectedWorkspaces(input: {
  workspaces: readonly SidebarWorkspaceEntry[];
  toast: ToastApi;
  fallbackErrorToast?: ToastApi;
  onArchiveStarted: () => void;
  deps: BulkArchiveWorkspacesDeps;
}): Promise<boolean> {
  const { workspaces, toast, fallbackErrorToast, onArchiveStarted, deps } = input;
  if (workspaces.length === 0) return false;

  const resolved: ResolvedWorkspaceTarget[] = [];
  for (const entry of workspaces) {
    const client = deps.getClient(entry.serverId);
    if (!client) {
      toast.error(i18n.t("sidebar.workspace.toasts.hostDisconnected"));
      return false;
    }
    resolved.push({ entry, client });
  }

  let planned: PlannedWorkspaceArchive[];
  try {
    planned = await planBulkArchive(resolved, deps);
  } catch (error) {
    toast.error(
      error instanceof Error ? error.message : i18n.t("sidebar.workspace.toasts.archiveFailed"),
    );
    return false;
  }

  const warned = listWarnedWorkspaces(planned);
  if (warned.length > 0) {
    const confirmed = await deps.confirmArchiveWarnings({
      totalCount: planned.length,
      workspaces: warned,
    });
    if (!confirmed) {
      return false;
    }
  }

  // Redirect before optimistic removal hides the active workspace from the session store.
  for (const { entry } of planned) {
    deps.redirectActiveWorkspace(toTarget(entry));
  }

  onArchiveStarted();

  const first = await archivePlanned({
    items: planned,
    archiveWithUndo: (entries) => deps.archiveWithUndo({ entries, toast }),
    toast,
    deps,
  });
  const blocked: PlannedWorkspaceArchive[] = [];
  const failed: PlannedArchiveFailure[] = [];
  for (const failure of first.failures) {
    if (failure.error instanceof WorkspaceArchiveBlockedError) {
      blocked.push({
        ...failure.item,
        reasons: failure.error.warnings.map(describeWorkspaceArchiveWarning),
        force: true,
      });
    } else {
      failed.push(failure);
    }
  }
  reportArchiveFailures({
    failures: failed,
    showPartialFailure: first.batch.showPartialFailure,
    toast,
    fallbackErrorToast,
    deps,
  });
  if (blocked.length === 0) {
    return failed.length === 0;
  }

  // Something changed on the host after the inspect. The blocked rows are back; ask again with
  // the host's new warnings.
  const confirmed = await deps.confirmArchiveWarnings({
    totalCount: blocked.length,
    workspaces: listWarnedWorkspaces(blocked),
  });
  if (!confirmed) {
    return false;
  }
  // The retry joins the first batch's Undo, so one Undo still restores the whole selection.
  const retry = await archivePlanned({
    items: blocked,
    archiveWithUndo: first.batch.archiveMore,
    toast,
    deps,
  });
  reportArchiveFailures({
    failures: retry.failures,
    showPartialFailure: retry.batch.showPartialFailure,
    toast,
    fallbackErrorToast,
    deps,
  });
  return failed.length === 0 && retry.failures.length === 0;
}
