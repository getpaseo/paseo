import { describe, expect, test } from "vitest";
import { WorkspaceChangeRequestSchema } from "@getpaseo/protocol/messages";
import type { WorkspaceGitRuntimeSnapshot } from "../workspace-git-service.js";
import { createNoGitWorkspaceRuntimeSnapshot } from "../test-utils/workspace-git-service-stub.js";
import { projectWorkspaceChangeRequest } from "./index.js";

const CHECKED_AT = "2026-06-28T10:00:00.000Z";

type Forge = WorkspaceGitRuntimeSnapshot["forge"];
type PullRequest = NonNullable<Forge["pullRequest"]>;

const PULL_REQUEST: PullRequest = {
  number: 12,
  repoOwner: "acme",
  repoName: "app",
  url: "https://github.com/acme/app/pull/12",
  title: "Add search",
  state: "open",
  baseRefName: "main",
  headRefName: "search",
  headSha: "abc123",
  isMerged: false,
  isDraft: true,
  mergeable: "CONFLICTING",
  checks: [{ name: "test", status: "failure", url: null, traits: ["manual"] }],
  checksStatus: "failure",
  reviewDecision: "changes_requested",
};

function snapshot(
  forge: Partial<Forge> = {},
  options: {
    git?: Partial<WorkspaceGitRuntimeSnapshot["git"]>;
    forgeWeb?: WorkspaceGitRuntimeSnapshot["forgeWeb"];
  } = {},
): WorkspaceGitRuntimeSnapshot {
  const base = createNoGitWorkspaceRuntimeSnapshot("/work/app");
  return {
    ...base,
    git: {
      ...base.git,
      isGit: true,
      currentBranch: "search",
      remoteUrl: "https://github.com/acme/app.git",
      ...options.git,
    },
    forge: {
      featuresEnabled: true,
      authState: "authenticated",
      forge: "github",
      pullRequest: null,
      error: null,
      checkedAt: CHECKED_AT,
      ...forge,
    },
    ...(options.forgeWeb ? { forgeWeb: options.forgeWeb } : {}),
  };
}

function readyValue(pullRequest: PullRequest, remoteUrl?: string) {
  const state = projectWorkspaceChangeRequest(
    "local_checkout",
    snapshot({ pullRequest }, remoteUrl ? { git: { remoteUrl } } : {}),
  );
  expect(WorkspaceChangeRequestSchema.parse(state)).toEqual(state);
  if (state.status !== "ready" || !state.value) {
    throw new Error(`Expected a change request, got ${JSON.stringify(state)}`);
  }
  return state.value;
}

