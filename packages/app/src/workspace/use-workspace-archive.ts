import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useToast } from "@/contexts/toast-context";
import {
  confirmRiskyWorktreeArchive,
  createWorktreeArchiveWarningLabels,
  readWorktreeArchiveRisk,
  type WorktreeArchiveWarningLabels,
} from "@/git/worktree-archive-warning";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { getCurrentWorkspaceArchiveImpact } from "@/workspace/archive-impact";
import { archiveWorkspaceWithUndo, supportsWorkspaceArchiveUndo } from "@/workspace/archive-undo";
import { parseWorkspaceRef } from "@/workspace/ref";
import {
  archiveWorkspaceOptimistically,
  isWorkspaceArchiveAttemptPending,
  isWorkspaceArchiveIndicatorVisible,
  runWorkspaceArchiveAttempt,
  subscribeWorkspaceArchiveAttempts,
  type WorkspaceArchiveConfirmContext,
  type WorkspaceArchiveTarget,
} from "@/workspace/workspace-archive";

function purgeArchivedWorkspaceState(input: { serverId: string; workspaceId: string }): void {
  const workspaceKey = buildWorkspaceTabPersistenceKey(input);
  if (workspaceKey) {
    useWorkspaceLayoutStore.getState().purgeWorkspace(workspaceKey);
  }
}

export interface ArchiveWorkspaceInput {
  serverId: string;
  workspaceId: string;
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  workspaceDirectory: string;
  name: string;
  /** Labels the warning's line counts. Whether to warn comes from the host's git state. */
  diffStat?: { additions: number; deletions: number } | null;
  warningLabels?: WorktreeArchiveWarningLabels;
  /** Runs once the archive starts, with the workspace being archived. */
  onArchiveStarted: (workspace: WorkspaceArchiveTarget) => void;
  onSetHiding?: (hiding: boolean) => void;
}

export interface WorkspaceArchiveController {
  archive: () => void;
  /** True from the press until the archive starts or you cancel it, wherever it was pressed. */
  isConfirming: boolean;
  /** True only after a brief delay while waiting on the host's pre-archive check. */
  isShowingArchiveIndicator: boolean;
}

