import { type CheckoutSnapshotFacts, configuredUpstreamRef } from "../utils/checkout-git.js";
import { isConventionalDefaultBranch } from "../utils/worktree-base-ref.js";
import { branchNameFromRef } from "../utils/worktree-metadata.js";
import type { WorkspaceGitRemoteRefChange } from "./workspace-git-fetch.js";

/**
 * Whether a remote ref's existence changed ("added" / "deleted"), or "unknown" when a
 * loose remote ref event arrives while `knownRemoteRefs` is null (cold start or post-reset)
 * and we cannot prove the ref already existed.
 */
export type RemoteRefExistenceChange = "added" | "deleted" | "unknown";

export interface RemoteBranchRefMatchInput {
  remoteRef: string;
  qualifiedRemoteRef: string;
  remotePrefix: string;
  changedBranch: string | null;
  existenceChange?: RemoteRefExistenceChange;
}

export function isRemoteHeadRef(remoteRef: string): boolean {
  return remoteRef === "HEAD" || remoteRef.endsWith("/HEAD");
}

export function collectRemoteRefParentPrefixes(refs: Iterable<string>): Set<string> {
  const prefixes = new Set<string>();
  for (const ref of refs) {
    let slash = ref.indexOf("/");
    while (slash !== -1) {
      const nextSlash = ref.indexOf("/", slash + 1);
      if (nextSlash === -1) {
        break;
      }
      prefixes.add(ref.slice(0, nextSlash));
      slash = nextSlash;
    }
  }
  return prefixes;
}

export function deleteAncestorPrefixes(refs: Set<string>, ref: string): void {
  let slash = ref.lastIndexOf("/");
  while (slash > 0) {
    const prefix = ref.slice(0, slash);
    if (!prefix.includes("/")) {
      break;
    }
    refs.delete(prefix);
    slash = prefix.lastIndexOf("/");
  }
}

function branchNameForRemotePrefix(
  ref: string | null | undefined,
  remotePrefix: string,
): string | null {
  if (!ref) {
    return null;
  }
  const bare = ref.replace(/^refs\/(heads|remotes)\//, "");
  return bare.startsWith(remotePrefix) ? bare.slice(remotePrefix.length) : bare;
}

// A ref appearing or disappearing can change which ref a branch name resolves to (a
// base of "main" may resolve to "origin/main" once it exists) and whether a checkout's
// own branch is published, so existence changes reach every checkout that names the
// branch in any form, not only those already pointing at the exact remote ref.
export function workspaceUsesRemoteBranchRef(
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
  input: RemoteBranchRefMatchInput,
): boolean {
  const trackedBranch = facts.branchMergeRef?.startsWith("refs/heads/")
    ? facts.branchMergeRef.slice("refs/heads/".length)
    : null;
  const configuredRemoteRef =
    facts.branchRemoteName && facts.branchRemoteName !== "." && trackedBranch
      ? `${facts.branchRemoteName}/${trackedBranch}`
      : null;
  const pushTargetRemoteRef =
    facts.pushTarget && facts.pushTarget.kind !== "publish"
      ? `${facts.pushTarget.remoteName}/${facts.pushTarget.headRef}`
      : null;
  const shortstatRemoteRef =
    facts.currentBranch &&
    (!facts.resolvedBaseRef || branchNameFromRef(facts.resolvedBaseRef) === facts.currentBranch)
      ? `origin/${facts.currentBranch}`
      : null;
  // A local base branch can compare against its origin branch when that is further ahead, so an
  // origin move has to reach the workspace while the local ref is still the selected base.
  const localBaseOriginRefs = [facts.storedBaseRef, facts.resolvedBaseRef, facts.comparisonBaseRef]
    .filter((ref): ref is string => Boolean(ref?.startsWith("refs/heads/")))
    .map((ref) => `refs/remotes/origin/${ref.slice("refs/heads/".length)}`);
  const refs = [
    facts.storedBaseRef,
    facts.resolvedBaseRef,
    facts.comparisonBaseRef,
    ...localBaseOriginRefs,
    configuredUpstreamRef(facts.upstreamStatus),
    configuredRemoteRef,
    pushTargetRemoteRef,
    shortstatRemoteRef,
  ];
  if (refs.some((ref) => ref === input.remoteRef || ref === input.qualifiedRemoteRef)) {
    return true;
  }
  if (input.changedBranch === null) {
    return false;
  }
  if (
    [...refs, facts.defaultBaseRef, facts.currentBranch, trackedBranch].some(
      (ref) => branchNameForRemotePrefix(ref, input.remotePrefix) === input.changedBranch,
    )
  ) {
    return true;
  }
  return isConventionalDefaultBranch(input.changedBranch) && input.existenceChange !== "deleted";
}

// True when every remote ref that appeared or disappeared since the last snapshot is one
// this fetch itself reported adding or deleting; anything else came from another client.
export function remoteRefShapeExplainedByChanges(
  known: ReadonlySet<string>,
  current: ReadonlySet<string>,
  changes: readonly WorkspaceGitRemoteRefChange[],
): boolean {
  const reportedAdded = new Set(
    changes.filter((change) => change.kind === "added").map((change) => change.ref),
  );
  const reportedDeleted = new Set(
    changes.filter((change) => change.kind === "deleted").map((change) => change.ref),
  );
  for (const ref of current) {
    if (!known.has(ref) && !reportedAdded.has(ref)) {
      return false;
    }
  }
  for (const ref of known) {
    if (!current.has(ref) && !reportedDeleted.has(ref)) {
      return false;
    }
  }
  return true;
}
