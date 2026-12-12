import type { CheckoutStatusClient } from "@/git/checkout-status-cache";
import { confirmDialog } from "@/utils/confirm-dialog";
import { i18n } from "@/i18n/i18next";

export interface WorktreeArchiveRisk {
  isDirty?: boolean | null;
  aheadOfOrigin?: number | null;
  diffStat?: { additions: number; deletions: number } | null;
  runningAgentCount?: number | null;
}

export interface WorktreeArchiveRiskInput {
  archiveHasUncommittedChanges?: boolean | null;
  archiveUnpushedCommitCount?: number | null;
  diffStat?: WorktreeArchiveRisk["diffStat"];
}

export interface WorktreeArchiveConfirmationInput extends WorktreeArchiveRisk {
  workspaceName: string;
}

export interface WorktreeArchiveWarningLabels {
  title: (workspaceName: string) => string;
  confirm: string;
  cancel: string;
  uncommittedChanges: string;
  uncommittedChangesWithDiff: (diffStat: string) => string;
  addedLine: (count: number) => string;
  deletedLine: (count: number) => string;
  unpushedCommit: (count: number) => string;
  runningAgents?: (count: number) => string;
}

export function createWorktreeArchiveWarningLabels(
  translate: (key: string, options?: Record<string, unknown>) => string,
): WorktreeArchiveWarningLabels {
  return {
    title: (workspaceName) =>
      translate("workspace.git.actions.archiveWarning.title", { workspaceName }),
    confirm: translate("workspace.git.actions.archiveWarning.confirm"),
    cancel: translate("workspace.git.actions.archiveWarning.cancel"),
    uncommittedChanges: translate("workspace.git.actions.archiveWarning.uncommittedChanges"),
    uncommittedChangesWithDiff: (diffStat) =>
      translate("workspace.git.actions.archiveWarning.uncommittedChangesWithDiff", { diffStat }),
    addedLine: (count) =>
      translate(
        count === 1
          ? "workspace.git.actions.archiveWarning.addedLine"
          : "workspace.git.actions.archiveWarning.addedLines",
        { count },
      ),
    deletedLine: (count) =>
      translate(
        count === 1
          ? "workspace.git.actions.archiveWarning.deletedLine"
          : "workspace.git.actions.archiveWarning.deletedLines",
        { count },
      ),
    unpushedCommit: (count) =>
      translate(
        count === 1
          ? "workspace.git.actions.archiveWarning.unpushedCommit"
          : "workspace.git.actions.archiveWarning.unpushedCommits",
        { count },
      ),
    runningAgents: (count) =>
      translate(
        count === 1
          ? "workspace.git.actions.archiveWarning.runningAgent"
          : "workspace.git.actions.archiveWarning.runningAgents",
        { count },
      ),
  };
}

export const DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS: WorktreeArchiveWarningLabels =
  createWorktreeArchiveWarningLabels((key, options) => i18n.t(key, options));

/**
 * Reads the worktree's uncommitted changes and unpushed commits from its host. A directory the
 * host no longer reads as a git checkout has neither. Rejects when the host can't read it.
 */
export async function readWorktreeArchiveRisk(
  client: CheckoutStatusClient,
  workspaceDirectory: string,
): Promise<Pick<WorktreeArchiveRisk, "isDirty" | "aheadOfOrigin">> {
  const status = await client.getCheckoutStatus(workspaceDirectory);
  if (status.error) {
    throw new Error(status.error.message);
  }
  return { isDirty: status.isDirty ?? false, aheadOfOrigin: status.aheadOfOrigin };
}

export function toWorktreeArchiveRisk(input: WorktreeArchiveRiskInput): WorktreeArchiveRisk {
  return {
    isDirty: input.archiveHasUncommittedChanges,
    aheadOfOrigin: input.archiveUnpushedCommitCount,
    diffStat: input.diffStat,
  };
}

