import { selectPrHintFromStatus, type PrHint } from "@/git/pr-hint";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import { projectDisplayNameFromProjectId } from "@/utils/project-display-name";

/**
 * What the meta line reports about a workspace, read off its descriptor once so every surface
 * that draws the line agrees on what the branch, project and change request are.
 */
export interface WorkspaceMetaFacts {
  /** Null when the workspace belongs to no project. */
  projectId: string | null;
  projectName: string | null;
  workspaceName: string;
  currentBranch: string | null;
  prHint: PrHint | null;
  /** Null when the workspace has no changes, so a caller never draws a zero diff. */
  diffStat: { additions: number; deletions: number } | null;
}

/** Null when the workspace belongs to no project: there is no project to name. */
export function projectNameForWorkspace(workspace: WorkspaceDescriptor): string | null {
  if (workspace.projectId === null) {
    return null;
  }
  return (
    workspace.projectCustomName ??
    workspace.projectDisplayName ??
    projectDisplayNameFromProjectId(workspace.projectId)
  );
}

/** A detached HEAD has no branch to name. */
export function normalizeCurrentBranch(currentBranch: string | null | undefined): string | null {
  if (!currentBranch) {
    return null;
  }
  const trimmed = currentBranch.trim();
  return trimmed.length === 0 || trimmed === "HEAD" ? null : trimmed;
}

export function selectWorkspaceMetaFacts(workspace: WorkspaceDescriptor): WorkspaceMetaFacts {
  const { diffStat } = workspace;
  const rawBranch =
    workspace.gitRuntime?.currentBranch !== undefined
      ? workspace.gitRuntime.currentBranch
      : workspace.branch;
  return {
    projectId: workspace.projectId,
    projectName: projectNameForWorkspace(workspace),
    workspaceName: workspace.name,
    currentBranch: normalizeCurrentBranch(rawBranch),
    prHint: selectPrHintFromStatus(workspace.githubRuntime?.pullRequest, workspace.forge),
    diffStat: diffStat && (diffStat.additions > 0 || diffStat.deletions > 0) ? diffStat : null,
  };
}
