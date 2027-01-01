import type {
  CheckoutPrStatusResponse,
  CheckoutStatusResponse,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import { isGitHubPullRequestStatusFacts } from "../../services/github-facts.js";
import type {
  WorkspaceGitLocalSnapshot,
  WorkspaceGitRuntimeSnapshot,
} from "../workspace-git-service.js";

type CheckoutPrStatusPayload = Extract<
  SessionOutboundMessage,
  { type: "checkout_pr_status_response" }
>["payload"];
type CheckoutPrStatusPayloadStatus = NonNullable<CheckoutPrStatusPayload["status"]>;
type CheckoutPrStatusWireStatus = Omit<CheckoutPrStatusPayloadStatus, "forge"> & {
  forge?: string;
};

const SHORT_SHA_LENGTH = 7;

function projectHeadConflictsAndFetch({ git, fetchState }: WorkspaceGitLocalSnapshot) {
  const { headSha, conflictedCount } = git;
  return {
    headShortSha: headSha?.slice(0, SHORT_SHA_LENGTH) ?? null,
    hasConfiguredRemote: git.hasConfiguredRemote,
    ...(conflictedCount === undefined
      ? {}
      : { hasConflicts: conflictedCount > 0, conflictedCount }),
    ...(fetchState ? { fetchState } : {}),
  };
}

export function buildCheckoutStatusPayloadFromSnapshot({
  cwd,
  requestId,
  snapshot,
}: {
  cwd: string;
  requestId: string;
  snapshot: WorkspaceGitLocalSnapshot;
}): CheckoutStatusResponse["payload"] {
  if (!snapshot.git.isGit) {
    return {
      cwd,
      isGit: false,
      repoRoot: null,
      worktreeRelativeCwd: null,
      currentBranch: null,
      isDirty: null,
      baseRef: null,
      aheadBehind: null,
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      hasRemote: false,
      remoteUrl: null,
      isPaseoOwnedWorktree: false,
      error: null,
      requestId,
    };
  }

  if (snapshot.git.repoRoot === null || snapshot.git.isDirty === null) {
    throw new Error("Workspace git snapshot is missing required checkout status fields");
  }

  if (snapshot.git.isPaseoOwnedWorktree) {
    if (snapshot.git.mainRepoRoot === null || snapshot.git.baseRef === null) {
      throw new Error("Workspace git snapshot is missing required worktree status fields");
    }

    return {
      cwd,
      isGit: true,
      repoRoot: snapshot.git.repoRoot,
      mainRepoRoot: snapshot.git.mainRepoRoot,
      worktreeRelativeCwd: snapshot.git.worktreeRelativeCwd,
      currentBranch: snapshot.git.currentBranch ?? null,
      isDirty: snapshot.git.isDirty,
      ...projectHeadConflictsAndFetch(snapshot),
      baseRef: snapshot.git.baseRef,
      baseRefExact: snapshot.git.baseRefExact,
      comparisonBaseRef: snapshot.git.comparisonBaseRef,
      defaultBaseRef: snapshot.git.defaultBaseRef,
      baseRefBranch: snapshot.git.baseRefBranch,
      aheadBehind: snapshot.git.aheadBehind ?? null,
      upstreamRef: snapshot.git.upstreamRef ?? null,
      aheadOfOrigin: snapshot.git.aheadOfOrigin ?? null,
      behindOfOrigin: snapshot.git.behindOfOrigin ?? null,
      upstreamState: snapshot.git.upstreamState,
      hasRemote: snapshot.git.hasRemote,
      pullRemote: snapshot.git.pullRemote,
      pushRemote: snapshot.git.pushRemote,
      firstPushRemote: snapshot.git.firstPushRemote,
      remoteUrl: snapshot.git.remoteUrl,
      ...(snapshot.forgeWeb ? { forgeWeb: snapshot.forgeWeb } : {}),
      isPaseoOwnedWorktree: true,
      error: null,
      requestId,
    };
  }

  return {
    cwd,
    isGit: true,
    repoRoot: snapshot.git.repoRoot,
    mainRepoRoot: snapshot.git.mainRepoRoot,
    worktreeRelativeCwd: snapshot.git.worktreeRelativeCwd,
    currentBranch: snapshot.git.currentBranch ?? null,
    isDirty: snapshot.git.isDirty,
    ...projectHeadConflictsAndFetch(snapshot),
    baseRef: snapshot.git.baseRef ?? null,
    baseRefExact: snapshot.git.baseRefExact,
    comparisonBaseRef: snapshot.git.comparisonBaseRef,
    defaultBaseRef: snapshot.git.defaultBaseRef,
    baseRefBranch: snapshot.git.baseRefBranch,
    aheadBehind: snapshot.git.aheadBehind ?? null,
    upstreamRef: snapshot.git.upstreamRef ?? null,
    aheadOfOrigin: snapshot.git.aheadOfOrigin ?? null,
    behindOfOrigin: snapshot.git.behindOfOrigin ?? null,
    upstreamState: snapshot.git.upstreamState,
    hasRemote: snapshot.git.hasRemote,
    pullRemote: snapshot.git.pullRemote,
    pushRemote: snapshot.git.pushRemote,
    firstPushRemote: snapshot.git.firstPushRemote,
    remoteUrl: snapshot.git.remoteUrl,
    ...(snapshot.forgeWeb ? { forgeWeb: snapshot.forgeWeb } : {}),
    isPaseoOwnedWorktree: false,
    error: null,
    requestId,
  };
}

export function buildCheckoutPrStatusPayloadFromSnapshot({
  cwd,
  requestId,
  snapshot,
}: {
  cwd: string;
  requestId: string;
  snapshot: WorkspaceGitRuntimeSnapshot;
}): CheckoutPrStatusResponse["payload"] {
  // Prefer the forge resolved during snapshot refresh (probe-aware, so
  // self-managed GitLab hosts are correct). forgeSpecific.forge is only a facts
  // family tag, not a brand id, so unresolved snapshots stay unlabeled.
  const forge = snapshot.forge.forge;
  return {
    cwd,
    status: normalizeCheckoutPrStatusPayload(snapshot.forge.pullRequest, forge),
    githubFeaturesEnabled: snapshot.forge.featuresEnabled,
    authState: snapshot.forge.authState,
    ...(forge ? { forge } : {}),
    error: snapshot.forge.error
      ? {
          code: "UNKNOWN",
          message: snapshot.forge.error.message,
        }
      : null,
    requestId,
  } as CheckoutPrStatusResponse["payload"];
}

export function normalizeCheckoutPrStatusPayload(
  status: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"],
  forge?: string,
): CheckoutPrStatusPayloadStatus | null {
  if (!status) {
    return null;
  }
  const payload: CheckoutPrStatusWireStatus = {
    ...(forge ? { forge } : {}),
    number: status.number,
    url: status.url,
    title: status.title,
    state: status.state,
    repoOwner: status.repoOwner,
    repoName: status.repoName,
    baseRefName: status.baseRefName,
    headRefName: status.headRefName,
    isMerged: status.isMerged,
    isDraft: status.isDraft ?? false,
    mergeable: status.mergeable ?? "UNKNOWN",
    checks: status.checks ?? [],
    checksStatus: status.checksStatus,
    reviewDecision: status.reviewDecision,
  };
  if (status.projectPath) {
    payload.projectPath = status.projectPath;
  } else if (status.repoOwner && status.repoName) {
    payload.projectPath = `${status.repoOwner}/${status.repoName}`;
  }
  if (status.forgeSpecific) {
    payload.forgeSpecific = status.forgeSpecific;
    // COMPAT(forgeSpecific): forgeSpecific shipped in v0.2.0-beta.1. Keep
    // mirroring GitHub facts onto `github` for clients that predate it. Stop
    // emitting the mirror after 2027-01-17 once the supported client floor
    // is >= v0.2.0.
    if (isGitHubPullRequestStatusFacts(status.forgeSpecific)) {
      const { forge: _forge, ...githubFacts } = status.forgeSpecific;
      payload.github = githubFacts;
    }
  }
  return payload as CheckoutPrStatusPayloadStatus;
}
