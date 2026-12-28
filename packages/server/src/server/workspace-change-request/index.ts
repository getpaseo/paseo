import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import type { ChangeRequest, WorkspaceChangeRequest } from "@getpaseo/protocol/messages";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import { snapshotHasForgeLookup } from "../workspace-forge-lookup.js";
import type { WorkspaceGitRuntimeSnapshot } from "../workspace-git-service.js";

type ForgePullRequest = NonNullable<WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]>;

/** What a client sees of the forge state the workspace Git service holds for a checkout. */
export function projectWorkspaceChangeRequest(
  workspaceKind: PersistedWorkspaceRecord["kind"],
  snapshot: WorkspaceGitRuntimeSnapshot | null | undefined,
): WorkspaceChangeRequest {
  if (workspaceKind === "directory") {
    return { status: "unavailable", reason: "no_remote" };
  }
  if (!snapshot) {
    return { status: "loading" };
  }
  const { forge, git } = snapshot;
  const remote = git.remoteUrl ? parseGitRemoteLocation(git.remoteUrl) : null;
  if (!remote || !snapshotHasForgeLookup(snapshot)) {
    return { status: "unavailable", reason: "no_remote" };
  }
  if (forge.unrecognizedHost) {
    return {
      status: "error",
      message: `Paseo does not recognize the Git forge at ${forge.unrecognizedHost}. If it is self-hosted, sign in to its CLI on the host.`,
      last: null,
    };
  }
  if (forge.authState === "cli_missing" || forge.authState === "unauthenticated") {
    return { status: "unavailable", reason: forge.authState };
  }

  const value = forge.pullRequest ? toChangeRequest(forge.pullRequest, remote.path) : null;
  const failure = forge.error ?? forge.pollError;
  if (failure) {
    return { status: "error", message: failure.message, last: value };
  }
  if (!forge.checkedAt || !forge.forge) {
    return { status: "loading" };
  }
  if (forge.pullRequest && !value) {
    return {
      status: "error",
      message: "The forge returned a change request without a number.",
      last: null,
    };
  }
  return {
    status: "ready",
    forge: forge.forge,
    host: snapshot.forgeWeb?.host ?? remote.host,
    checkedAt: forge.checkedAt,
    value,
  };
}

function toChangeRequest(pullRequest: ForgePullRequest, remotePath: string): ChangeRequest | null {
  const number = pullRequest.number ?? numberFromUrl(pullRequest.url);
  if (number === null) {
    return null;
  }
  return {
    number,
    url: pullRequest.url,
    title: pullRequest.title,
    repository: repositoryPath(pullRequest) ?? remotePath,
    state: changeRequestState(pullRequest),
    isDraft: pullRequest.isDraft ?? false,
    base: { ref: pullRequest.baseRefName },
    head: {
      ref: pullRequest.headRefName,
      ...(pullRequest.headSha ? { sha: pullRequest.headSha } : {}),
    },
    mergeable: MERGEABLE[pullRequest.mergeable ?? "UNKNOWN"],
    reviewDecision: pullRequest.reviewDecision ?? null,
    checks: {
      status: pullRequest.checksStatus ?? "none",
      items: (pullRequest.checks ?? []).map((check) => ({
        name: check.name,
        status: check.status,
        url: check.url,
        workflow: check.workflow,
        duration: check.duration,
        traits: check.traits,
      })),
    },
  };
}

const MERGEABLE = {
  MERGEABLE: "mergeable",
  CONFLICTING: "conflicting",
  UNKNOWN: "unknown",
} as const;

/** GitLab's `locked` is an open merge request whose merge is in progress. */
function changeRequestState(pullRequest: ForgePullRequest): ChangeRequest["state"] {
  const state = pullRequest.state.toLowerCase();
  if (pullRequest.isMerged || state === "merged") {
    return "merged";
  }
  return state === "closed" ? "closed" : "open";
}

function repositoryPath(pullRequest: ForgePullRequest): string | null {
  if (pullRequest.projectPath) {
    return pullRequest.projectPath;
  }
  if (pullRequest.repoOwner && pullRequest.repoName) {
    return `${pullRequest.repoOwner}/${pullRequest.repoName}`;
  }
  return null;
}

function numberFromUrl(url: string): number | null {
  const match = /\/(\d+)\/?$/u.exec(url);
  return match ? Number(match[1]) : null;
}