function formatDiffStat(
  diffStat: WorktreeArchiveRisk["diffStat"],
  labels: WorktreeArchiveWarningLabels,
): string | null {
  if (!diffStat) {
    return null;
  }

  const parts: string[] = [];
  if (diffStat.additions > 0) {
    parts.push(labels.addedLine(diffStat.additions));
  }
  if (diffStat.deletions > 0) {
    parts.push(labels.deletedLine(diffStat.deletions));
  }

  return parts.length > 0 ? parts.join(", ") : null;
}

export function buildWorktreeArchiveRiskReasons(
  input: WorktreeArchiveRisk,
  labels: WorktreeArchiveWarningLabels = DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
): string[] {
  const reasons: string[] = [];
  const diffStat = input.diffStat;
  const hasDiffStatChanges = diffStat ? diffStat.additions > 0 || diffStat.deletions > 0 : false;
  const hasUncommittedChanges =
    input.isDirty === true || (input.isDirty == null && hasDiffStatChanges);

  if (hasUncommittedChanges) {
    const diffStatLabel = formatDiffStat(diffStat, labels);
    reasons.push(
      diffStatLabel ? labels.uncommittedChangesWithDiff(diffStatLabel) : labels.uncommittedChanges,
    );
  }

  if ((input.aheadOfOrigin ?? 0) > 0) {
    const aheadOfOrigin = input.aheadOfOrigin ?? 0;
    reasons.push(labels.unpushedCommit(aheadOfOrigin));
  }

  if ((input.runningAgentCount ?? 0) > 0) {
    const runningAgentCount = input.runningAgentCount ?? 0;
    const formatRunningAgents =
      labels.runningAgents ?? DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS.runningAgents!;
    reasons.push(formatRunningAgents(runningAgentCount));
  }

  return reasons;
}

export function buildWorktreeArchiveConfirmationMessage(
  input: WorktreeArchiveConfirmationInput,
  labels: WorktreeArchiveWarningLabels = DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
): string | null {
  const reasons = buildWorktreeArchiveRiskReasons(input, labels);
  if (reasons.length === 0) {
    return null;
  }

  return reasons.join("\n");
}

export async function confirmRiskyWorktreeArchive(
  input: WorktreeArchiveConfirmationInput,
  labels: WorktreeArchiveWarningLabels = DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
  options?: { onPromptOpen?: () => void },
): Promise<boolean> {
  const message = buildWorktreeArchiveConfirmationMessage(input, labels);
  if (!message) {
    return true;
  }

  options?.onPromptOpen?.();
  return await confirmDialog({
    title: labels.title(input.workspaceName),
    message,
    confirmLabel: labels.confirm,
    cancelLabel: labels.cancel,
    destructive: true,
  });
}

export async function confirmRiskyBulkWorktreeArchive(
  input: {
    totalCount: number;
    riskyWorkspaces: readonly WorktreeArchiveConfirmationInput[];
  },
  labels: WorktreeArchiveWarningLabels = DEFAULT_WORKTREE_ARCHIVE_WARNING_LABELS,
): Promise<boolean> {
  const lines: string[] = [];
  let singleRisky: WorktreeArchiveConfirmationInput | null = null;
  for (const workspace of input.riskyWorkspaces) {
    const reasons = buildWorktreeArchiveRiskReasons(workspace, labels);
    if (reasons.length === 0) continue;
    singleRisky = workspace;
    lines.push(
      i18n.t("workspace.git.actions.archiveWarning.bulkWorkspaceReason", {
        workspaceName: workspace.workspaceName,
        reason: reasons.join(", "),
      }),
    );
  }
  if (lines.length === 0) {
    return true;
  }
  if (input.totalCount === 1 && singleRisky) {
    return await confirmRiskyWorktreeArchive(singleRisky, labels);
  }

  return await confirmDialog({
    title: i18n.t("workspace.git.actions.archiveWarning.bulkTitle", {
      count: input.totalCount,
    }),
    message: lines.join("\n"),
    confirmLabel: labels.confirm,
    cancelLabel: labels.cancel,
    destructive: true,
  });
}