describe("projectWorkspaceChangeRequest", () => {
  test("carries a pull request in the forge-neutral shape", () => {
    expect(
      projectWorkspaceChangeRequest("worktree", snapshot({ pullRequest: PULL_REQUEST })),
    ).toEqual({
      status: "ready",
      forge: "github",
      host: "github.com",
      checkedAt: CHECKED_AT,
      value: {
        number: 12,
        url: "https://github.com/acme/app/pull/12",
        title: "Add search",
        repository: "acme/app",
        state: "open",
        isDraft: true,
        base: { ref: "main" },
        head: { ref: "search", sha: "abc123" },
        mergeable: "conflicting",
        reviewDecision: "changes_requested",
        checks: {
          status: "failure",
          items: [{ name: "test", status: "failure", url: null, traits: ["manual"] }],
        },
      },
    });
  });

  test("is ready with no value when the branch has no change request", () => {
    expect(projectWorkspaceChangeRequest("local_checkout", snapshot())).toEqual({
      status: "ready",
      forge: "github",
      host: "github.com",
      checkedAt: CHECKED_AT,
      value: null,
    });
  });

  test("uses the web host the daemon resolved for an SSH alias", () => {
    expect(
      projectWorkspaceChangeRequest(
        "local_checkout",
        snapshot(
          { forge: "gitlab" },
          {
            git: { remoteUrl: "git@work:acme/app.git" },
            forgeWeb: { host: "gitlab.example.com" },
          },
        ),
      ),
    ).toMatchObject({ status: "ready", forge: "gitlab", host: "gitlab.example.com" });
  });

  test("keeps the full path of a nested GitLab group", () => {
    const { isDraft: _isDraft, ...mergeRequest } = PULL_REQUEST;
    expect(
      readyValue({
        ...mergeRequest,
        number: undefined,
        projectPath: "acme/platform/app",
        url: "https://gitlab.example.com/acme/platform/app/-/merge_requests/7",
        state: "locked",
        mergeable: undefined,
        checks: undefined,
        checksStatus: undefined,
        reviewDecision: undefined,
        headSha: undefined,
      }),
    ).toEqual({
      number: 7,
      url: "https://gitlab.example.com/acme/platform/app/-/merge_requests/7",
      title: "Add search",
      repository: "acme/platform/app",
      state: "open",
      isDraft: false,
      base: { ref: "main" },
      head: { ref: "search" },
      mergeable: "unknown",
      reviewDecision: null,
      checks: { status: "none", items: [] },
    });
  });

  test("falls back to the remote's path when the forge names no repository", () => {
    const { repoOwner: _owner, repoName: _name, ...pullRequest } = PULL_REQUEST;
    expect(readyValue(pullRequest, "https://gitea.example.com/acme/app.git").repository).toBe(
      "acme/app",
    );
  });

  test.each([
    { state: "OPEN", isMerged: false, expected: "open" },
    { state: "CLOSED", isMerged: false, expected: "closed" },
    { state: "closed", isMerged: true, expected: "merged" },
    { state: "MERGED", isMerged: false, expected: "merged" },
  ])("reads $state (merged: $isMerged) as $expected", ({ state, isMerged, expected }) => {
    expect(readyValue({ ...PULL_REQUEST, state, isMerged }).state).toBe(expected);
  });

  test("is loading until the forge answers for the branch", () => {
    expect(projectWorkspaceChangeRequest("local_checkout", null)).toEqual({ status: "loading" });
    expect(
      projectWorkspaceChangeRequest(
        "local_checkout",
        snapshot({ authState: "no_remote", checkedAt: undefined }),
      ),
    ).toEqual({ status: "loading" });
  });

  test("has nothing to look up without a branch on a hosted remote", () => {
    const noRemote = { status: "unavailable", reason: "no_remote" };
    const cases = [
      projectWorkspaceChangeRequest("directory", null),
      projectWorkspaceChangeRequest("directory", snapshot()),
      projectWorkspaceChangeRequest("local_checkout", snapshot({}, { git: { isGit: false } })),
      projectWorkspaceChangeRequest("local_checkout", snapshot({}, { git: { remoteUrl: null } })),
      projectWorkspaceChangeRequest(
        "local_checkout",
        snapshot({}, { git: { remoteUrl: "/srv/git/app.git" } }),
      ),
      projectWorkspaceChangeRequest("worktree", snapshot({}, { git: { currentBranch: null } })),
    ];
    expect(cases).toEqual(cases.map(() => noRemote));
  });

  test.each(["cli_missing", "unauthenticated"] as const)("is unavailable when %s", (authState) => {
    expect(
      projectWorkspaceChangeRequest(
        "local_checkout",
        snapshot({ authState, checkedAt: undefined }),
      ),
    ).toEqual({ status: "unavailable", reason: authState });
  });

  test("keeps the last change request when a lookup or a background poll fails", () => {
    const failed = [
      snapshot({ pullRequest: PULL_REQUEST, error: { message: "HTTP 502" } }),
      snapshot({ pullRequest: PULL_REQUEST, pollError: { message: "HTTP 502" } }),
    ];
    for (const state of failed) {
      expect(projectWorkspaceChangeRequest("local_checkout", state)).toMatchObject({
        status: "error",
        message: "HTTP 502",
        last: { number: 12, title: "Add search" },
      });
    }
    expect(
      projectWorkspaceChangeRequest(
        "local_checkout",
        snapshot({
          authState: "no_remote",
          checkedAt: undefined,
          pollError: { message: "HTTP 502" },
        }),
      ),
    ).toEqual({ status: "error", message: "HTTP 502", last: null });
  });

  test("is an error when the forge names no number for the change request", () => {
    expect(
      projectWorkspaceChangeRequest(
        "local_checkout",
        snapshot({
          pullRequest: { ...PULL_REQUEST, number: undefined, url: "https://github.com/acme/app" },
        }),
      ),
    ).toEqual({
      status: "error",
      message: "The forge returned a change request without a number.",
      last: null,
    });
  });
});
