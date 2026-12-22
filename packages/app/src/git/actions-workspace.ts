import type { SessionsSnapshot } from "@/stores/session-store-hooks/selectors";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import {
  normalizeWorkspacePath,
  resolveWorkspaceMapKeyByIdentity,
} from "@/utils/workspace-identity";

export interface GitActionsWorkspaceInput {
  serverId: string;
  /** The workspace that renders the git actions, or null when the caller has none. */
  workspaceId: string | null | undefined;
  /** The checkout directory, used to find the workspace when the caller names none. */
  workspaceDirectory: string | null | undefined;
}

/**
 * The workspace descriptor the git actions archive. Returns the stored descriptor itself, so a
 * subscriber re-renders only when this workspace changes, not when another workspace on the host
 * does.
 */
export function selectGitActionsWorkspace(
  state: SessionsSnapshot,
  input: GitActionsWorkspaceInput,
): WorkspaceDescriptor | null {
  const workspaces = state.sessions[input.serverId]?.workspaces;
  const workspaceKey = input.workspaceId
    ? resolveWorkspaceMapKeyByIdentity({ workspaces, workspaceId: input.workspaceId })
    : null;
  if (workspaceKey) {
    return workspaces?.get(workspaceKey) ?? null;
  }
  const normalizedWorkspaceDirectory = normalizeWorkspacePath(input.workspaceDirectory);
  if (!normalizedWorkspaceDirectory) {
    return null;
  }
  for (const candidate of workspaces?.values() ?? []) {
    if (normalizeWorkspacePath(candidate.workspaceDirectory) === normalizedWorkspaceDirectory) {
      return candidate;
    }
  }
  return null;
}