export function useWorkspaceArchive(
  input: ArchiveWorkspaceInput | null,
): WorkspaceArchiveController {
  const targetRef = input ? parseWorkspaceRef(input) : null;
  const target = input && targetRef ? input : null;
  const customWarningLabels = target?.warningLabels;
  const onArchiveStarted = target?.onArchiveStarted ?? null;
  const { t } = useTranslation();
  const toast = useToast();
  const warningLabels = useMemo(
    () => customWarningLabels ?? createWorktreeArchiveWarningLabels(t),
    [customWarningLabels, t],
  );
  // The archive starts after the host answers and you confirm. By then you may have opened another
  // workspace, so the redirect reads the selection from the latest render.
  const onArchiveStartedRef = useRef(onArchiveStarted);
  onArchiveStartedRef.current = onArchiveStarted;

  const archiveWorkspaceRecord = useCallback(
    async (resolved: ArchiveWorkspaceInput, options?: { force: boolean }) => {
      const client = getHostRuntimeStore().getClient(resolved.serverId);
      if (!client) {
        toast.error(t("sidebar.workspace.toasts.hostDisconnected"));
        return;
      }
      const workspace = { serverId: resolved.serverId, workspaceId: resolved.workspaceId };
      resolved.onSetHiding?.(true);
      try {
        onArchiveStartedRef.current?.(workspace);
        if (supportsWorkspaceArchiveUndo(resolved.serverId)) {
          await archiveWorkspaceWithUndo({
            client,
            workspace,
            force: options?.force,
            toast,
            onArchiveCommitted: () => purgeArchivedWorkspaceState(workspace),
          });
        } else {
          // COMPAT(workspaceArchiveUndo): hosts before v0.15.3 cannot undo; remove after 2027-05-06.
          await archiveWorkspaceOptimistically({ client, workspace, force: options?.force });
          purgeArchivedWorkspaceState(workspace);
        }
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : t("sidebar.workspace.toasts.archiveFailed"),
        );
      } finally {
        resolved.onSetHiding?.(false);
      }
    },
    [t, toast],
  );

  // Ask the host what the archive would lose (combined with any running agents).
  const confirmWorktreeArchive = useCallback(
    async (
      resolved: ArchiveWorkspaceInput,
      context: WorkspaceArchiveConfirmContext,
    ): Promise<{ force: boolean } | null> => {
      const client = getHostRuntimeStore().getClient(resolved.serverId);
      if (!client) {
        toast.error(t("sidebar.workspace.toasts.hostDisconnected"));
        return null;
      }
      const risk = await readWorktreeArchiveRisk(client, resolved.workspaceDirectory).catch(
        (error: unknown) => {
          toast.error(
            error instanceof Error ? error.message : t("sidebar.workspace.toasts.archiveFailed"),
          );
          return null;
        },
      );
      if (!risk) {
        return null;
      }
      const { runningAgentCount } = getCurrentWorkspaceArchiveImpact({
        serverId: resolved.serverId,
        workspaceId: resolved.workspaceId,
      });
      const confirmed = await confirmRiskyWorktreeArchive(
        {
          workspaceName: resolved.name,
          diffStat: resolved.diffStat,
          ...risk,
          ...(runningAgentCount > 0 ? { runningAgentCount } : {}),
        },
        warningLabels,
        { onPromptOpen: context.onAwaitingConfirmation },
      );
      return confirmed ? { force: risk.isDirty === true } : null;
    },
    [t, toast, warningLabels],
  );

  const confirmRunningAgentsArchive = useCallback(
    async (
      resolved: ArchiveWorkspaceInput,
      context: WorkspaceArchiveConfirmContext,
    ): Promise<{ force: boolean } | null> => {
      const { runningAgentCount } = getCurrentWorkspaceArchiveImpact({
        serverId: resolved.serverId,
        workspaceId: resolved.workspaceId,
      });
      if (runningAgentCount === 0) {
        return { force: false };
      }
      const confirmed = await confirmRiskyWorktreeArchive(
        {
          workspaceName: resolved.name,
          runningAgentCount,
        },
        warningLabels,
        { onPromptOpen: context.onAwaitingConfirmation },
      );
      return confirmed ? { force: false } : null;
    },
    [warningLabels],
  );

  const readIsConfirming = useCallback(
    () => (targetRef ? isWorkspaceArchiveAttemptPending(targetRef) : false),
    [targetRef],
  );
  const isConfirming = useSyncExternalStore(
    subscribeWorkspaceArchiveAttempts,
    readIsConfirming,
    readIsConfirming,
  );
  const readIsShowingArchiveIndicator = useCallback(
    () => (targetRef ? isWorkspaceArchiveIndicatorVisible(targetRef) : false),
    [targetRef],
  );
  const isShowingArchiveIndicator = useSyncExternalStore(
    subscribeWorkspaceArchiveAttempts,
    readIsShowingArchiveIndicator,
    readIsShowingArchiveIndicator,
  );

  const archive = useCallback(() => {
    if (!target) {
      return;
    }
    let confirm:
      | ((context: WorkspaceArchiveConfirmContext) => Promise<{ force: boolean } | null>)
      | undefined;
    if (target.workspaceKind === "worktree") {
      confirm = (context) => confirmWorktreeArchive(target, context);
    } else if (
      getCurrentWorkspaceArchiveImpact({
        serverId: target.serverId,
        workspaceId: target.workspaceId,
      }).runningAgentCount > 0
    ) {
      confirm = (context) => confirmRunningAgentsArchive(target, context);
    }
    void runWorkspaceArchiveAttempt({
      workspace: { serverId: target.serverId, workspaceId: target.workspaceId },
      confirm,
      archive: (options) => archiveWorkspaceRecord(target, options),
    });
  }, [archiveWorkspaceRecord, confirmRunningAgentsArchive, confirmWorktreeArchive, target]);

  return {
    archive,
    isConfirming,
    isShowingArchiveIndicator,
  };
}
