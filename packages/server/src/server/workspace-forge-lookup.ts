import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";

/** Whether the checkout has a branch and a hosted remote, so a forge can be asked about it. */
export function snapshotHasForgeLookup(snapshot: WorkspaceGitRuntimeSnapshot): boolean {
  const isGitRepo = snapshot.git.isGit;
  const hasBranch = Boolean(snapshot.git.currentBranch);
  const remoteUrl = snapshot.git.remoteUrl;
  if (!isGitRepo || !hasBranch || !remoteUrl) {
    return false;
  }
  return Boolean(parseGitRemoteLocation(remoteUrl)?.host);
}
