import type { ProjectPlacementPayload } from "@getpaseo/protocol/messages";
import { deriveProjectKey, deriveProjectName } from "@/utils/agent-grouping";

function normalizeWorkingDirectory(cwd: string): string {
  const trimmed = cwd.trim();
  return trimmed.length > 0 ? trimmed : ".";
}

export function deriveProjectPlacementFromCwd(cwd: string): ProjectPlacementPayload {
  const normalizedCwd = normalizeWorkingDirectory(cwd);
  const projectKey = deriveProjectKey(normalizedCwd);

  return {
    projectKey,
    projectName: deriveProjectName(projectKey),
    workspaceName: null,
    checkout: {
      cwd: normalizedCwd,
      isGit: false,
      currentBranch: null,
      remoteUrl: null,
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    },
  };
}

/**
 * Null is an answer: the agent's workspace belongs to no project. Only a placement nobody sent is
 * derived from the working directory.
 */
export function resolveProjectPlacement(input: {
  projectPlacement: ProjectPlacementPayload | null | undefined;
  cwd: string;
}): ProjectPlacementPayload | null {
  if (input.projectPlacement === undefined) {
    return deriveProjectPlacementFromCwd(input.cwd);
  }
  return input.projectPlacement;
}
