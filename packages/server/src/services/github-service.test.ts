import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GitHubAuthenticationError,
  GitHubCliMissingError,
  GitHubCommandError,
  GITHUB_POLL_ALIGNMENT_MS,
  computeGithubNextInterval,
  createGitHubService,
  listGitHubRemoteOwners,
  parseStatusCheckRollup,
  probeGitHubHost,
  type GitHubCommandRunner,
  type GitHubCommandRunnerOptions,
  type CurrentPullRequestStatus,
  type GitHubPullRequestStatusFacts,
} from "./github-service.js";
import { isPlatform } from "../test-utils/platform.js";
import { CheckoutPrStatusResponseSchema } from "@getpaseo/protocol/messages";
import type { ChangeRequestSnapshot } from "./change-request-source.js";

const EXPECTED_GITHUB_FAST_POLL_MS = 20_000;
const EXPECTED_GITHUB_SLOW_POLL_MS = 120_000;
const EXPECTED_GITHUB_ERROR_BACKOFF_CAP_MS = 300_000;
const CURRENT_PR_STATUS_BASE_FIELDS =
  "number,url,title,state,isDraft,baseRefName,headRefName,headRefOid,updatedAt,mergedAt,reviewDecision,mergeable,headRepositoryOwner";
const CURRENT_PR_STATUS_FIELDS = `${CURRENT_PR_STATUS_BASE_FIELDS},statusCheckRollup`;
const FORK_PR_QUERY = "state=all&per_page=100&head=forkOwner%3Afeature%2Ffork";

interface RunnerCall {
  args: string[];
  cwd: string;
  envOverlay?: Record<string, string>;
}

interface TestRunner {
  calls: RunnerCall[];
  runner: GitHubCommandRunner;
  resolveNext: (stdout: string) => void;
}

type RunnerStep =
  | string
  | {
      stdout?: string;
      stderr?: string;
      error?: Error;
    };

function createRunner(stdoutByCall: string[]): TestRunner {
  const calls: RunnerCall[] = [];

  return {
    calls,
    runner: async (args: string[], options: GitHubCommandRunnerOptions) => {
      calls.push({ args, cwd: options.cwd, envOverlay: options.envOverlay });
      const stdout = stdoutByCall.shift() ?? "[]";
      return { stdout, stderr: "" };
    },
    resolveNext: () => {},
  };
}

function createScriptedRunner(steps: RunnerStep[]): TestRunner {
  const calls: RunnerCall[] = [];

  return {
    calls,
    runner: async (args: string[], options: GitHubCommandRunnerOptions) => {
      calls.push({ args, cwd: options.cwd, envOverlay: options.envOverlay });
      const step = steps.shift() ?? "";
      if (typeof step === "string") {
        return { stdout: step, stderr: "" };
      }
      if (step.error) {
        throw step.error;
      }
      return { stdout: step.stdout ?? "", stderr: step.stderr ?? "" };
    },
    resolveNext: () => {},
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

function createDeferredRunner(): TestRunner {
  const calls: RunnerCall[] = [];
  let resolveNext: ((stdout: string) => void) | null = null;

  return {
    calls,
    runner: (args: string[], options: GitHubCommandRunnerOptions) => {
      calls.push({ args, cwd: options.cwd, envOverlay: options.envOverlay });
      return new Promise((resolve) => {
        resolveNext = (stdout: string) => resolve({ stdout, stderr: "" });
      });
    },
    resolveNext: (stdout: string) => {
      if (!resolveNext) {
        throw new Error("No runner call is waiting for resolution.");
      }
      resolveNext(stdout);
    },
  };
}

interface FakeGitHubCliFixture {
  cwd: string;
  logPath: string;
  createRepository: (remoteUrl: string) => string;
  dispose: () => void;
}

function createFakeGitHubCliFixture(input: {
  remoteUrl: string;
  authStatusSucceeds?: boolean;
  authStatusMode?: "success" | "unauthenticated" | "transient-once";
  hostLogin?: "yes" | "no" | "unsupported";
  sshHostname?: string;
}): FakeGitHubCliFixture {
  const previousPath = process.env.PATH;
  const previousLog = process.env.GH_TEST_LOG;
  const tempDir = mkdtempSync(join(tmpdir(), "github-service-gh-host-"));
  const repoDir = join(tempDir, "repo");
  const binDir = join(tempDir, "bin");
  const logPath = join(tempDir, "gh.log");
  const authStatusMode =
    input.authStatusMode ?? (input.authStatusSucceeds === true ? "success" : "unauthenticated");
  const authStatusStatePath = join(tempDir, "auth-status-state");
  execFileSync("git", ["init", repoDir], { stdio: "pipe" });
  execFileSync("git", ["-C", repoDir, "remote", "add", "origin", input.remoteUrl], {
    stdio: "pipe",
  });
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, "gh");
  writeFileSync(
    ghPath,
    `#!/bin/sh
AUTH_STATUS_MODE=${JSON.stringify(authStatusMode)}
AUTH_STATUS_STATE=${JSON.stringify(authStatusStatePath)}
HOST_LOGIN=${JSON.stringify(input.hostLogin ?? "yes")}
printf '%s|%s\\n' "$*" "\${GH_HOST:-}" >> "$GH_TEST_LOG"
if [ "$1" = "--version" ]; then
  echo "gh version test"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "token" ]; then
  case "$HOST_LOGIN" in
    yes)
      echo "gho_test"
      exit 0
      ;;
    unsupported)
      echo "unknown flag: --hostname" >&2
      exit 1
      ;;
  esac
  echo "no oauth token found for $4" >&2
  exit 1
fi
if [ "$1" = "api" ] && [ "$2" = "--hostname" ] && [ "$5" = "user" ]; then
  case "$AUTH_STATUS_MODE" in
    success)
      exit 0
      ;;
    transient-once)
      if [ ! -f "$AUTH_STATUS_STATE" ]; then
        touch "$AUTH_STATUS_STATE"
        echo "request timed out" >&2
        exit 2
      fi
      exit 0
      ;;
    *)
      echo "gh auth login required" >&2
      exit 1
      ;;
  esac
fi
if [ "$1" = "repo" ] && [ "$2" = "set-default" ]; then
  exit 0
fi
if [ "$1" = "repo" ] && [ "$2" = "view" ]; then
  echo '{"owner":{"login":"acme"},"name":"repo"}'
  exit 0
fi
if [ "$1" = "api" ]; then
  echo '{"url":"https://github.acme.internal/api/v3/repos/acme/repo/pulls/7","html_url":"https://github.acme.internal/acme/repo/pull/7","number":7}'
  exit 0
fi
echo "unexpected gh args: $*" >&2
exit 1
`,
  );
  chmodSync(ghPath, 0o755);
  if (input.sshHostname) {
    const sshPath = join(binDir, "ssh");
    writeFileSync(
      sshPath,
      `#!/bin/sh\nprintf 'hostname %s\\n' ${JSON.stringify(input.sshHostname)}\n`,
    );
    chmodSync(sshPath, 0o755);
  }
  process.env.PATH = [binDir, previousPath].filter(Boolean).join(delimiter);
  process.env.GH_TEST_LOG = logPath;
  return {
    cwd: repoDir,
    logPath,
    createRepository: (remoteUrl) => {
      const cwd = mkdtempSync(join(tempDir, "repo-"));
      execFileSync("git", ["init", cwd], { stdio: "pipe" });
      execFileSync("git", ["-C", cwd, "remote", "add", "origin", remoteUrl], {
        stdio: "pipe",
      });
      return cwd;
    },
    dispose: () => {
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
      if (previousLog === undefined) {
        delete process.env.GH_TEST_LOG;
      } else {
        process.env.GH_TEST_LOG = previousLog;
      }
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function readFakeGitHubCliLog(logPath: string): string[] {
  return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
}

function currentPullRequestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 42,
    url: "https://github.com/parentOwner/parentRepo/pull/42",
    title: "Fork PR",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feature/fork",
    headRefOid: "1111111111111111111111111111111111111111",
    mergedAt: null,
    statusCheckRollup: [],
    reviewDecision: "REVIEW_REQUIRED",
    ...overrides,
  });
}

function currentPullRequestGithubFactsJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      repository: {
        autoMergeAllowed: true,
        mergeCommitAllowed: false,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        viewerDefaultMergeMethod: "SQUASH",
        pullRequest: {
          mergeStateStatus: "BLOCKED",
          autoMergeRequest: null,
          viewerCanEnableAutoMerge: true,
          viewerCanDisableAutoMerge: false,
          viewerCanMergeAsAdmin: false,
          viewerCanUpdateBranch: true,
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
        },
        ...overrides,
      },
    },
  });
}

function batchPollPrNodeJson(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    number: 42,
    url: "https://github.com/acme/widgets/pull/42",
    title: "Widget PR",
    state: "MERGED",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feat-a",
    headRefOid: "oid-42",
    mergedAt: "2026-08-01T00:00:00Z",
    mergeable: "UNKNOWN",
    reviewDecision: null,
    headRepositoryOwner: { login: "acme" },
    mergeStateStatus: "CLEAN",
    autoMergeRequest: null,
    viewerCanEnableAutoMerge: false,
    viewerCanDisableAutoMerge: false,
    viewerCanMergeAsAdmin: false,
    viewerCanUpdateBranch: false,
    isMergeQueueEnabled: false,
    isInMergeQueue: false,
    ...overrides,
  };
}

function batchPollRepositoryJson(
  nodes: Array<Record<string, unknown>>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    isFork: false,
    autoMergeAllowed: true,
    mergeCommitAllowed: true,
    squashMergeAllowed: true,
    rebaseMergeAllowed: true,
    viewerDefaultMergeMethod: "SQUASH",
    pullRequests: { nodes },
    ...overrides,
  };
}

function batchPollChecksAliasJson(
  contexts: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    pullRequest: {
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: contexts } } } }] },
    },
  };
}

function batchPollStatusJson(aliases: Record<string, unknown>): string {
  return JSON.stringify({ data: aliases });
}

function batchPollStatusWithRateLimitJson(input: {
  aliases: Record<string, unknown>;
  limit: number;
  remaining: number;
  resetAt: string;
}): string {
  return JSON.stringify({
    data: {
      ...input.aliases,
      rateLimit: { limit: input.limit, remaining: input.remaining, resetAt: input.resetAt },
    },
  });
}

function createCurrentPullRequestStatus(
  overrides: Partial<CurrentPullRequestStatus> = {},
): CurrentPullRequestStatus {
  return {
    number: 42,
    repoOwner: "acme",
    repoName: "repo",
    url: "https://github.com/acme/repo/pull/42",
    title: "Update feature",
    state: "open",
    baseRefName: "main",
    headRefName: "feature",
    isMerged: false,
    isDraft: false,
    mergeable: "MERGEABLE",
    checks: [],
    checksStatus: "none",
    reviewDecision: null,
    ...overrides,
  };
}

function githubStatusFacts(
  overrides: Partial<GitHubPullRequestStatusFacts> = {},
): GitHubPullRequestStatusFacts & { forge: "github" } {
  return {
    forge: "github",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: null,
    viewerCanEnableAutoMerge: false,
    viewerCanDisableAutoMerge: false,
    viewerCanMergeAsAdmin: false,
    viewerCanUpdateBranch: false,
    repository: {
      autoMergeAllowed: true,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      viewerDefaultMergeMethod: "SQUASH",
    },
    isMergeQueueEnabled: false,
    isInMergeQueue: false,
    ...overrides,
  };
}

function recordCurrentPullRequestStatusReads(service: ReturnType<typeof createGitHubService>) {
  const reads: Parameters<typeof service.getCurrentPullRequestStatus>[0][] = [];
  const getCurrentPullRequestStatus = service.getCurrentPullRequestStatus.bind(service);
  service.getCurrentPullRequestStatus = vi.fn(async (options) => {
    reads.push(options);
    return getCurrentPullRequestStatus(options);
  });
  return reads;
}

function currentPullRequestStatusCalls(calls: RunnerCall[]): RunnerCall[] {
  return calls.filter(
    (call) => call.args[0] === "pr" && (call.args[1] === "view" || call.args[1] === "list"),
  );
}

function noPullRequestError(args: string[] = ["pr", "view"]): GitHubCommandError {
  return new GitHubCommandError({
    args,
    cwd: "/repo",
    exitCode: 1,
    stderr: "no pull requests found for branch",
  });
}

function statusCheckRollupPermissionError(args: string[]): GitHubCommandError {
  return new GitHubCommandError({
    args,
    cwd: "/repo",
    exitCode: 1,
    stderr:
      "GraphQL: Resource not accessible by personal access token (repository.pullRequest.statusCheckRollup)",
  });
}

function pullRequestJson(title: string): string {
  return JSON.stringify([
    {
      number: 123,
      title,
      url: "https://github.com/acme/repo/pull/123",
      state: "OPEN",
      baseRefName: "main",
      headRefName: "feature",
      labels: [{ name: "bug" }],
    },
  ]);
}

function pullRequestCheckoutTargetJson(): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 526,
          baseRefName: "main",
          headRefName: "main",
          isCrossRepository: true,
          headRepositoryOwner: { login: "therainisme" },
          headRepository: {
            sshUrl: "git@github.com:therainisme/paseo.git",
            url: "https://github.com/therainisme/paseo",
          },
        },
      },
    },
  });
}

function repoViewJson(): string {
  return JSON.stringify({
    owner: { login: "getpaseo" },
    name: "paseo",
    parent: null,
  });
}

function issueJson(title: string): string {
  return JSON.stringify([
    {
      number: 55,
      title,
      url: "https://github.com/acme/repo/issues/55",
      state: "OPEN",
      body: "issue body",
      labels: [{ name: "bug" }],
      updatedAt: "2026-04-18T12:00:00Z",
    },
  ]);
}

function searchPullRequestJson(title: string): string {
  return JSON.stringify([
    {
      number: 123,
      title,
      url: "https://github.com/acme/repo/pull/123",
      state: "OPEN",
      body: "pr body",
      baseRefName: "main",
      headRefName: "feature",
      labels: [{ name: "enhancement" }],
      updatedAt: "2026-04-18T13:00:00Z",
    },
  ]);
}

function pullRequestTimelineJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          number: 42,
          reviews: {
            nodes: [
              {
                id: "PRR_approved",
                state: "APPROVED",
                body: "Looks good to me.",
                bodyHTML: "<p>Looks good to me.</p>",
                url: "https://github.com/parentOwner/parentRepo/pull/42#pullrequestreview-1",
                submittedAt: "2026-04-02T13:52:14Z",
                author: {
                  login: "reviewer",
                  url: "https://github.com/reviewer",
                  avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
                },
              },
              {
                id: "PRR_empty_commented",
                state: "COMMENTED",
                body: "",
                bodyHTML: "",
                url: "https://github.com/parentOwner/parentRepo/pull/42#pullrequestreview-2",
                submittedAt: "2026-04-02T13:50:00Z",
                author: null,
              },
            ],
            pageInfo: { hasNextPage: false },
          },
          comments: {
            nodes: [
              {
                id: "IC_later",
                body: "Can we add a regression test?",
                bodyHTML: "<p>Can we add a regression test?</p>",
                url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-3",
                createdAt: "2026-04-02T13:55:00Z",
                author: {
                  login: "commenter",
                  url: "https://github.com/commenter",
                  avatarUrl: "https://avatars.githubusercontent.com/u/2?v=4",
                },
              },
            ],
            pageInfo: { hasNextPage: false },
          },
          ...overrides,
        },
      },
    },
  });
}

describe("ForgeService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  describe("getReferenceRepository", () => {
    const forkView = JSON.stringify({
      owner: { login: "fork-owner" },
      name: "repo",
      parent: { owner: { login: "main-owner" }, name: "repo" },
    });

    it("names the parent of a fork checkout, asking about the origin repository explicitly", async () => {
      const runner = createRunner([forkView]);
      const service = createGitHubService({
        runner: runner.runner,
        resolveRepoHost: async () => null,
        resolveOriginRepository: async () => "fork-owner/repo",
      });

      await expect(service.getReferenceRepository?.({ cwd: "/tmp/repo" })).resolves.toBe(
        "main-owner/repo",
      );
      expect(runner.calls).toHaveLength(1);
      expect(runner.calls[0].args).toEqual([
        "repo",
        "view",
        "fork-owner/repo",
        "--json",
        "owner,name,parent,defaultBranchRef",
      ]);
    });

    it("rejects when gh cannot answer, so a failed lookup is not mistaken for a repository without a parent", async () => {
      const service = createGitHubService({
        runner: async () => {
          throw new GitHubCommandError({
            args: ["repo", "view"],
            cwd: "/tmp/repo",
            exitCode: 1,
            stderr: "error connecting to api.github.com",
          });
        },
        resolveRepoHost: async () => null,
        resolveOriginRepository: async () => "fork-owner/repo",
      });

      await expect(service.getReferenceRepository?.({ cwd: "/tmp/repo" })).rejects.toBeInstanceOf(
        GitHubCommandError,
      );
    });

    it("is null for a repository that is not a fork", async () => {
      const runner = createRunner([JSON.stringify({ owner: { login: "acme" }, name: "repo" })]);
      const service = createGitHubService({
        runner: runner.runner,
        resolveRepoHost: async () => null,
        resolveOriginRepository: async () => "acme/repo",
      });

      await expect(service.getReferenceRepository?.({ cwd: "/tmp/repo" })).resolves.toBeNull();
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ["merge", ["pr", "merge", "42", "--merge"]],
    ["squash", ["pr", "merge", "42", "--squash"]],
    ["rebase", ["pr", "merge", "42", "--rebase"]],
  ] as const)("merges pull requests with gh using %s", async (mergeMethod, expectedArgs) => {
    const runner = createRunner([""]);
    const service = createGitHubService({
      runner: runner.runner,
    });

    await expect(
      service.mergePullRequest({
        cwd: "/tmp/repo",
        prNumber: 42,
        mergeMethod,
        status: createCurrentPullRequestStatus({
          forgeSpecific: githubStatusFacts(),
        }),
      }),
    ).resolves.toEqual({ success: true });

    expect(runner.calls).toEqual([
      {
        args: expectedArgs,
        cwd: "/tmp/repo",
        envOverlay: { GH_PROMPT_DISABLED: "1" },
      },
    ]);
  });

  it("rejects direct merge when GitHub facts are unavailable", async () => {
    const runner = createRunner([""]);
    const service = createGitHubService({
      runner: runner.runner,
    });

    await expect(
      service.mergePullRequest({
        cwd: "/tmp/repo",
        prNumber: 42,
        mergeMethod: "squash",
        status: createCurrentPullRequestStatus(),
      }),
    ).rejects.toThrow("GitHub merge facts are unavailable");

    expect(runner.calls).toEqual([]);
  });

  it.each(["BLOCKED", "DIRTY", null] as const)(
    "rejects direct merge when GitHub mergeStateStatus is %s",
    async (mergeStateStatus) => {
      const runner = createRunner([""]);
      const service = createGitHubService({
        runner: runner.runner,
      });

      await expect(
        service.mergePullRequest({
          cwd: "/tmp/repo",
          prNumber: 42,
          mergeMethod: "squash",
          status: createCurrentPullRequestStatus({
            forgeSpecific: githubStatusFacts({ mergeStateStatus }),
          }),
        }),
      ).rejects.toThrow("ready for direct merge");

      expect(runner.calls).toEqual([]);
    },
  );

  it.each([
    ["merge queue enabled", { isMergeQueueEnabled: true }],
    ["PR already in merge queue", { isInMergeQueue: true }],
  ] as const)("rejects direct merge when %s", async (_name, overrides) => {
    const runner = createRunner([""]);
    const service = createGitHubService({
      runner: runner.runner,
    });

    await expect(
      service.mergePullRequest({
        cwd: "/tmp/repo",
        prNumber: 42,
        mergeMethod: "squash",
        status: createCurrentPullRequestStatus({
          forgeSpecific: githubStatusFacts(overrides),
        }),
      }),
    ).rejects.toThrow("merge queue");

    expect(runner.calls).toEqual([]);
  });

  it("rejects direct merge when auto-merge is already enabled", async () => {
    const runner = createRunner([""]);
    const service = createGitHubService({
      runner: runner.runner,
    });

    await expect(
      service.mergePullRequest({
        cwd: "/tmp/repo",
        prNumber: 42,
        mergeMethod: "squash",
        status: createCurrentPullRequestStatus({
          forgeSpecific: githubStatusFacts({
            autoMergeRequest: {
              enabledAt: "2026-05-13T12:00:00Z",
              mergeMethod: "SQUASH",
              enabledBy: "octocat",
            },
          }),
        }),
      }),
    ).rejects.toThrow("auto-merge is already enabled");

    expect(runner.calls).toEqual([]);
  });

  it("rejects direct merge when the requested method is disabled by repository policy", async () => {
    const runner = createRunner([""]);
    const service = createGitHubService({
      runner: runner.runner,
    });

    await expect(
      service.mergePullRequest({
        cwd: "/tmp/repo",
        prNumber: 42,
        mergeMethod: "squash",
        status: createCurrentPullRequestStatus({
          forgeSpecific: githubStatusFacts({
            repository: {
              autoMergeAllowed: true,
              mergeCommitAllowed: true,
              squashMergeAllowed: false,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: "MERGE",
            },
          }),
        }),
      }),
    ).rejects.toThrow("squash is disabled");

    expect(runner.calls).toEqual([]);
  });

  it.each([
    ["merge", ["pr", "merge", "42", "--auto", "--merge"]],
    ["squash", ["pr", "merge", "42", "--auto", "--squash"]],
    ["rebase", ["pr", "merge", "42", "--auto", "--rebase"]],
  ] as const)("enables auto-merge with gh using %s", async (mergeMethod, expectedArgs) => {
    const runner = createRunner([""]);
    const service = createGitHubService({
      runner: runner.runner,
    });

    await expect(
      service.enablePullRequestAutoMerge({
        cwd: "/tmp/repo",
        prNumber: 42,
        mergeMethod,
        status: createCurrentPullRequestStatus({
          forgeSpecific: githubStatusFacts({
            mergeStateStatus: "BLOCKED",
            viewerCanEnableAutoMerge: true,
            repository: {
              autoMergeAllowed: true,
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: "SQUASH",
            },
          }),
        }),
      }),
    ).resolves.toEqual({ success: true });

    expect(runner.calls).toEqual([
      {
        args: expectedArgs,
        cwd: "/tmp/repo",
        envOverlay: { GH_PROMPT_DISABLED: "1" },
      },
    ]);
  });

  it("disables auto-merge with gh", async () => {
    const runner = createRunner([""]);
    const service = createGitHubService({
      runner: runner.runner,
    });

    await expect(
      service.disablePullRequestAutoMerge({
        cwd: "/tmp/repo",
        prNumber: 42,
        status: createCurrentPullRequestStatus({
          forgeSpecific: githubStatusFacts({
            autoMergeRequest: {
              enabledAt: "2026-05-13T12:00:00Z",
              mergeMethod: "SQUASH",
              enabledBy: "octocat",
            },
            viewerCanDisableAutoMerge: true,
          }),
        }),
      }),
    ).resolves.toEqual({ success: true });

    expect(runner.calls).toEqual([
      {
        args: ["pr", "merge", "42", "--disable-auto"],
        cwd: "/tmp/repo",
        envOverlay: { GH_PROMPT_DISABLED: "1" },
      },
    ]);
  });

  it("computes fast cadence for pending and slow cadence for stable PR states", () => {
    const pendingStatus = createCurrentPullRequestStatus({ checksStatus: "pending" });
    const runningCheckStatus = createCurrentPullRequestStatus({
      checksStatus: "success",
      checks: [{ name: "ci", status: "pending", url: null }],
    });
    const stableStatus = createCurrentPullRequestStatus({ checksStatus: "success" });

    expect(computeGithubNextInterval(pendingStatus, 0)).toBe(EXPECTED_GITHUB_FAST_POLL_MS);
    expect(computeGithubNextInterval(runningCheckStatus, 0)).toBe(EXPECTED_GITHUB_FAST_POLL_MS);
    expect(computeGithubNextInterval(stableStatus, 0)).toBe(EXPECTED_GITHUB_SLOW_POLL_MS);
    expect(computeGithubNextInterval(null, 0)).toBe(EXPECTED_GITHUB_SLOW_POLL_MS);
  });

  it("computes exponential error backoff up to the cap", () => {
    const stableStatus = createCurrentPullRequestStatus({ checksStatus: "success" });

    expect(computeGithubNextInterval(stableStatus, 1)).toBe(EXPECTED_GITHUB_SLOW_POLL_MS);
    expect(computeGithubNextInterval(stableStatus, 2)).toBe(240_000);
    expect(computeGithubNextInterval(stableStatus, 3)).toBe(EXPECTED_GITHUB_ERROR_BACKOFF_CAP_MS);
    expect(computeGithubNextInterval(stableStatus, 4)).toBe(EXPECTED_GITHUB_ERROR_BACKOFF_CAP_MS);
  });

  it("throws instead of classifying a pull request as same-repository when isCrossRepository is missing", async () => {
    const withoutProvenance = JSON.parse(pullRequestCheckoutTargetJson());
    delete withoutProvenance.data.repository.pullRequest.isCrossRepository;
    const runner = createRunner([repoViewJson(), JSON.stringify(withoutProvenance)]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getPullRequestCheckoutTarget?.({ cwd: "/repo", number: 526 }),
    ).rejects.toThrow();
  });

  it("throws when isCrossRepository is malformed on a pull request checkout target", async () => {
    const malformed = JSON.parse(pullRequestCheckoutTargetJson());
    malformed.data.repository.pullRequest.isCrossRepository = "yes";
    const runner = createRunner([repoViewJson(), JSON.stringify(malformed)]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getPullRequestCheckoutTarget?.({ cwd: "/repo", number: 526 }),
    ).rejects.toThrow();
  });

  it.each([
    ["a same-repository head", { isCrossRepository: false }, { trusted: true }],
    [
      "a deleted fork",
      { isCrossRepository: true, headRepositoryOwner: null, headRepository: null },
      { trusted: false, headRepository: "unknown repository" },
    ],
  ])("declares head trust for %s", async (_name, pullRequest, headTrust) => {
    const response = JSON.parse(pullRequestCheckoutTargetJson());
    Object.assign(response.data.repository.pullRequest, pullRequest);
    const runner = createRunner([repoViewJson(), JSON.stringify(response)]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 526 });

    expect(target.headTrust).toEqual(headTrust);
  });

  it("loads pull request checkout target details through GraphQL", async () => {
    const runner = createRunner([repoViewJson(), pullRequestCheckoutTargetJson()]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getPullRequestCheckoutTarget?.({ cwd: "/repo", number: 526 }),
    ).resolves.toEqual({
      number: 526,
      baseRefName: "main",
      headRefName: "main",
      checkoutRefs: [
        { remoteName: "origin", remoteRef: "refs/pull/526/head" },
        { remoteName: "upstream", remoteRef: "refs/pull/526/head" },
      ],
      headOwnerLogin: "therainisme",
      headRepositorySshUrl: "git@github.com:therainisme/paseo.git",
      headRepositoryUrl: "https://github.com/therainisme/paseo",
      isCrossRepository: true,
      headRefKind: "branch",
      headTrust: { trusted: false, headRepository: "therainisme/paseo" },
    });

    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]).toEqual({
      cwd: "/repo",
      args: ["repo", "view", "--json", "owner,name,parent,defaultBranchRef"],
    });
    expect(runner.calls[1]?.cwd).toBe("/repo");
    expect(runner.calls[1]?.args.slice(0, 3)).toEqual(["api", "graphql", "-f"]);
    expect(runner.calls[1]?.args).toContain("owner=getpaseo");
    expect(runner.calls[1]?.args).toContain("name=paseo");
    expect(runner.calls[1]?.args).toContain("number=526");
  });

  it("populates repoOwner/repoName from a GitHub Enterprise PR URL", async () => {
    const runner = createRunner([
      currentPullRequestJson({ url: "https://github.acme.internal/acme/repo/pull/42" }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 0,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
    });

    expect(status).toMatchObject({
      repoOwner: "acme",
      repoName: "repo",
      url: "https://github.acme.internal/acme/repo/pull/42",
    });
  });

  it("polls PR status at fast cadence while checks are pending", async () => {
    let now = 0;
    const runner = createRunner([
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }],
      }),
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }],
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => null,
      now: () => now,
    });
    const reads = recordCurrentPullRequestStatusReads(service);

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/repo",
      headRef: "feature/fork",
    });
    await service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" });

    now = EXPECTED_GITHUB_FAST_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS);

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(2);
    expect(reads.map((read) => read.reason)).toEqual([undefined, "self-heal-github"]);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("retained fork PR status polls keep the head repository owner", async () => {
    const runner = createRunner([
      currentPullRequestJson({
        headRefName: "open-button-targets-active-file",
        headRepositoryOwner: { login: "fork-owner" },
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => null,
    });
    const reads = recordCurrentPullRequestStatusReads(service);

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/repo",
      headRef: "open-button-targets-active-file",
      headRepositoryOwner: "fork-owner",
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(reads).toEqual([
      expect.objectContaining({
        cwd: "/repo",
        headRef: "open-button-targets-active-file",
        headRepositoryOwner: "fork-owner",
        reason: "self-heal-github",
      }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(1);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("polls PR status at slow cadence after stable checks", async () => {
    let now = 0;
    const runner = createRunner([
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
      }),
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => null,
      now: () => now,
    });
    const reads = recordCurrentPullRequestStatusReads(service);

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/repo",
      headRef: "feature/fork",
    });
    await service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" });

    now = EXPECTED_GITHUB_FAST_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS);
    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(1);

    now = EXPECTED_GITHUB_SLOW_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_SLOW_POLL_MS - EXPECTED_GITHUB_FAST_POLL_MS);
    await vi.advanceTimersByTimeAsync(0);
    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(2);
    expect(reads.map((read) => read.reason)).toEqual([undefined, "self-heal-github"]);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("backs off consecutive poll errors and resets cadence after recovery", async () => {
    let now = 0;
    const runner = createScriptedRunner([
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }],
      }),
      currentPullRequestGithubFactsJson(),
      { error: new Error("network down") },
      { error: new Error("network still down") },
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
      }),
      currentPullRequestGithubFactsJson(),
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
      }),
      currentPullRequestGithubFactsJson(),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => null,
      now: () => now,
    });
    const reads = recordCurrentPullRequestStatusReads(service);

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/repo",
      headRef: "feature/fork",
    });
    await service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" });

    now = EXPECTED_GITHUB_FAST_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS);
    now += EXPECTED_GITHUB_FAST_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS);
    now += EXPECTED_GITHUB_FAST_POLL_MS * 2;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS * 2);
    now += EXPECTED_GITHUB_SLOW_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_SLOW_POLL_MS);

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(5);
    expect(reads.map((read) => read.reason)).toEqual([
      undefined,
      "self-heal-github",
      "self-heal-github",
      "self-heal-github",
      "self-heal-github",
    ]);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("unsubscribe clears the adaptive GitHub poll timer", async () => {
    let now = 0;
    const runner = createRunner([
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }],
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => null,
      now: () => now,
    });

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/repo",
      headRef: "feature/fork",
    });
    await service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" });
    subscription?.unsubscribe();

    now = EXPECTED_GITHUB_FAST_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS);

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(1);

    service.dispose?.();
  });

  it("dispose clears all adaptive GitHub poll timers", async () => {
    let now = 0;
    const runner = createRunner([
      currentPullRequestJson({
        statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }],
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => null,
      now: () => now,
    });

    service.retainCurrentPullRequestStatusPoll?.({ cwd: "/repo", headRef: "feature/fork" });
    await service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" });
    service.dispose?.();

    now = EXPECTED_GITHUB_FAST_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS);

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(1);
  });

  it.each([
    { currentBranch: undefined, state: "MERGED", expected: null, calls: 1 },
    { currentBranch: undefined, state: "OPEN", expected: "open", calls: 2 },
    { currentBranch: "fork/trunk", state: "MERGED", expected: "merged", calls: 2 },
  ])(
    "polls a $state PR with source trunk from checkout $currentBranch",
    async ({ currentBranch, state, expected, calls }) => {
      const runner = createScriptedRunner([
        batchPollStatusJson({
          t0: batchPollRepositoryJson(
            [
              batchPollPrNodeJson({
                headRefName: "trunk",
                state,
                ...(state === "OPEN" ? { mergedAt: null } : {}),
              }),
            ],
            {
              defaultBranchRef: { name: "trunk" },
            },
          ),
        }),
        batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }),
      ]);
      const service = createGitHubService({
        runner: runner.runner,
        resolveGhPath: async () => "/usr/bin/gh",
        resolveRepoHost: async () => null,
        resolveRepoSlug: async () => "acme/widgets",
        now: () => 0,
      });
      const statuses: Array<CurrentPullRequestStatus | null> = [];
      try {
        service.retainCurrentPullRequestStatusPoll?.({
          cwd: "/repo",
          headRef: "trunk",
          currentBranch,
          onStatus: (status) => statuses.push(status),
        });
        await vi.advanceTimersByTimeAsync(0);
        await flushMicrotasks();

        expect(statuses.map((status) => status?.state ?? null)).toEqual([expected]);
        expect(runner.calls).toHaveLength(calls);
      } finally {
        service.dispose?.();
      }
    },
  );

  it("batches PR status polls across workspaces into one GraphQL request", async () => {
    let now = 0;
    const runner = createScriptedRunner([
      batchPollStatusJson({
        t0: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 41,
            url: "https://github.com/acme/widgets/pull/41",
            headRefName: "feat-a",
            headRefOid: "oid-a",
          }),
        ]),
        t1: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 52,
            url: "https://github.com/acme/gadgets/pull/52",
            headRefName: "feat-b",
            headRefOid: "oid-b",
          }),
        ]),
      }),
      batchPollStatusJson({
        t0: batchPollChecksAliasJson([
          { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
        ]),
        t1: batchPollChecksAliasJson([
          { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
        ]),
      }),
      batchPollStatusJson({
        t0: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 41,
            url: "https://github.com/acme/widgets/pull/41",
            headRefName: "feat-a",
            headRefOid: "oid-a",
          }),
        ]),
        t1: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 52,
            url: "https://github.com/acme/gadgets/pull/52",
            headRefName: "feat-b",
            headRefOid: "oid-b",
          }),
        ]),
      }),
    ]);
    const slugs: Record<string, string> = { "/ws-a": "acme/widgets", "/ws-b": "acme/gadgets" };
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async (cwd) => slugs[cwd] ?? null,
      now: () => now,
    });
    const statusesA: Array<CurrentPullRequestStatus | null> = [];
    const statusesB: Array<CurrentPullRequestStatus | null> = [];

    const subscriptionA = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      headSha: "oid-a",
      onStatus: (status) => statusesA.push(status),
    });
    const subscriptionB = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-b",
      headRef: "feat-b",
      headSha: "oid-b",
      onStatus: (status) => statusesB.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(0);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]?.args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(runner.calls[0]?.args[3]).toContain('t0: repository(owner: "acme", name: "widgets")');
    expect(runner.calls[0]?.args[3]).toContain('t1: repository(owner: "acme", name: "gadgets")');
    expect(runner.calls[0]?.args[3]).toContain('headRefName: "feat-a"');
    expect(runner.calls[0]?.args[3]).toContain('headRefName: "feat-b"');
    expect(runner.calls[1]?.args[3]).toContain("pullRequest(number: 41)");
    expect(runner.calls[1]?.args[3]).toContain("pullRequest(number: 52)");
    expect(statusesA).toEqual([
      expect.objectContaining({
        number: 41,
        state: "merged",
        isMerged: true,
        checksStatus: "success",
        forgeSpecific: expect.objectContaining({ forge: "github", mergeStateStatus: "CLEAN" }),
      }),
    ]);
    expect(statusesB).toEqual([
      expect.objectContaining({ number: 52, state: "merged", checksStatus: "success" }),
    ]);

    // Merged PR checks are frozen: the second cycle reuses the cached rollup
    // and issues only the discovery request.
    now = EXPECTED_GITHUB_SLOW_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_SLOW_POLL_MS);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(3);
    expect(statusesA).toHaveLength(2);
    expect(statusesA[1]).toEqual(expect.objectContaining({ number: 41, checksStatus: "success" }));

    subscriptionA?.unsubscribe();
    subscriptionB?.unsubscribe();
    service.dispose?.();
  });

  it.skipIf(isPlatform("win32")).each([
    {
      transport: "HTTPS",
      remoteA: "https://code.acme.internal/acme/widgets.git",
      remoteB: "https://code.acme.internal/acme/gadgets.git",
      sshHostname: undefined,
    },
    {
      transport: "SSH alias",
      remoteA: "git@paseo-enterprise-batch-alias:acme/widgets.git",
      remoteB: "ssh://git@paseo-enterprise-batch-alias/acme/gadgets.git",
      sshHostname: "code.acme.internal",
    },
  ])(
    "batches multiple $transport Enterprise targets with default repository resolvers",
    async ({ remoteA, remoteB, sshHostname }) => {
      vi.useRealTimers();
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: remoteA,
        authStatusSucceeds: true,
        sshHostname,
      });
      const cwdB = fixture.createRepository(remoteB);
      const runner = createScriptedRunner([
        "", // Shared host authentication
        batchPollStatusJson({
          t0: batchPollRepositoryJson([
            batchPollPrNodeJson({
              number: 41,
              url: "https://code.acme.internal/acme/widgets/pull/41",
              headRefOid: "oid-a",
            }),
          ]),
          t1: batchPollRepositoryJson([
            batchPollPrNodeJson({
              number: 52,
              url: "https://code.acme.internal/acme/gadgets/pull/52",
              headRefName: "feat-b",
              headRefOid: "oid-b",
            }),
          ]),
        }),
        batchPollStatusJson({
          t0: batchPollChecksAliasJson([]),
          t1: batchPollChecksAliasJson([]),
        }),
      ]);
      const service = createGitHubService({
        runner: async (args, options) => {
          if (args[1] !== "set-default") return runner.runner(args, options);
          const repository = options.cwd === fixture.cwd ? "acme/widgets" : "acme/gadgets";
          return { stdout: repository, stderr: "" };
        },
        resolveGhPath: async () => "/usr/bin/gh",
      });
      const statusesA: Array<CurrentPullRequestStatus | null> = [];
      const statusesB: Array<CurrentPullRequestStatus | null> = [];
      try {
        // Resolve both origins and verify their hosts before starting the poll clock.
        for (const cwd of [fixture.cwd, cwdB]) {
          await expect(service.isAuthenticated({ cwd })).resolves.toBe(true);
        }
        vi.useFakeTimers();
        vi.setSystemTime(0);
        service.retainCurrentPullRequestStatusPoll?.({
          cwd: fixture.cwd,
          headRef: "feat-a",
          headSha: "oid-a",
          onStatus: (status) => statusesA.push(status),
        });
        service.retainCurrentPullRequestStatusPoll?.({
          cwd: cwdB,
          headRef: "feat-b",
          headSha: "oid-b",
          onStatus: (status) => statusesB.push(status),
        });
        await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() => {
          expect(statusesA).toHaveLength(1);
          expect(statusesB).toHaveLength(1);
        });

        const batchCalls = runner.calls.filter((call) => call.args[1] === "graphql");
        expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(0);
        expect(batchCalls).toHaveLength(2);
        expect(batchCalls[0]?.args[3]).toContain('repository(owner: "acme", name: "widgets")');
        expect(batchCalls[0]?.args[3]).toContain('repository(owner: "acme", name: "gadgets")');
        expect(batchCalls[1]?.args[3]).toContain("pullRequest(number: 41)");
        expect(batchCalls[1]?.args[3]).toContain("pullRequest(number: 52)");
        for (const call of batchCalls) {
          expect(call.envOverlay?.GH_HOST).toBe("code.acme.internal");
        }
        expect(statusesA).toEqual([expect.objectContaining({ number: 41 })]);
        expect(statusesB).toEqual([expect.objectContaining({ number: 52 })]);
        expect(readFakeGitHubCliLog(fixture.logPath)).toContain(
          "api --hostname code.acme.internal --silent user|",
        );
      } finally {
        service.dispose?.();
        fixture.dispose();
      }
    },
    15_000,
  );

  it.skipIf(isPlatform("win32"))(
    "rejects unauthenticated Enterprise reads before any API call",
    async () => {
      vi.useRealTimers();
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: "https://enterprise.example/acme/repo.git",
        authStatusSucceeds: false,
      });
      const runner = createRunner([]);
      const service = createGitHubService({ runner: runner.runner });
      try {
        await expect(
          service.getCurrentPullRequestStatus({ cwd: fixture.cwd, headRef: "feature" }),
        ).rejects.toBeInstanceOf(GitHubAuthenticationError);
        expect(runner.calls).toEqual([]);
      } finally {
        service.dispose?.();
        fixture.dispose();
      }
    },
  );

  it("isolates discovery and checks batches by explicit cloud and Enterprise host", async () => {
    const repositories = [
      { cwd: "/ws-cloud", host: null, name: "cloud-widgets", number: 41 },
      { cwd: "/ws-a", host: "code.a.internal", name: "a-widgets", number: 52 },
      { cwd: "/ws-b", host: "code.b.internal", name: "b-widgets", number: 63 },
    ];
    const calls: RunnerCall[] = [];
    const statuses: Array<CurrentPullRequestStatus | null> = [];
    const service = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async (cwd) => repositories.find((repo) => repo.cwd === cwd)?.host ?? null,
      resolveRepoSlug: async (cwd) => {
        const repository = repositories.find((repo) => repo.cwd === cwd);
        return repository ? `acme/${repository.name}` : null;
      },
      now: () => 0,
      runner: async (args, options) => {
        calls.push({ args, cwd: options.cwd, envOverlay: options.envOverlay });
        const repository = repositories.find((repo) => repo.cwd === options.cwd);
        if (!repository) {
          throw new Error(`Unexpected batch cwd: ${options.cwd}`);
        }
        if (args[3]?.includes("pullRequest(number:")) {
          return { stdout: batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }), stderr: "" };
        }
        const host = repository.host ?? "github.com";
        return {
          stdout: batchPollStatusJson({
            t0: batchPollRepositoryJson([
              batchPollPrNodeJson({
                number: repository.number,
                url: `https://${host}/acme/${repository.name}/pull/${repository.number}`,
              }),
            ]),
          }),
          stderr: "",
        };
      },
    });
    try {
      for (const repository of repositories) {
        service.retainCurrentPullRequestStatusPoll?.({
          cwd: repository.cwd,
          headRef: "feat-a",
          headSha: "oid-42",
          onStatus: (status) => statuses.push(status),
        });
      }
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(statuses).toHaveLength(3));

      expect(currentPullRequestStatusCalls(calls)).toHaveLength(0);
      expect(calls).toHaveLength(6);
      expect(statuses).toHaveLength(3);
      for (const repository of repositories) {
        const host = repository.host ?? "github.com";
        const hostCalls = calls.filter((call) => call.cwd === repository.cwd);
        expect(hostCalls).toHaveLength(2);
        for (const call of hostCalls) {
          expect(call.envOverlay?.GH_HOST).toBe(host);
          for (const other of repositories.filter((repo) => repo !== repository)) {
            expect(call.args[3]).not.toContain(`name: "${other.name}"`);
          }
        }
        expect(hostCalls[0]?.args[3]).toContain(
          `repository(owner: "acme", name: "${repository.name}")`,
        );
        expect(hostCalls[1]?.args[3]).toContain(`pullRequest(number: ${repository.number})`);
        expect(statuses).toContainEqual(
          expect.objectContaining({
            number: repository.number,
            url: `https://${host}/acme/${repository.name}/pull/${repository.number}`,
          }),
        );
      }
    } finally {
      service.dispose?.();
    }
  });

  it.skipIf(isPlatform("win32")).each([
    { initial: "timeout", ticks: [120000], expected: [77, 42], selected: "" },
    { initial: "origin", ticks: [120000], expected: [42, 77], selected: "other/widgets" },
    {
      initial: "pending",
      ticks: [20000, 40000, 60000],
      expected: [42, 42, 42, 77],
      selected: "other/widgets",
    },
  ])(
    "rechecks the Enterprise default after $initial",
    async ({ initial, ticks, expected, selected }) => {
      vi.useRealTimers();
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: "https://code.acme.internal/acme/widgets.git",
        authStatusSucceeds: true,
      });
      let lookups = 0;
      let now = 0;
      const service = createGitHubService({
        resolveGhPath: async () => "/usr/bin/gh",
        now: () => now,
        runner: async (args) => {
          if (args[1] === "set-default") {
            lookups++;
            if (lookups === 1 && initial === "timeout")
              throw new GitHubCommandError({
                args,
                cwd: fixture.cwd,
                exitCode: null,
                stderr: "timed out",
              });
            return { stdout: lookups === 1 ? "" : selected, stderr: "" };
          }
          let stdout = "";
          if (args[1] === "view")
            stdout = currentPullRequestJson({
              headRefName: "feat-a",
              headRefOid: "oid-42",
              number: 77,
            });
          if (args[1] === "graphql") {
            const query = args[3] ?? "";
            if (query.includes("PaseoBatchPullRequestStatus")) {
              stdout = batchPollStatusJson({
                t0: batchPollRepositoryJson([batchPollPrNodeJson()]),
              });
            } else if (query.includes("t0:")) {
              stdout = batchPollStatusJson({
                t0: batchPollChecksAliasJson(
                  initial === "pending"
                    ? [{ __typename: "StatusContext", context: "ci", state: "PENDING" }]
                    : [],
                ),
              });
            } else {
              stdout = currentPullRequestGithubFactsJson();
            }
          }
          return { stdout, stderr: "" };
        },
      });
      const statuses: Array<CurrentPullRequestStatus | null> = [];
      try {
        await service.isAuthenticated({ cwd: fixture.cwd });
        vi.useFakeTimers();
        vi.setSystemTime(0);
        service.retainCurrentPullRequestStatusPoll?.({
          cwd: fixture.cwd,
          headRef: "feat-a",
          headSha: "oid-42",
          onStatus: (status) => statuses.push(status),
        });
        await vi.advanceTimersByTimeAsync(0);
        for (const tick of ticks) {
          const elapsed = tick - now;
          now = tick;
          await vi.advanceTimersByTimeAsync(elapsed);
        }
        expect(lookups).toBe(2);
        expect(statuses.map((status) => status?.number)).toEqual(expected);
      } finally {
        service.dispose?.();
        fixture.dispose();
      }
    },
  );

  it("retries discovery without merge queue fields on older Enterprise servers", async () => {
    const runner = createScriptedRunner([
      {
        error: new GitHubCommandError({
          args: ["api", "graphql"],
          cwd: "/ws",
          exitCode: 1,
          stderr: "GraphQL: Field 'isMergeQueueEnabled' doesn't exist on type 'PullRequest'",
        }),
      },
      batchPollStatusJson({ t0: batchPollRepositoryJson([batchPollPrNodeJson()]) }),
      batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => "code.a.internal",
      resolveRepoSlug: async () => "acme/widgets",
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];
    try {
      service.retainCurrentPullRequestStatusPoll?.({
        cwd: "/ws",
        headRef: "feat-a",
        headSha: "oid-42",
        onStatus: (status) => statuses.push(status),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(runner.calls[0]?.args[3]).toContain("isMergeQueueEnabled");
      expect(runner.calls[1]?.args[3]).not.toMatch(/isMergeQueueEnabled|isInMergeQueue/);
      expect(statuses[0]?.number).toBe(42);
    } finally {
      service.dispose?.();
    }
  });

  it("refreshes terminal checks after a rerun on an unchanged Enterprise head", async () => {
    let now = 0;
    const discovery = batchPollStatusJson({ t0: batchPollRepositoryJson([batchPollPrNodeJson()]) });
    const checks = (state: string) =>
      batchPollStatusJson({
        t0: batchPollChecksAliasJson([{ __typename: "StatusContext", context: "ci", state }]),
      });
    const runner = createScriptedRunner([
      discovery,
      checks("FAILURE"),
      discovery,
      checks("SUCCESS"),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => "code.a.internal",
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];
    try {
      service.retainCurrentPullRequestStatusPoll?.({
        cwd: "/ws",
        headRef: "feat-a",
        headSha: "oid-42",
        onStatus: (status) => statuses.push(status),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses[0]?.checksStatus).toBe("failure");
      now = 10 * 60_000;
      await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_SLOW_POLL_MS);
      expect(statuses[1]?.checksStatus).toBe("success");
    } finally {
      service.dispose?.();
    }
  });

  it("keeps frozen checks separate for identical PR identities on different Enterprise hosts", async () => {
    let now = 0;
    const discoveryA = batchPollStatusJson({
      t0: batchPollRepositoryJson([
        batchPollPrNodeJson({ url: "https://code.a.internal/acme/widgets/pull/42" }),
      ]),
    });
    const discoveryB = batchPollStatusJson({
      t0: batchPollRepositoryJson([
        batchPollPrNodeJson({ url: "https://code.b.internal/acme/widgets/pull/42" }),
      ]),
    });
    const runner = createScriptedRunner([
      discoveryA,
      batchPollStatusJson({
        t0: batchPollChecksAliasJson([
          { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
        ]),
      }),
      discoveryB,
      batchPollStatusJson({
        t0: batchPollChecksAliasJson([
          { __typename: "StatusContext", context: "ci", state: "FAILURE" },
        ]),
      }),
      discoveryA,
      discoveryB,
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async (cwd) => (cwd === "/ws-a" ? "code.a.internal" : "code.b.internal"),
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const statusesA: Array<CurrentPullRequestStatus | null> = [];
    const statusesB: Array<CurrentPullRequestStatus | null> = [];
    try {
      service.retainCurrentPullRequestStatusPoll?.({
        cwd: "/ws-a",
        headRef: "feat-a",
        headSha: "oid-42",
        onStatus: (status) => statusesA.push(status),
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(statusesA).toHaveLength(1));
      service.retainCurrentPullRequestStatusPoll?.({
        cwd: "/ws-b",
        headRef: "feat-a",
        headSha: "oid-42",
        onStatus: (status) => statusesB.push(status),
      });
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(statusesB).toHaveLength(1));

      expect(runner.calls).toHaveLength(4);
      expect(runner.calls[3]?.envOverlay?.GH_HOST).toBe("code.b.internal");
      expect(statusesA).toEqual([expect.objectContaining({ checksStatus: "success" })]);
      expect(statusesB).toEqual([expect.objectContaining({ checksStatus: "failure" })]);

      now = EXPECTED_GITHUB_SLOW_POLL_MS;
      await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_SLOW_POLL_MS);
      await vi.waitFor(() => expect([...statusesA, ...statusesB]).toHaveLength(4));

      expect(runner.calls).toHaveLength(6);
      expect(runner.calls[4]?.args[3]).not.toContain("pullRequest(number:");
      expect(runner.calls[5]?.args[3]).not.toContain("pullRequest(number:");
      expect(statusesA).toEqual([
        expect.objectContaining({ checksStatus: "success" }),
        expect.objectContaining({ checksStatus: "success" }),
      ]);
      expect(statusesB).toEqual([
        expect.objectContaining({ checksStatus: "failure" }),
        expect.objectContaining({ checksStatus: "failure" }),
      ]);
    } finally {
      service.dispose?.();
    }
  });

  it("batches the first PR status poll after repository identity resolves", async () => {
    let now = 0;
    let resolveRepositoryIdentity!: () => void;
    const repositoryIdentityReady = new Promise<void>((resolve) => {
      resolveRepositoryIdentity = resolve;
    });
    const runner = createScriptedRunner([
      batchPollStatusJson({
        t0: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 41,
            url: "https://github.com/acme/widgets/pull/41",
            headRefName: "feat-a",
            headRefOid: "oid-a",
          }),
        ]),
        t1: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 52,
            url: "https://github.com/acme/gadgets/pull/52",
            headRefName: "feat-b",
            headRefOid: "oid-b",
          }),
        ]),
      }),
      batchPollStatusJson({
        t0: batchPollChecksAliasJson([]),
        t1: batchPollChecksAliasJson([]),
      }),
    ]);
    const slugs: Record<string, string> = { "/ws-a": "acme/widgets", "/ws-b": "acme/gadgets" };
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => {
        await repositoryIdentityReady;
        return null;
      },
      resolveRepoSlug: async (cwd) => {
        await repositoryIdentityReady;
        return slugs[cwd] ?? null;
      },
      now: () => now,
    });

    const subscriptionA = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      headSha: "oid-a",
    });
    const subscriptionB = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-b",
      headRef: "feat-b",
      headSha: "oid-b",
    });
    vi.advanceTimersByTime(0);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(0);

    resolveRepositoryIdentity();
    await flushMicrotasks();
    now = GITHUB_POLL_ALIGNMENT_MS;
    await vi.advanceTimersByTimeAsync(GITHUB_POLL_ALIGNMENT_MS);
    await flushMicrotasks();

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(0);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]?.args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(runner.calls[0]?.args[3]).toContain('t0: repository(owner: "acme", name: "widgets")');
    expect(runner.calls[0]?.args[3]).toContain('t1: repository(owner: "acme", name: "gadgets")');

    subscriptionA?.unsubscribe();
    subscriptionB?.unsubscribe();
    service.dispose?.();
  });

  it("does not let one unresolved repository identity block ready poll targets", async () => {
    let now = 0;
    const neverResolves = new Promise<string | null>(() => {});
    const runner = createScriptedRunner([
      batchPollStatusJson({
        t0: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 41,
            url: "https://github.com/acme/widgets/pull/41",
            state: "OPEN",
            mergedAt: null,
            headRefName: "feat-ready",
            headRefOid: "oid-ready",
          }),
        ]),
      }),
      batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async (cwd) => (cwd === "/ws-blocked" ? neverResolves : null),
      resolveRepoSlug: async (cwd) => (cwd === "/ws-blocked" ? neverResolves : "acme/widgets"),
      now: () => now,
    });
    const readyStatuses: Array<CurrentPullRequestStatus | null> = [];

    const blockedSubscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-blocked",
      headRef: "feat-blocked",
    });
    const readySubscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-ready",
      headRef: "feat-ready",
      headSha: "oid-ready",
      onStatus: (status) => readyStatuses.push(status),
    });
    vi.advanceTimersByTime(0);
    await flushMicrotasks();
    now = GITHUB_POLL_ALIGNMENT_MS;
    await vi.advanceTimersByTimeAsync(GITHUB_POLL_ALIGNMENT_MS);
    await flushMicrotasks();

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(0);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0]?.args[3]).toContain('t0: repository(owner: "acme", name: "widgets")');
    expect(readyStatuses).toEqual([expect.objectContaining({ number: 41 })]);

    blockedSubscription?.unsubscribe();
    readySubscription?.unsubscribe();
    service.dispose?.();
  });

  it("refetches checks for open PRs on every batched poll at fast cadence", async () => {
    let now = 0;
    const openNode = batchPollPrNodeJson({
      number: 7,
      url: "https://github.com/acme/widgets/pull/7",
      state: "OPEN",
      mergedAt: null,
      headRefName: "feat-a",
      headRefOid: "oid-open",
    });
    const pendingChecks = batchPollChecksAliasJson([
      { __typename: "StatusContext", context: "ci", state: "PENDING" },
    ]);
    const runner = createScriptedRunner([
      batchPollStatusJson({ t0: batchPollRepositoryJson([openNode]) }),
      batchPollStatusJson({ t0: pendingChecks }),
      batchPollStatusJson({ t0: batchPollRepositoryJson([openNode]) }),
      batchPollStatusJson({ t0: pendingChecks }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(2);
    expect(statuses).toEqual([
      expect.objectContaining({ number: 7, state: "open", checksStatus: "pending" }),
    ]);

    now = EXPECTED_GITHUB_FAST_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(4);
    expect(statuses).toHaveLength(2);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("backs off all batched targets on a failed batch without per-target fallback calls", async () => {
    let now = 0;
    const runner = createScriptedRunner([{ error: new Error("network down") }]);
    const slugs: Record<string, string> = { "/ws-a": "acme/widgets", "/ws-b": "acme/gadgets" };
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async (cwd) => slugs[cwd] ?? null,
      now: () => now,
    });
    const errors: unknown[] = [];

    const subscriptionA = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      onError: (error) => errors.push(error),
    });
    const subscriptionB = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-b",
      headRef: "feat-b",
      onError: (error) => errors.push(error),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(1);
    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(0);
    expect(errors).toHaveLength(2);

    subscriptionA?.unsubscribe();
    subscriptionB?.unsubscribe();
    service.dispose?.();
  });

  it("falls back to the per-target lookup when a fork repository has no matching PR", async () => {
    let now = 0;
    const runner = createScriptedRunner([
      batchPollStatusJson({ t0: batchPollRepositoryJson([], { isFork: true }) }),
      currentPullRequestJson({ headRefName: "feat-a" }),
      currentPullRequestGithubFactsJson(),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "forkowner/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(runner.calls[0]?.args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(1);
    expect(statuses).toEqual([expect.objectContaining({ number: 42, state: "open" })]);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("redirects a fork poll to its parent and reuses that batch address", async () => {
    let now = 0;
    const parent = { owner: { login: "upstream" }, name: "widgets" };
    const forkPr = batchPollPrNodeJson({
      url: "https://github.com/upstream/widgets/pull/42",
      headRefName: "feat-a",
      headRefOid: "oid-a",
      headRepositoryOwner: { login: "forkowner" },
    });
    const runner = createScriptedRunner([
      batchPollStatusJson({
        t0: batchPollRepositoryJson([], { isFork: true, parent }),
      }),
      batchPollStatusJson({
        t0: batchPollRepositoryJson([forkPr], { defaultBranchRef: { name: "feat-a" } }),
        origin0: { defaultBranchRef: { name: "main" } },
      }),
      batchPollStatusJson({
        t0: batchPollChecksAliasJson([
          { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
        ]),
      }),
      batchPollStatusJson({
        t0: batchPollRepositoryJson([forkPr], { defaultBranchRef: { name: "feat-a" } }),
        origin0: { defaultBranchRef: { name: "main" } },
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "forkowner/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      headSha: "oid-a",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(0);
    expect(runner.calls[0]?.args[3]).toContain(
      't0: repository(owner: "forkowner", name: "widgets")',
    );
    expect(runner.calls[1]?.args[3]).toContain(
      't0: repository(owner: "upstream", name: "widgets")',
    );
    expect(runner.calls[1]?.args[3]).toContain(
      'origin0: repository(owner: "forkowner", name: "widgets")',
    );
    expect(statuses).toEqual([
      expect.objectContaining({ number: 42, repoOwner: "upstream", checksStatus: "success" }),
    ]);

    now = EXPECTED_GITHUB_SLOW_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_SLOW_POLL_MS);
    await flushMicrotasks();

    expect(runner.calls[3]?.args[3]).toContain(
      't0: repository(owner: "upstream", name: "widgets")',
    );

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("prefers an open upstream-head PR over a closed fork-head PR on the same repo in batched polls", async () => {
    const parent = { owner: { login: "upstream" }, name: "widgets" };
    const closedForkHead = batchPollPrNodeJson({
      number: 10,
      url: "https://github.com/upstream/widgets/pull/10",
      state: "CLOSED",
      isDraft: true,
      mergedAt: null,
      headRefName: "feat-a",
      headRefOid: "oid-old",
      headRepositoryOwner: { login: "forkowner" },
    });
    const openUpstreamHead = batchPollPrNodeJson({
      number: 11,
      url: "https://github.com/upstream/widgets/pull/11",
      state: "OPEN",
      mergedAt: null,
      headRefName: "feat-a",
      headRefOid: "oid-new",
      headRepositoryOwner: { login: "upstream" },
    });
    const runner = createScriptedRunner([
      batchPollStatusJson({
        t0: batchPollRepositoryJson([], { owner: { login: "forkowner" }, isFork: true, parent }),
      }),
      batchPollStatusJson({
        t0: batchPollRepositoryJson([openUpstreamHead, closedForkHead], {
          owner: { login: "upstream" },
        }),
        origin0: { defaultBranchRef: { name: "main" } },
      }),
      batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "forkowner/widgets",
      resolveRepoRemoteOwners: async () => [],
      now: () => 0,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      headSha: "oid-old",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(statuses).toEqual([
      expect.objectContaining({ number: 11, repoOwner: "upstream", state: "open" }),
    ]);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it.each([
    {
      name: "prefers an open upstream-head PR over a closed tracked-fork PR",
      forkState: "CLOSED",
      upstreamState: "OPEN",
      headRepositoryOwner: "forkowner",
      remoteOwners: [],
      expectedNumber: 11,
    },
    {
      name: "prefers an open configured-remote fork PR over a closed upstream PR",
      forkState: "OPEN",
      upstreamState: "CLOSED",
      headRepositoryOwner: undefined,
      remoteOwners: [{ host: "github.com", owner: "forkowner" }],
      expectedNumber: 10,
    },
    {
      name: "keeps the primary owner's open PR when both fork and upstream have open PRs",
      forkState: "OPEN",
      upstreamState: "OPEN",
      headRepositoryOwner: "forkowner",
      remoteOwners: [],
      expectedNumber: 10,
    },
  ])(
    "batched same-repo selection: $name",
    async ({ forkState, upstreamState, headRepositoryOwner, remoteOwners, expectedNumber }) => {
      const forkPr = batchPollPrNodeJson({
        number: 10,
        url: "https://github.com/upstream/widgets/pull/10",
        state: forkState,
        mergedAt: null,
        updatedAt: "2026-08-01T12:00:00Z",
        headRefName: "feat-a",
        headRepositoryOwner: { login: "forkowner" },
      });
      const upstreamPr = batchPollPrNodeJson({
        number: 11,
        url: "https://github.com/upstream/widgets/pull/11",
        state: upstreamState,
        mergedAt: null,
        updatedAt: "2026-08-02T12:00:00Z",
        headRefName: "feat-a",
        headRepositoryOwner: { login: "upstream" },
      });
      const runner = createScriptedRunner([
        batchPollStatusJson({
          t0: batchPollRepositoryJson([upstreamPr, forkPr], { owner: { login: "upstream" } }),
        }),
        batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }),
      ]);
      const service = createGitHubService({
        ttlMs: 0,
        runner: runner.runner,
        resolveGhPath: async () => "/usr/bin/gh",
        resolveRepoHost: async () => null,
        resolveRepoSlug: async () => "upstream/widgets",
        resolveRepoRemoteOwners: async () => remoteOwners,
        now: () => 0,
      });
      const statuses: Array<CurrentPullRequestStatus | null> = [];

      const subscription = service.retainCurrentPullRequestStatusPoll?.({
        cwd: "/ws-a",
        headRef: "feat-a",
        ...(headRepositoryOwner ? { headRepositoryOwner } : {}),
        onStatus: (status) => statuses.push(status),
      });
      await vi.advanceTimersByTimeAsync(0);
      await flushMicrotasks();

      expect(statuses).toEqual([
        expect.objectContaining({ number: expectedNumber, state: "open" }),
      ]);

      subscription?.unsubscribe();
      service.dispose?.();
    },
  );

  it("reloads configured remote owners for retained batch polls after invalidation and expiry", async () => {
    let now = 0;
    let remoteOwners: Array<{ host: string; owner: string }> = [];
    const closedUpstreamPr = batchPollPrNodeJson({
      number: 11,
      url: "https://github.com/upstream/widgets/pull/11",
      state: "CLOSED",
      mergedAt: null,
      headRefName: "feat-a",
      headRepositoryOwner: { login: "upstream" },
    });
    const openForkPr = batchPollPrNodeJson({
      number: 10,
      url: "https://github.com/upstream/widgets/pull/10",
      state: "OPEN",
      mergedAt: null,
      headRefName: "feat-a",
      headRepositoryOwner: { login: "forkowner" },
    });
    const pollPayload = () =>
      batchPollStatusJson({
        t0: batchPollRepositoryJson([closedUpstreamPr, openForkPr], {
          owner: { login: "upstream" },
        }),
      });
    const runner = createScriptedRunner([
      pollPayload(),
      batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }),
      pollPayload(),
      batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }),
      pollPayload(),
      batchPollStatusJson({ t0: batchPollChecksAliasJson([]) }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "upstream/widgets",
      resolveRepoRemoteOwners: async () => remoteOwners,
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
    expect(statuses.at(-1)).toMatchObject({ number: 11, state: "closed" });

    // An empty remote-owner read expires after 60s; the next batch tick reloads it automatically.
    remoteOwners = [{ host: "github.com", owner: "forkowner" }];
    now = EXPECTED_GITHUB_SLOW_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_SLOW_POLL_MS);
    await flushMicrotasks();
    expect(statuses.at(-1)).toMatchObject({ number: 10, state: "open" });

    // Invalidation also refreshes retained targets when remotes change again.
    remoteOwners = [];
    service.invalidate({ cwd: "/ws-a" });
    await flushMicrotasks();

    now += EXPECTED_GITHUB_SLOW_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_SLOW_POLL_MS);
    await flushMicrotasks();
    now += GITHUB_POLL_ALIGNMENT_MS;
    await vi.advanceTimersByTimeAsync(GITHUB_POLL_ALIGNMENT_MS);
    await flushMicrotasks();
    expect(statuses.at(-1)).toMatchObject({ number: 11, state: "closed" });

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("treats a missing pullRequests connection as a failed alias", async () => {
    let now = 0;
    const runner = createScriptedRunner([
      batchPollStatusJson({
        t0: { isFork: false, autoMergeAllowed: true },
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];
    const errors: unknown[] = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      onStatus: (status) => statuses.push(status),
      onError: (error) => errors.push(error),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(statuses).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(GitHubCommandError);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("treats a malformed checks connection as a failed alias", async () => {
    let now = 0;
    const runner = createScriptedRunner([
      batchPollStatusJson({
        t0: batchPollRepositoryJson([batchPollPrNodeJson({ state: "OPEN", mergedAt: null })]),
      }),
      batchPollStatusJson({ t0: { pullRequest: {} } }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];
    const errors: unknown[] = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      onStatus: (status) => statuses.push(status),
      onError: (error) => errors.push(error),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(statuses).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(GitHubCommandError);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("pauses a host until reset when a batch reaches the GraphQL reserve", async () => {
    let now = 0;
    const resetAt = new Date(EXPECTED_GITHUB_ERROR_BACKOFF_CAP_MS).toISOString();
    const runner = createScriptedRunner([
      batchPollStatusWithRateLimitJson({
        aliases: { t0: batchPollRepositoryJson([batchPollPrNodeJson()]) },
        limit: 5_000,
        remaining: 2_000,
        resetAt,
      }),
      batchPollStatusJson({ t0: batchPollRepositoryJson([]) }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const errors: unknown[] = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      onError: (error) => errors.push(error),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.args[3]).toContain("rateLimit");
    expect(errors).toHaveLength(1);

    now = EXPECTED_GITHUB_ERROR_BACKOFF_CAP_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_ERROR_BACKOFF_CAP_MS);
    await flushMicrotasks();
    expect(runner.calls).toHaveLength(1);

    now += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(runner.calls).toHaveLength(2);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("loads the reset time once when GitHub rejects a batch for rate limiting", async () => {
    let now = 0;
    const rateLimitError = Object.assign(new Error("gh exited 1"), {
      code: 1,
      stderr: "GraphQL: API rate limit already exceeded for user ID 123",
    });
    const runner = createScriptedRunner([
      { error: rateLimitError },
      JSON.stringify({ resources: { graphql: { remaining: 0, reset: 300 } } }),
      batchPollStatusJson({ t0: batchPollRepositoryJson([]) }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(runner.calls.map((call) => call.args.slice(0, 2))).toEqual([
      ["api", "graphql"],
      ["api", "rate_limit"],
    ]);

    now = EXPECTED_GITHUB_ERROR_BACKOFF_CAP_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_ERROR_BACKOFF_CAP_MS);
    await flushMicrotasks();
    expect(runner.calls).toHaveLength(2);

    now += 1_000;
    await vi.advanceTimersByTimeAsync(1_000);
    await flushMicrotasks();
    expect(runner.calls).toHaveLength(3);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("keeps refetching checks for a closed PR while its checks are still pending", async () => {
    let now = 0;
    const closedNode = batchPollPrNodeJson({
      number: 9,
      url: "https://github.com/acme/widgets/pull/9",
      state: "CLOSED",
      mergedAt: null,
      headRefName: "feat-a",
      headRefOid: "oid-closed",
    });
    const runner = createScriptedRunner([
      batchPollStatusJson({ t0: batchPollRepositoryJson([closedNode]) }),
      batchPollStatusJson({
        t0: batchPollChecksAliasJson([
          { __typename: "StatusContext", context: "ci", state: "PENDING" },
        ]),
      }),
      batchPollStatusJson({ t0: batchPollRepositoryJson([closedNode]) }),
      batchPollStatusJson({
        t0: batchPollChecksAliasJson([
          { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
        ]),
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      headSha: "oid-closed",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(2);
    expect(statuses).toEqual([expect.objectContaining({ number: 9, checksStatus: "pending" })]);

    // Pending checks are never frozen, so the next cycle re-runs the checks
    // query and observes the completed run.
    now = EXPECTED_GITHUB_FAST_POLL_MS;
    await vi.advanceTimersByTimeAsync(EXPECTED_GITHUB_FAST_POLL_MS);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(4);
    expect(statuses[1]).toEqual(expect.objectContaining({ number: 9, checksStatus: "success" }));

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("falls back to the per-target lookup when the batch candidate page is full", async () => {
    let now = 0;
    const crowdedNodes = Array.from({ length: 10 }, (_, index) =>
      batchPollPrNodeJson({
        number: 100 + index,
        url: `https://github.com/acme/widgets/pull/${100 + index}`,
        state: "OPEN",
        mergedAt: null,
        headRefName: "feat-a",
        headRepositoryOwner: { login: "stranger" },
      }),
    );
    const runner = createScriptedRunner([
      batchPollStatusJson({ t0: batchPollRepositoryJson(crowdedNodes) }),
      currentPullRequestJson({ headRefName: "feat-a" }),
      currentPullRequestGithubFactsJson(),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "feat-a",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    // Ten same-named fork PRs filled the page, so absence of a self-owned PR
    // is inconclusive and the target resolves through the legacy path.
    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(1);
    expect(statuses).toEqual([expect.objectContaining({ number: 42, state: "open" })]);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  it("ignores another fork owner's same-named branch in batched polls without an owner hint", async () => {
    let now = 0;
    const runner = createScriptedRunner([
      batchPollStatusJson({
        t0: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 900,
            url: "https://github.com/acme/widgets/pull/900",
            state: "OPEN",
            mergedAt: null,
            headRefName: "main",
            headRepositoryOwner: { login: "stranger" },
          }),
        ]),
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
      now: () => now,
    });
    const statuses: Array<CurrentPullRequestStatus | null> = [];

    const subscription = service.retainCurrentPullRequestStatusPoll?.({
      cwd: "/ws-a",
      headRef: "main",
      onStatus: (status) => statuses.push(status),
    });
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(runner.calls).toHaveLength(1);
    expect(statuses).toEqual([null]);

    subscription?.unsubscribe();
    service.dispose?.();
  });

  function createWorkspacePollBatchFixture(input: {
    steps: Parameters<typeof createScriptedRunner>[0];
    slugs: Record<string, string>;
    targets: Array<{ cwd: string; headRef: string; headSha?: string }>;
    ttlMs?: number;
  }) {
    let now = 0;
    const runner = createScriptedRunner(input.steps);
    const service = createGitHubService({
      ttlMs: input.ttlMs ?? 0,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async (cwd) => input.slugs[cwd] ?? null,
      now: () => now,
    });
    const results = input.targets.map((target) => {
      const statuses: Array<CurrentPullRequestStatus | null> = [];
      const errors: unknown[] = [];
      let resolveSettled: (() => void) | null = null;
      const onSettled = () => {
        const resolve = resolveSettled;
        resolveSettled = null;
        resolve?.();
      };
      const subscription = service.retainCurrentPullRequestStatusPoll?.({
        cwd: target.cwd,
        headRef: target.headRef,
        headSha: target.headSha,
        onStatus: (status) => {
          statuses.push(status);
          onSettled();
        },
        onError: (error) => {
          errors.push(error);
          onSettled();
        },
      });
      return {
        statuses,
        errors,
        subscription,
        waitForNext(): Promise<void> {
          return new Promise<void>((resolve) => {
            resolveSettled = resolve;
          });
        },
      };
    });

    return {
      runner,
      results,
      async runBatch(advanceMs = 0): Promise<void> {
        const nextEvents = results.map((result) => result.waitForNext());
        now += advanceMs;
        await vi.advanceTimersByTimeAsync(advanceMs);
        await Promise.all(nextEvents);
      },
      dispose(): void {
        for (const result of results) {
          result.subscription?.unsubscribe();
        }
        service.dispose?.();
      },
    };
  }

  it("polls a repository missing from a credentialed batch from its own checkout", async () => {
    const partialBody = batchPollStatusJson({
      t0: batchPollRepositoryJson([
        batchPollPrNodeJson({
          number: 41,
          url: "https://github.com/acme/widgets/pull/41",
          headRefName: "feat-a",
          headRefOid: "oid-a",
        }),
      ]),
      t1: null,
    });
    const fixture = createWorkspacePollBatchFixture({
      steps: [
        {
          error: Object.assign(new Error("gh exited 1"), {
            code: 1,
            stdout: partialBody,
            stderr: "GraphQL: Could not resolve to a Repository with the name 'other/repo'.",
          }),
        },
        batchPollStatusJson({
          t0: batchPollChecksAliasJson([
            { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
          ]),
        }),
        currentPullRequestJson({
          number: 77,
          url: "https://github.com/other/repo/pull/77",
          headRefName: "feat-b",
          headRefOid: "oid-b",
          state: "OPEN",
          mergedAt: null,
        }),
        currentPullRequestGithubFactsJson(),
      ],
      slugs: { "/ws-a": "acme/widgets", "/ws-b": "other/repo" },
      targets: [
        { cwd: "/ws-a", headRef: "feat-a", headSha: "oid-a" },
        { cwd: "/ws-b", headRef: "feat-b", headSha: "oid-b" },
      ],
    });
    try {
      await fixture.runBatch();

      const [resultA, resultB] = fixture.results;
      const errors = [...(resultA?.errors ?? []), ...(resultB?.errors ?? [])];
      expect(
        errors.map((error) => (error instanceof GitHubCommandError ? error.stderr : String(error))),
      ).toEqual([]);
      expect(resultA?.statuses).toEqual([
        expect.objectContaining({ number: 41, state: "merged", checksStatus: "success" }),
      ]);
      expect(resultB?.statuses).toEqual([
        expect.objectContaining({
          number: 77,
          state: "open",
          url: "https://github.com/other/repo/pull/77",
        }),
      ]);
      expect(fixture.runner.calls[0]?.cwd).toBe("/ws-a");
      expect(fixture.runner.calls[0]?.args[3]).toContain(
        'repository(owner: "other", name: "repo")',
      );
      expect(currentPullRequestStatusCalls(fixture.runner.calls)).toEqual([
        expect.objectContaining({ cwd: "/ws-b" }),
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it("does not re-poll a null repository alias when the batch already ran in that checkout", async () => {
    const fixture = createWorkspacePollBatchFixture({
      steps: [
        {
          error: Object.assign(new Error("gh exited 1"), {
            code: 1,
            stdout: batchPollStatusJson({ t0: null }),
            stderr: "GraphQL: Could not resolve to a Repository with the name 'acme/deleted'.",
          }),
        },
      ],
      slugs: { "/ws-a": "acme/deleted" },
      targets: [{ cwd: "/ws-a", headRef: "feat-a" }],
    });
    try {
      await fixture.runBatch();

      expect(fixture.runner.calls).toHaveLength(1);
      expect(currentPullRequestStatusCalls(fixture.runner.calls)).toHaveLength(0);
      expect(fixture.results[0]?.errors).toHaveLength(1);
      expect(fixture.results[0]?.errors[0]).toBeInstanceOf(GitHubCommandError);
    } finally {
      fixture.dispose();
    }
  });

  it("does not fan out individual polls on missing alias keys or global GraphQL errors", async () => {
    for (const batchStep of [
      batchPollStatusJson({}),
      {
        error: Object.assign(new Error("gh exited 1"), {
          code: 1,
          stdout: JSON.stringify({
            data: { t0: null, t1: null },
            errors: [{ message: "Something went wrong while executing your query." }],
          }),
          stderr: "GraphQL: Something went wrong while executing your query.",
        }),
      },
      {
        error: Object.assign(new Error("gh exited 1"), {
          code: 1,
          stdout: JSON.stringify({
            data: { t0: null, t1: null },
            errors: [{ path: [{}], message: "Malformed error path." }],
          }),
          stderr: "GraphQL: Malformed error path.",
        }),
      },
    ]) {
      const fixture = createWorkspacePollBatchFixture({
        steps: [batchStep],
        slugs: { "/ws-a": "acme/widgets", "/ws-b": "other/repo" },
        targets: [
          { cwd: "/ws-a", headRef: "feat-a" },
          { cwd: "/ws-b", headRef: "feat-b" },
        ],
      });
      try {
        await fixture.runBatch();

        expect(fixture.runner.calls).toHaveLength(1);
        expect(currentPullRequestStatusCalls(fixture.runner.calls)).toHaveLength(0);
        expect(fixture.results[0]?.errors).toHaveLength(1);
        expect(fixture.results[1]?.errors).toHaveLength(1);
      } finally {
        fixture.dispose();
      }
    }
  });

  it("keeps batched PR checks on the status batch checkout when the first entry has no PR", async () => {
    const fixture = createWorkspacePollBatchFixture({
      steps: [
        batchPollStatusJson({
          t0: batchPollRepositoryJson([]),
          t1: batchPollRepositoryJson([
            batchPollPrNodeJson({
              number: 10,
              url: "https://github.com/org-b/repo/pull/10",
              state: "OPEN",
              mergedAt: null,
              headRefName: "feat-b",
              headRefOid: "oid-b",
              headRepositoryOwner: { login: "org-b" },
            }),
          ]),
          t2: batchPollRepositoryJson([
            batchPollPrNodeJson({
              number: 20,
              url: "https://github.com/org-a/repo/pull/20",
              state: "OPEN",
              mergedAt: null,
              headRefName: "feat-c",
              headRefOid: "oid-c",
              headRepositoryOwner: { login: "org-a" },
            }),
          ]),
        }),
        batchPollStatusJson({
          t0: batchPollChecksAliasJson([
            { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
          ]),
          t1: batchPollChecksAliasJson([
            { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
          ]),
        }),
      ],
      slugs: {
        "/ws-a": "org-a/root",
        "/ws-b": "org-b/repo",
        "/ws-c": "org-a/repo",
      },
      targets: [
        { cwd: "/ws-a", headRef: "main" },
        { cwd: "/ws-b", headRef: "feat-b", headSha: "oid-b" },
        { cwd: "/ws-c", headRef: "feat-c", headSha: "oid-c" },
      ],
    });
    try {
      await fixture.runBatch();

      expect(fixture.runner.calls).toHaveLength(2);
      expect(fixture.runner.calls[0]?.cwd).toBe("/ws-a");
      expect(fixture.runner.calls[1]?.cwd).toBe("/ws-a");
      expect(fixture.results[1]?.statuses).toEqual([
        expect.objectContaining({ number: 10, state: "open", checksStatus: "success" }),
      ]);
      expect(fixture.results[2]?.statuses).toEqual([
        expect.objectContaining({ number: 20, state: "open", checksStatus: "success" }),
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it("re-polls an omitted repository on fast cadence even while its prior response cache TTL is warm", async () => {
    const firstPartialBody = batchPollStatusJson({
      t0: batchPollRepositoryJson([
        batchPollPrNodeJson({
          number: 41,
          url: "https://github.com/acme/widgets/pull/41",
          state: "OPEN",
          mergedAt: null,
          headRefName: "feat-a",
          headRefOid: "oid-a",
        }),
      ]),
      t1: null,
    });
    const secondPartialBody = batchPollStatusJson({
      t0: batchPollRepositoryJson([
        batchPollPrNodeJson({
          number: 41,
          url: "https://github.com/acme/widgets/pull/41",
          state: "MERGED",
          headRefName: "feat-a",
          headRefOid: "oid-a",
        }),
      ]),
      t1: null,
    });
    const fixture = createWorkspacePollBatchFixture({
      ttlMs: 30_000,
      steps: [
        {
          error: Object.assign(new Error("gh exited 1"), {
            code: 1,
            stdout: firstPartialBody,
            stderr: "GraphQL: Could not resolve to a Repository with the name 'other/repo'.",
          }),
        },
        batchPollStatusJson({
          t0: batchPollChecksAliasJson([
            { __typename: "StatusContext", context: "ci", state: "PENDING" },
          ]),
        }),
        currentPullRequestJson({
          number: 77,
          url: "https://github.com/other/repo/pull/77",
          headRefName: "feat-b",
          headRefOid: "oid-b",
          state: "OPEN",
          mergedAt: null,
          statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }],
        }),
        currentPullRequestGithubFactsJson(),
        {
          error: Object.assign(new Error("gh exited 1"), {
            code: 1,
            stdout: secondPartialBody,
            stderr: "GraphQL: Could not resolve to a Repository with the name 'other/repo'.",
          }),
        },
        batchPollStatusJson({
          t0: batchPollChecksAliasJson([
            { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
          ]),
        }),
        currentPullRequestJson({
          number: 77,
          url: "https://github.com/other/repo/pull/77",
          headRefName: "feat-b",
          headRefOid: "oid-b",
          state: "MERGED",
          statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "SUCCESS" }],
        }),
        currentPullRequestGithubFactsJson(),
      ],
      slugs: { "/ws-a": "acme/widgets", "/ws-b": "other/repo" },
      targets: [
        { cwd: "/ws-a", headRef: "feat-a", headSha: "oid-a" },
        { cwd: "/ws-b", headRef: "feat-b", headSha: "oid-b" },
      ],
    });
    try {
      await fixture.runBatch(0);
      await fixture.runBatch(EXPECTED_GITHUB_FAST_POLL_MS);

      expect(fixture.results[0]?.statuses.map((status) => status?.state)).toEqual([
        "open",
        "merged",
      ]);
      expect(fixture.results[1]?.statuses.map((status) => status?.state)).toEqual([
        "open",
        "merged",
      ]);
      expect(currentPullRequestStatusCalls(fixture.runner.calls)).toEqual([
        expect.objectContaining({ cwd: "/ws-b" }),
        expect.objectContaining({ cwd: "/ws-b" }),
      ]);
    } finally {
      fixture.dispose();
    }
  });

  it("recovers healthy aliases from a partially failed batch response", async () => {
    const partialBody = batchPollStatusJson({
      t0: batchPollRepositoryJson([
        batchPollPrNodeJson({
          number: 41,
          url: "https://github.com/acme/widgets/pull/41",
          headRefName: "feat-a",
          headRefOid: "oid-a",
        }),
      ]),
      t1: null,
    });
    const fixture = createWorkspacePollBatchFixture({
      steps: [
        {
          error: Object.assign(new Error("gh exited 1"), {
            code: 1,
            stdout: partialBody,
            stderr: "GraphQL: Could not resolve to a Repository",
          }),
        },
        batchPollStatusJson({
          t0: batchPollChecksAliasJson([
            { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
          ]),
        }),
        {
          error: new GitHubCommandError({
            args: ["pr", "view", "--json", CURRENT_PR_STATUS_FIELDS],
            cwd: "/ws-b",
            exitCode: 1,
            stderr: "GraphQL: Could not resolve to a Repository with the name 'acme/missing'.",
          }),
        },
      ],
      slugs: { "/ws-a": "acme/widgets", "/ws-b": "acme/missing" },
      targets: [
        { cwd: "/ws-a", headRef: "feat-a", headSha: "oid-a" },
        { cwd: "/ws-b", headRef: "feat-b" },
      ],
    });
    try {
      await fixture.runBatch();

      expect(fixture.runner.calls).toHaveLength(3);
      expect(fixture.runner.calls[2]).toEqual(
        expect.objectContaining({
          cwd: "/ws-b",
          args: expect.arrayContaining(["pr", "view"]),
        }),
      );
      expect(fixture.results[0]?.statuses).toEqual([
        expect.objectContaining({ number: 41, state: "merged", checksStatus: "success" }),
      ]);
      expect(fixture.results[1]?.errors).toHaveLength(1);
      expect(fixture.results[1]?.errors[0]).toBeInstanceOf(GitHubCommandError);
    } finally {
      fixture.dispose();
    }
  });

  it("fetches PR reviews and issue comments with one GraphQL call sorted chronologically", async () => {
    const runner = createRunner([pullRequestTimelineJson()]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({
      cwd: "/repo",
      args: [
        "api",
        "graphql",
        "-f",
        expect.stringContaining("query="),
        "-F",
        "owner=parentOwner",
        "-F",
        "name=parentRepo",
        "-F",
        "number=42",
      ],
    });
    expect(runner.calls[0]?.args[3]).toContain("reviews(first: 100)");
    expect(runner.calls[0]?.args[3]).toContain("comments(first: 100)");
    expect(runner.calls[0]?.args[3]).toContain("bodyHTML");
    expect(runner.calls[0]?.args[3]).toContain("avatarUrl");
    expect(runner.calls[0]?.args[3]).toContain("reviewThreads(first: 100)");
    expect(timeline).toEqual({
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
      truncated: false,
      error: null,
      items: [
        {
          kind: "review",
          id: "PRR_empty_commented",
          author: "unknown",
          authorUrl: null,
          avatarUrl: null,
          body: "",
          createdAt: Date.parse("2026-04-02T13:50:00Z"),
          url: "https://github.com/parentOwner/parentRepo/pull/42#pullrequestreview-2",
          reviewState: "commented",
        },
        {
          kind: "review",
          id: "PRR_approved",
          author: "reviewer",
          authorUrl: "https://github.com/reviewer",
          avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4",
          body: "Looks good to me.",
          createdAt: Date.parse("2026-04-02T13:52:14Z"),
          url: "https://github.com/parentOwner/parentRepo/pull/42#pullrequestreview-1",
          reviewState: "approved",
        },
        {
          kind: "comment",
          id: "IC_later",
          author: "commenter",
          authorUrl: "https://github.com/commenter",
          avatarUrl: "https://avatars.githubusercontent.com/u/2?v=4",
          body: "Can we add a regression test?",
          createdAt: Date.parse("2026-04-02T13:55:00Z"),
          url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-3",
        },
      ],
    });
  });

  it("rewrites GitHub attachment image URLs in timeline comments", async () => {
    const privateAttachmentUrl =
      "https://private-user-images.githubusercontent.com/123/asset.png?jwt=abc&expires=123";
    const runner = createRunner([
      pullRequestTimelineJson({
        reviews: {
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
        comments: {
          nodes: [
            {
              id: "IC_attachment",
              body: "Screenshot: ![bug](https://github.com/user-attachments/assets/raw-asset)",
              bodyHTML: `<p>Screenshot: <img alt="bug" src="${privateAttachmentUrl.replaceAll("&", "&amp;")}" /></p>`,
              url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-4",
              createdAt: "2026-04-02T13:56:00Z",
              author: null,
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.items).toHaveLength(1);
    expect(timeline.items[0]).toMatchObject({
      kind: "comment",
      id: "IC_attachment",
      body: `Screenshot: ![bug](${privateAttachmentUrl})`,
    });
  });

  it("rewrites GitHub attachment image URLs in review thread comments", async () => {
    const privateAttachmentUrl =
      "https://private-user-images.githubusercontent.com/123/thread.png?jwt=thread";
    const runner = createRunner([
      pullRequestTimelineJson({
        reviews: {
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
        comments: {
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
        reviewThreads: {
          nodes: [
            {
              id: "PRRT_attachment",
              path: "packages/app/src/git/pull-request-panel/data.ts",
              line: 24,
              startLine: 20,
              isResolved: false,
              isOutdated: false,
              comments: {
                nodes: [
                  {
                    id: "PRRC_attachment",
                    body: '<img src="https://github.com/user-attachments/assets/thread-asset" alt="thread" />',
                    bodyHTML: `<p><img alt="thread" src="${privateAttachmentUrl}" /></p>`,
                    url: "https://github.com/parentOwner/parentRepo/pull/42#discussion_r2",
                    createdAt: "2026-04-02T13:51:00Z",
                    author: null,
                    pullRequestReview: { id: "PRR_empty_commented" },
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.items).toHaveLength(1);
    expect(timeline.items[0]).toMatchObject({
      kind: "comment",
      id: "PRRC_attachment",
      body: `<img src="${privateAttachmentUrl}" alt="thread" />`,
    });
  });

  it("leaves external badge images unchanged", async () => {
    const runner = createRunner([
      pullRequestTimelineJson({
        reviews: {
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
        comments: {
          nodes: [
            {
              id: "IC_badge",
              body: "![build](https://img.shields.io/github/actions/workflow/status/getpaseo/paseo/ci.yml)",
              bodyHTML:
                '<p><img alt="build" src="https://camo.githubusercontent.com/badge-signature" /></p>',
              url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-5",
              createdAt: "2026-04-02T13:57:00Z",
              author: null,
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.items[0]).toMatchObject({
      kind: "comment",
      id: "IC_badge",
      body: "![build](https://img.shields.io/github/actions/workflow/status/getpaseo/paseo/ci.yml)",
    });
  });

  it("leaves GitHub attachment image URLs unchanged when rendered images do not match", async () => {
    const body = "![bug](https://github.com/user-attachments/assets/raw-asset)";
    const runner = createRunner([
      pullRequestTimelineJson({
        reviews: {
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
        comments: {
          nodes: [
            {
              id: "IC_mismatch",
              body,
              bodyHTML: "<p>No rendered image.</p>",
              url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-6",
              createdAt: "2026-04-02T13:58:00Z",
              author: null,
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.items[0]).toMatchObject({
      kind: "comment",
      id: "IC_mismatch",
      body,
    });
  });

  it("maps inline review thread comments as chronological PR timeline comments with location", async () => {
    const runner = createRunner([
      pullRequestTimelineJson({
        reviewThreads: {
          nodes: [
            {
              id: "PRRT_1",
              path: "packages/app/src/git/pull-request-panel/data.ts",
              line: 24,
              startLine: 20,
              isResolved: true,
              isOutdated: false,
              comments: {
                nodes: [
                  {
                    id: "PRRC_1",
                    body: "This should include line context.",
                    bodyHTML: "<p>This should include line context.</p>",
                    url: "https://github.com/parentOwner/parentRepo/pull/42#discussion_r1",
                    createdAt: "2026-04-02T13:51:00Z",
                    author: {
                      login: "inline-reviewer",
                      url: "https://github.com/inline-reviewer",
                      avatarUrl: "https://avatars.githubusercontent.com/u/3?v=4",
                    },
                    pullRequestReview: { id: "PRR_empty_commented" },
                  },
                ],
                pageInfo: { hasNextPage: true },
              },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.truncated).toBe(true);
    expect(timeline.items.map((item) => item.id)).toEqual([
      "PRR_empty_commented",
      "PRRC_1",
      "PRR_approved",
      "IC_later",
    ]);
    expect(timeline.items[1]).toEqual({
      kind: "comment",
      id: "PRRC_1",
      author: "inline-reviewer",
      authorUrl: "https://github.com/inline-reviewer",
      avatarUrl: "https://avatars.githubusercontent.com/u/3?v=4",
      body: "This should include line context.",
      createdAt: Date.parse("2026-04-02T13:51:00Z"),
      url: "https://github.com/parentOwner/parentRepo/pull/42#discussion_r1",
      reviewId: "PRR_empty_commented",
      location: {
        path: "packages/app/src/git/pull-request-panel/data.ts",
        line: 24,
        startLine: 20,
        threadId: "PRRT_1",
        isResolved: true,
        isOutdated: false,
      },
    });
    expect(runner.calls[0]?.args[3]).toContain("pullRequestReview");
  });

  it("keeps inline review thread comments once when they also appear in PR comments", async () => {
    const runner = createRunner([
      pullRequestTimelineJson({
        comments: {
          nodes: [
            {
              id: "PRRC_1",
              body: "This should include line context.",
              url: "https://github.com/parentOwner/parentRepo/pull/42#discussion_r1",
              createdAt: "2026-04-02T13:51:00Z",
              author: {
                login: "inline-reviewer",
                url: "https://github.com/inline-reviewer",
                avatarUrl: "https://avatars.githubusercontent.com/u/3?v=4",
              },
            },
            {
              id: "IC_later",
              body: "Can we add a regression test?",
              url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-3",
              createdAt: "2026-04-02T13:55:00Z",
              author: {
                login: "commenter",
                url: "https://github.com/commenter",
                avatarUrl: "https://avatars.githubusercontent.com/u/2?v=4",
              },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
        reviewThreads: {
          nodes: [
            {
              id: "PRRT_1",
              path: "packages/app/src/git/pull-request-panel/data.ts",
              line: 24,
              startLine: 20,
              isResolved: false,
              isOutdated: false,
              comments: {
                nodes: [
                  {
                    id: "PRRC_1",
                    body: "This should include line context.",
                    url: "https://github.com/parentOwner/parentRepo/pull/42#discussion_r1",
                    createdAt: "2026-04-02T13:51:00Z",
                    author: {
                      login: "inline-reviewer",
                      url: "https://github.com/inline-reviewer",
                      avatarUrl: "https://avatars.githubusercontent.com/u/3?v=4",
                    },
                    pullRequestReview: { id: "PRR_empty_commented" },
                  },
                ],
                pageInfo: { hasNextPage: false },
              },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.items.map((item) => item.id)).toEqual([
      "PRR_empty_commented",
      "PRRC_1",
      "PRR_approved",
      "IC_later",
    ]);
    expect(timeline.items[1]).toMatchObject({
      id: "PRRC_1",
      reviewId: "PRR_empty_commented",
      location: {
        path: "packages/app/src/git/pull-request-panel/data.ts",
        line: 24,
        startLine: 20,
        threadId: "PRRT_1",
      },
    });
  });

  it("uses the passed parent repository identity for fork PR timelines", async () => {
    const runner = createRunner([pullRequestTimelineJson()]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await service.getPullRequestTimeline({
      cwd: "/local/fork",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(runner.calls[0]?.args).toEqual([
      "api",
      "graphql",
      "-f",
      expect.stringContaining("repository(owner: $owner, name: $name)"),
      "-F",
      "owner=parentOwner",
      "-F",
      "name=parentRepo",
      "-F",
      "number=42",
    ]);
  });

  it("marks PR timeline results truncated when reviews or comments hit the pagination cap", async () => {
    const runner = createRunner([
      pullRequestTimelineJson({
        reviews: {
          nodes: [],
          pageInfo: { hasNextPage: true },
        },
        comments: {
          nodes: [],
          pageInfo: { hasNextPage: false },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline).toMatchObject({
      items: [],
      truncated: true,
      error: null,
    });
  });

  it("maps PR timeline GraphQL access failures to typed internal errors", async () => {
    const runner = createScriptedRunner([
      {
        error: new GitHubCommandError({
          args: ["api", "graphql"],
          cwd: "/repo",
          exitCode: 1,
          stderr: "GraphQL: Resource not accessible by integration",
        }),
      },
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline).toEqual({
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
      items: [],
      truncated: false,
      error: {
        kind: "forbidden",
        message: "GraphQL: Resource not accessible by integration",
      },
    });
  });

  it("maps PR timeline missing PR failures to typed internal errors", async () => {
    const runner = createScriptedRunner([
      {
        error: new GitHubCommandError({
          args: ["api", "graphql"],
          cwd: "/repo",
          exitCode: 1,
          stderr: "GraphQL: Could not resolve to a PullRequest",
        }),
      },
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 404,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.error).toEqual({
      kind: "not_found",
      message: "GraphQL: Could not resolve to a PullRequest",
    });
  });

  it("does not classify unrelated not found failures as missing PR timeline errors", async () => {
    const runner = createScriptedRunner([
      {
        error: new GitHubCommandError({
          args: ["api", "graphql"],
          cwd: "/repo",
          exitCode: 1,
          stderr: "fatal: remote not found",
        }),
      },
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.error).toEqual({
      kind: "unknown",
      message: "fatal: remote not found",
    });
  });

  it("maps a missing gh binary during PR timeline fetch to an unknown timeline error", async () => {
    const runner = createRunner([]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => null,
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(runner.calls).toHaveLength(0);
    expect(timeline.error).toEqual({
      kind: "unknown",
      message: "GitHub CLI (gh) is not installed or not in PATH",
    });
  });

  it("maps PR timeline authentication failures to forbidden timeline errors", async () => {
    const runner = createScriptedRunner([
      {
        error: new GitHubCommandError({
          args: ["api", "graphql"],
          cwd: "/repo",
          exitCode: 1,
          stderr: "To authenticate, run: gh auth login",
        }),
      },
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.error).toEqual({
      kind: "forbidden",
      message: "To authenticate, run: gh auth login",
    });
  });

  it("maps PR timeline rate limits to unknown timeline errors", async () => {
    const runner = createScriptedRunner([
      {
        error: new GitHubCommandError({
          args: ["api", "graphql"],
          cwd: "/repo",
          exitCode: 1,
          stderr: "GraphQL: API rate limit exceeded for user ID 123",
        }),
      },
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.error).toEqual({
      kind: "unknown",
      message: "GraphQL: API rate limit exceeded for user ID 123",
    });
  });

  it("maps PR timeline network timeouts to unknown timeline errors with runner details", async () => {
    const runner = createScriptedRunner([
      {
        error: Object.assign(new Error("request timed out after 10000ms"), {
          code: "ETIMEDOUT",
        }),
      },
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.error).toEqual({
      kind: "unknown",
      message: "request timed out after 10000ms",
    });
  });

  it("maps PR timeline JSON parse failures to unknown timeline errors", async () => {
    const runner = createRunner(["{"]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });

    expect(timeline.error).toMatchObject({
      kind: "unknown",
    });
    expect(timeline.error?.message).toContain("JSON");
  });

  it("caches PR timelines by cwd and PR number until invalidated", async () => {
    const runner = createRunner([
      pullRequestTimelineJson({
        comments: {
          nodes: [
            {
              id: "IC_first",
              body: "First cached result",
              url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-1",
              createdAt: "2026-04-02T13:55:00Z",
              author: { login: "commenter", url: "https://github.com/commenter" },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
      pullRequestTimelineJson({
        comments: {
          nodes: [
            {
              id: "IC_refreshed",
              body: "Refreshed result",
              url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-2",
              createdAt: "2026-04-02T13:56:00Z",
              author: { login: "commenter", url: "https://github.com/commenter" },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    ]);
    const service = createGitHubService({
      ttlMs: 1_000,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });
    const request = {
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    };

    const first = await service.getPullRequestTimeline(request);
    const second = await service.getPullRequestTimeline(request);
    service.invalidate({ cwd: "/repo" });
    const refreshed = await service.getPullRequestTimeline(request);

    expect(first.items.at(-1)?.body).toBe("First cached result");
    expect(second.items.at(-1)?.body).toBe("First cached result");
    expect(refreshed.items.at(-1)?.body).toBe("Refreshed result");
    expect(runner.calls).toHaveLength(2);
  });

  it("does not cache a PR timeline result that resolves after cwd invalidation", async () => {
    const runner = createDeferredRunner();
    const service = createGitHubService({
      ttlMs: 1_000,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      now: () => 100,
    });
    const request = {
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    };

    const staleRequest = service.getPullRequestTimeline(request);
    await flushMicrotasks();
    expect(runner.calls).toHaveLength(1);

    service.invalidate({ cwd: "/repo" });
    runner.resolveNext(
      pullRequestTimelineJson({
        comments: {
          nodes: [
            {
              id: "IC_stale",
              body: "Stale pre-invalidation result",
              url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-1",
              createdAt: "2026-04-02T13:55:00Z",
              author: { login: "commenter", url: "https://github.com/commenter" },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    );
    const stale = await staleRequest;
    expect(stale.items.at(-1)?.body).toBe("Stale pre-invalidation result");

    const freshRequest = service.getPullRequestTimeline(request);
    await flushMicrotasks();
    expect(runner.calls).toHaveLength(2);
    runner.resolveNext(
      pullRequestTimelineJson({
        comments: {
          nodes: [
            {
              id: "IC_fresh",
              body: "Fresh post-invalidation result",
              url: "https://github.com/parentOwner/parentRepo/pull/42#issuecomment-2",
              createdAt: "2026-04-02T13:56:00Z",
              author: { login: "commenter", url: "https://github.com/commenter" },
            },
          ],
          pageInfo: { hasNextPage: false },
        },
      }),
    );

    const fresh = await freshRequest;
    expect(fresh.items.at(-1)?.body).toBe("Fresh post-invalidation result");
    expect(runner.calls).toHaveLength(2);
  });

  it("requests and surfaces current PR number, draft state, workflow names, and formatted check durations", async () => {
    const runner = createRunner([
      JSON.stringify({
        number: 42,
        url: "https://github.com/acme/repo/pull/42",
        title: "Wire real PR pane data",
        state: "OPEN",
        isDraft: true,
        baseRefName: "main",
        headRefName: "feature/pr-pane",
        mergedAt: null,
        reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            databaseId: 12345,
            completedAt: "2026-04-02T13:52:14Z",
            conclusion: "SUCCESS",
            detailsUrl: "https://github.com/acme/repo/actions/runs/123",
            name: "server-tests",
            startedAt: "2026-04-02T13:50:00Z",
            status: "COMPLETED",
            workflowName: "Server CI",
            checkSuite: {
              workflowRun: {
                databaseId: 123,
              },
            },
          },
          {
            __typename: "StatusContext",
            context: "deploy/preview",
            state: "SUCCESS",
            targetUrl: "https://github.com/acme/repo/status/preview",
            createdAt: "2026-04-02T13:51:00Z",
          },
        ],
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/pr-pane",
    });

    expect(runner.calls[0]?.args).toEqual(["pr", "view", "--json", CURRENT_PR_STATUS_FIELDS]);
    expect(status).toEqual({
      number: 42,
      repoOwner: "acme",
      repoName: "repo",
      url: "https://github.com/acme/repo/pull/42",
      title: "Wire real PR pane data",
      state: "open",
      baseRefName: "main",
      headRefName: "feature/pr-pane",
      isMerged: false,
      isDraft: true,
      mergeable: "UNKNOWN",
      checks: [
        {
          name: "server-tests",
          status: "success",
          url: "https://github.com/acme/repo/actions/runs/123",
          workflow: "Server CI",
          duration: "2m 14s",
          checkRunId: 12345,
          workflowRunId: 123,
        },
        {
          name: "deploy/preview",
          status: "success",
          url: "https://github.com/acme/repo/status/preview",
        },
      ],
      checksStatus: "success",
      reviewDecision: "pending",
    });
  });

  it("keeps check details and other job logs when one failed job log is unavailable", async () => {
    const repoPath = "repos/acme/repo";
    const failedJob = { status: "completed", conclusion: "failure" };
    const responses = new Map<string, unknown>([
      [`${repoPath}/check-runs/12`, { id: 12, name: "CI", ...failedJob }],
      [
        `${repoPath}/check-runs/12/annotations?per_page=20`,
        [{ path: "src/index.ts", message: "Type error" }],
      ],
      [
        `${repoPath}/actions/runs/34/jobs?per_page=100`,
        {
          jobs: [
            { id: 56, name: "typecheck", ...failedJob },
            { id: 57, name: "lint", ...failedJob },
          ],
        },
      ],
    ]);
    const service = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      runner: async (args) => {
        const endpoint = args[1];
        if (endpoint === `${repoPath}/actions/jobs/56/logs`) {
          throw new GitHubCommandError({
            args,
            cwd: "/repo",
            exitCode: 1,
            stderr: "the response contains terminal escape sequences",
          });
        }
        if (endpoint === `${repoPath}/actions/jobs/57/logs`) {
          return { stdout: "Lint failed", stderr: "" };
        }
        return { stdout: JSON.stringify(responses.get(endpoint)), stderr: "" };
      },
    });

    const details = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "acme",
      repoName: "repo",
      checkRunId: 12,
      workflowRunId: 34,
    });

    expect(details.annotations).toEqual([
      expect.objectContaining({ path: "src/index.ts", message: "Type error" }),
    ]);
    expect(details.failedJobs).toMatchObject([
      { jobId: 56, name: "typecheck", conclusion: "failure" },
      { jobId: 57, name: "lint", conclusion: "failure", logTail: "Lint failed" },
    ]);
    expect(details.failedJobs[0]?.logTail).toBeUndefined();
  });

  it("fetches GitHub check details with capped failed job log tails and reuses cached logs", async () => {
    const longLog = Array.from({ length: 220 }, (_, index) => `line ${index + 1}`).join("\n");
    const runner = createRunner([
      JSON.stringify({
        id: 12345,
        name: "server-tests",
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/acme/repo/actions/runs/456/job/789",
        details_url: "https://github.com/acme/repo/actions/runs/456/job/789",
        output: {
          title: "Tests failed",
          summary: "1 failure",
          text: "Assertion failed",
        },
        check_suite: {
          workflow_run: {
            id: 456,
          },
        },
      }),
      JSON.stringify([
        {
          path: "packages/server/src/index.ts",
          start_line: 10,
          end_line: 12,
          annotation_level: "failure",
          message: "Expected true",
          title: "server test failed",
          raw_details: "stack trace",
        },
      ]),
      JSON.stringify({
        jobs: [
          {
            id: 789,
            name: "test",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/acme/repo/actions/runs/456/job/789",
            completed_at: "2026-04-02T13:52:14Z",
          },
          {
            id: 790,
            name: "lint",
            status: "completed",
            conclusion: "success",
            html_url: "https://github.com/acme/repo/actions/runs/456/job/790",
            completed_at: "2026-04-02T13:52:15Z",
          },
        ],
      }),
      longLog,
      JSON.stringify({
        id: 12345,
        name: "server-tests",
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/acme/repo/actions/runs/456/job/789",
        check_suite: { workflow_run: { id: 456 } },
      }),
      JSON.stringify([]),
      JSON.stringify({
        jobs: [
          {
            id: 789,
            name: "test",
            status: "completed",
            conclusion: "failure",
            html_url: "https://github.com/acme/repo/actions/runs/456/job/789",
            completed_at: "2026-04-02T13:52:14Z",
          },
        ],
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const first = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "acme",
      repoName: "repo",
      checkRunId: 12345,
    });
    const second = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "acme",
      repoName: "repo",
      checkRunId: 12345,
      force: true,
      reason: "verify-log-cache",
    });

    expect(first).toEqual({
      checkRunId: 12345,
      workflowRunId: 456,
      name: "server-tests",
      status: "completed",
      conclusion: "failure",
      url: "https://github.com/acme/repo/actions/runs/456/job/789",
      detailsUrl: "https://github.com/acme/repo/actions/runs/456/job/789",
      output: {
        title: "Tests failed",
        summary: "1 failure",
        text: "Assertion failed",
      },
      annotations: [
        {
          path: "packages/server/src/index.ts",
          startLine: 10,
          endLine: 12,
          annotationLevel: "failure",
          message: "Expected true",
          title: "server test failed",
          rawDetails: "stack trace",
        },
      ],
      failedJobs: [
        {
          jobId: 789,
          name: "test",
          status: "completed",
          conclusion: "failure",
          url: "https://github.com/acme/repo/actions/runs/456/job/789",
          logTail: Array.from({ length: 200 }, (_, index) => `line ${index + 21}`).join("\n"),
          logTruncated: true,
        },
      ],
      truncated: true,
    });
    expect(second.failedJobs[0]?.logTail).toBe(first.failedJobs[0]?.logTail);
    expect(runner.calls.map((call) => call.args)).toEqual([
      ["api", "repos/acme/repo/check-runs/12345"],
      ["api", "repos/acme/repo/check-runs/12345/annotations?per_page=20"],
      ["api", "repos/acme/repo/actions/runs/456/jobs?per_page=100"],
      ["api", "repos/acme/repo/actions/jobs/789/logs"],
      ["api", "repos/acme/repo/check-runs/12345"],
      ["api", "repos/acme/repo/check-runs/12345/annotations?per_page=20"],
      ["api", "repos/acme/repo/actions/runs/456/jobs?per_page=100"],
    ]);
  });

  it("caps failed check jobs at five and caps each log tail to 16 KiB", async () => {
    const oversizedLog = "x".repeat(20 * 1024);
    const failedJobs = Array.from({ length: 6 }, (_, index) => ({
      id: 800 + index,
      name: `failed-${index + 1}`,
      status: "completed",
      conclusion: "failure",
      html_url: `https://github.com/acme/repo/actions/runs/456/job/${800 + index}`,
      completed_at: `2026-04-02T13:52:${10 + index}Z`,
    }));
    const runner = createRunner([
      JSON.stringify({
        id: 12345,
        name: "server-tests",
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/acme/repo/actions/runs/456/job/789",
        check_suite: { workflow_run: { id: 456 } },
      }),
      JSON.stringify([]),
      JSON.stringify({ jobs: failedJobs }),
      oversizedLog,
      oversizedLog,
      oversizedLog,
      oversizedLog,
      oversizedLog,
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const details = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "acme",
      repoName: "repo",
      checkRunId: 12345,
    });

    expect(details.failedJobs.map((job) => job.jobId)).toEqual([800, 801, 802, 803, 804]);
    expect(details.failedJobs.map((job) => job.logTruncated)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(details.failedJobs.map((job) => Buffer.byteLength(job.logTail ?? "", "utf8"))).toEqual([
      16 * 1024,
      16 * 1024,
      16 * 1024,
      16 * 1024,
      16 * 1024,
    ]);
    expect(runner.calls.map((call) => call.args)).toEqual([
      ["api", "repos/acme/repo/check-runs/12345"],
      ["api", "repos/acme/repo/check-runs/12345/annotations?per_page=20"],
      ["api", "repos/acme/repo/actions/runs/456/jobs?per_page=100"],
      ["api", "repos/acme/repo/actions/jobs/800/logs"],
      ["api", "repos/acme/repo/actions/jobs/801/logs"],
      ["api", "repos/acme/repo/actions/jobs/802/logs"],
      ["api", "repos/acme/repo/actions/jobs/803/logs"],
      ["api", "repos/acme/repo/actions/jobs/804/logs"],
    ]);
    expect(details.truncated).toBe(true);
  });

  it("marks check details truncated when annotations hit the page cap", async () => {
    const annotations = Array.from({ length: 20 }, (_, index) => ({
      path: `packages/server/src/file-${index}.ts`,
      start_line: index + 1,
      annotation_level: "failure",
      message: `Failure ${index + 1}`,
    }));
    const runner = createRunner([
      JSON.stringify({
        id: 12345,
        name: "server-tests",
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/acme/repo/actions/runs/456/job/789",
        check_suite: { workflow_run: { id: 456 } },
      }),
      JSON.stringify(annotations),
      JSON.stringify({ jobs: [] }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const details = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "acme",
      repoName: "repo",
      checkRunId: 12345,
    });

    expect(details.annotations).toHaveLength(20);
    expect(details.truncated).toBe(true);
  });

  it("marks check details truncated when workflow jobs hit the page cap", async () => {
    const jobs = Array.from({ length: 100 }, (_, index) => ({
      id: 900 + index,
      name: `job-${index + 1}`,
      status: "completed",
      conclusion: "success",
      html_url: `https://github.com/acme/repo/actions/runs/456/job/${900 + index}`,
      completed_at: `2026-04-02T13:52:${String(index % 60).padStart(2, "0")}Z`,
    }));
    const runner = createRunner([
      JSON.stringify({
        id: 12345,
        name: "server-tests",
        status: "completed",
        conclusion: "failure",
        html_url: "https://github.com/acme/repo/actions/runs/456/job/789",
        check_suite: { workflow_run: { id: 456 } },
      }),
      JSON.stringify([]),
      JSON.stringify({ jobs }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const details = await service.getCheckDetails({
      cwd: "/repo",
      repoOwner: "acme",
      repoName: "repo",
      checkRunId: 12345,
    });

    expect(details.failedJobs).toEqual([]);
    expect(details.truncated).toBe(true);
  });

  it("retries current PR view without statusCheckRollup when token permissions are insufficient", async () => {
    const runner = createScriptedRunner([
      {
        error: statusCheckRollupPermissionError(["pr", "view", "--json", CURRENT_PR_STATUS_FIELDS]),
      },
      currentPullRequestJson({
        headRefName: "feature/pr-pane",
        reviewDecision: "APPROVED",
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/pr-pane",
    });

    expect(runner.calls.slice(0, 2).map((call) => call.args)).toEqual([
      ["pr", "view", "--json", CURRENT_PR_STATUS_FIELDS],
      ["pr", "view", "--json", CURRENT_PR_STATUS_BASE_FIELDS],
    ]);
    expect(status).toMatchObject({
      title: "Fork PR",
      headRefName: "feature/pr-pane",
      checks: [],
      checksStatus: "none",
      reviewDecision: "approved",
    });
  });

  it("defaults unexpected PR mergeability values to unknown", async () => {
    const runner = createRunner([
      currentPullRequestJson({
        mergeable: "",
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
    });

    expect(status?.mergeable).toBe("UNKNOWN");
  });

  it("keeps an open PR when its remote head SHA differs from the checkout HEAD", async () => {
    const runner = createRunner([
      currentPullRequestJson({
        headRefOid: "1111111111111111111111111111111111111111",
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headSha: "2222222222222222222222222222222222222222",
    });

    expect(status).toMatchObject({ number: 42, state: "open" });
  });

  it("loads GitHub merge, auto-merge, permission, policy, and queue facts for PR 993 shape", async () => {
    const runner = createScriptedRunner([
      currentPullRequestJson({
        number: 993,
        url: "https://github.com/getpaseo/paseo/pull/993",
        title: "Auto-merge UX",
        headRefName: "github-pr-auto-merge-ux",
        mergeable: "MERGEABLE",
        reviewDecision: "APPROVED",
        statusCheckRollup: [
          {
            __typename: "CheckRun",
            name: "server tests",
            workflowName: "CI",
            status: "IN_PROGRESS",
            conclusion: null,
            detailsUrl: "https://github.com/getpaseo/paseo/actions/runs/993",
          },
        ],
      }),
      currentPullRequestGithubFactsJson(),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "github-pr-auto-merge-ux",
    });

    expect(runner.calls.map((call) => call.args[0])).toEqual(["pr", "api"]);
    expect(status).toMatchObject({
      number: 993,
      mergeable: "MERGEABLE",
      checks: [
        {
          name: "server tests",
          status: "pending",
          url: "https://github.com/getpaseo/paseo/actions/runs/993",
          workflow: "CI",
        },
      ],
      checksStatus: "pending",
      forgeSpecific: {
        forge: "github",
        mergeStateStatus: "BLOCKED",
        autoMergeRequest: null,
        viewerCanEnableAutoMerge: true,
        viewerCanDisableAutoMerge: false,
        viewerCanMergeAsAdmin: false,
        viewerCanUpdateBranch: true,
        repository: {
          autoMergeAllowed: true,
          mergeCommitAllowed: false,
          squashMergeAllowed: true,
          rebaseMergeAllowed: false,
          viewerDefaultMergeMethod: "SQUASH",
        },
        isMergeQueueEnabled: false,
        isInMergeQueue: false,
      },
    });
  });

  it.each([
    ["main", "CLOSED"],
    ["master", "MERGED"],
  ])("hides a %s PR on the default branch in a direct read (state %s)", async (headRef, state) => {
    const historical = currentPullRequestJson({
      headRefName: headRef,
      headRepositoryOwner: { login: "acme" },
      state,
    });
    const runner = createScriptedRunner([
      historical,
      JSON.stringify({ owner: { login: "acme" }, defaultBranchRef: { name: headRef } }),
      JSON.stringify([JSON.parse(historical)]),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });

    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef }),
    ).resolves.toBeNull();
  });

  it("keeps a merged PR when headRefOid matches the checkout HEAD", async () => {
    const headSha = "2222222222222222222222222222222222222222";
    const runner = createRunner([
      currentPullRequestJson({
        state: "MERGED",
        mergedAt: "2026-07-17T12:00:00Z",
        headRefOid: headSha,
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headSha,
    });

    expect(status?.number).toBe(42);
    expect(status?.state).toBe("merged");
  });

  it("keeps a merged PR when its remote head advances beyond the checkout", async () => {
    const stale = currentPullRequestJson({
      headRepositoryOwner: { login: "parentOwner" },
      state: "MERGED",
      mergedAt: "2026-07-17T12:00:00Z",
      headRefOid: "1111111111111111111111111111111111111111",
    });
    const runner = createScriptedRunner([
      stale,
      JSON.stringify({ owner: { login: "parentOwner" }, name: "parentRepo", parent: null }),
      JSON.stringify([JSON.parse(stale)]),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/fork",
        headSha: "2222222222222222222222222222222222222222",
      }),
    ).resolves.toMatchObject({ state: "merged" });
    expect(runner.calls.some((call) => call.args[0] === "pr" && call.args[1] === "list")).toBe(
      true,
    );
  });

  it("prefers an exact terminal head and otherwise the most recently updated terminal PR", async () => {
    const owner = { login: "forkOwner" };
    const terminal = ({
      number,
      headRefOid,
      updatedAt,
      state,
    }: {
      number: number;
      headRefOid: string;
      updatedAt: string;
      state: string;
    }) =>
      JSON.parse(
        currentPullRequestJson({
          number,
          headRefOid,
          updatedAt,
          state,
          mergedAt: state === "MERGED" ? updatedAt : null,
          headRepositoryOwner: owner,
        }),
      );
    const older = terminal({
      number: 41,
      headRefOid: "old",
      updatedAt: "2026-07-01T00:00:00Z",
      state: "MERGED",
    });
    const newer = terminal({
      number: 42,
      headRefOid: "new",
      updatedAt: "2026-07-02T00:00:00Z",
      state: "CLOSED",
    });
    for (const [headSha, expected] of [
      ["old", 41],
      ["other", 42],
    ] as const) {
      const runner = createScriptedRunner([JSON.stringify(older), JSON.stringify([older, newer])]);
      const service = createGitHubService({
        runner: runner.runner,
        resolveGhPath: async () => "/usr/bin/gh",
      });
      const status = await service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/fork",
        headRepositoryOwner: "forkOwner",
        headSha,
      });
      expect(status?.number).toBe(expected);
    }
  });

  it("prefers an exact merged PR over a closed draft", async () => {
    const owner = { login: "forkOwner" };
    const closedDraft = JSON.parse(
      currentPullRequestJson({
        number: 1,
        state: "CLOSED",
        isDraft: true,
        headRefOid: "old",
        updatedAt: "2026-07-01T00:00:00Z",
        headRepositoryOwner: owner,
      }),
    );
    const merged = JSON.parse(
      currentPullRequestJson({
        number: 2,
        state: "MERGED",
        mergedAt: "2026-07-02T00:00:00Z",
        headRefOid: "exact",
        updatedAt: "2026-07-02T00:00:00Z",
        headRepositoryOwner: owner,
      }),
    );
    const runner = createScriptedRunner([
      JSON.stringify(closedDraft),
      JSON.stringify([closedDraft, merged]),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });
    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headRepositoryOwner: "forkOwner",
      headSha: "exact",
    });
    expect(status).toMatchObject({ number: 2, state: "merged" });
  });

  it("prefers an open PR over an exact-SHA merged PR for the same head", async () => {
    const checkoutSha = "2222222222222222222222222222222222222222";
    const owner = { login: "forkOwner" };
    const staleView = currentPullRequestJson({
      state: "MERGED",
      mergedAt: "2026-07-15T12:00:00Z",
      headRefOid: "0000000000000000000000000000000000000000",
      headRepositoryOwner: owner,
    });
    const open = JSON.parse(
      currentPullRequestJson({
        number: 43,
        state: "OPEN",
        headRefOid: "3333333333333333333333333333333333333333",
        headRepositoryOwner: owner,
      }),
    );
    const exactMerged = JSON.parse(
      currentPullRequestJson({
        number: 42,
        state: "MERGED",
        mergedAt: "2026-07-16T12:00:00Z",
        headRefOid: checkoutSha,
        headRepositoryOwner: owner,
      }),
    );
    const runner = createScriptedRunner([staleView, JSON.stringify([exactMerged, open])]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headSha: checkoutSha,
      headRepositoryOwner: "forkOwner",
    });

    expect(status).toMatchObject({ number: 43, state: "open" });
  });

  it("keeps a merged PR targeting the fork itself", async () => {
    const runner = createScriptedRunner([
      currentPullRequestJson({
        number: 7,
        url: "https://github.com/alice/app/pull/7",
        state: "MERGED",
        mergedAt: "2026-07-17T12:00:00Z",
        headRefOid: "checkout-head",
        headRepositoryOwner: { login: "alice" },
      }),
      JSON.stringify({
        owner: { login: "alice" },
        name: "app",
        parent: { owner: { login: "acme" }, name: "app" },
      }),
      "[]",
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });
    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headSha: "checkout-head",
    });
    expect(status).toMatchObject({ number: 7, repoOwner: "alice", state: "merged" });
  });

  it("compares the fork's terminal PR against parent PRs by state, head and update time", async () => {
    const local = JSON.parse(
      currentPullRequestJson({
        number: 7,
        url: "https://github.com/alice/app/pull/7",
        state: "MERGED",
        mergedAt: "2026-07-17T12:00:00Z",
        updatedAt: "2026-07-17T12:00:00Z",
        headRefOid: "local-head",
        headRepositoryOwner: { login: "alice" },
      }),
    );
    for (const [state, headSha, updatedAt, expected] of [
      ["OPEN", "other", "2026-07-16T12:00:00Z", 8],
      ["CLOSED", "other", "2026-07-18T12:00:00Z", 7],
      ["CLOSED", "other", "2026-07-18T12:00:00Z", 8],
    ] as const) {
      const parent = {
        ...local,
        number: 8,
        url: "https://github.com/acme/app/pull/8",
        state,
        mergedAt: null,
        headRefOid: headSha,
        updatedAt,
      };
      const runner = createScriptedRunner([
        JSON.stringify(local),
        JSON.stringify({
          owner: { login: "alice" },
          name: "app",
          parent: { owner: { login: "acme" }, name: "app" },
        }),
        JSON.stringify([{ number: 8 }]),
        JSON.stringify(parent),
      ]);
      const service = createGitHubService({
        runner: runner.runner,
        resolveGhPath: async () => "/usr/bin/gh",
      });
      const status = await service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/fork",
        headSha: state === "OPEN" || expected === 7 ? "local-head" : "neither",
      });
      expect(status?.number).toBe(expected);
    }
  });

  it("prefers an open upstream-head PR over a closed fork-head PR on the same repo in fork direct reads", async () => {
    const closedForkHead = currentPullRequestJson({
      number: 10,
      url: "https://github.com/acme/app/pull/10",
      state: "CLOSED",
      isDraft: true,
      mergedAt: null,
      headRefOid: "old-head",
      headRepositoryOwner: { login: "alice" },
    });
    const openUpstreamHead = currentPullRequestJson({
      number: 11,
      url: "https://github.com/acme/app/pull/11",
      state: "OPEN",
      mergedAt: null,
      headRefOid: "new-head",
      headRepositoryOwner: { login: "acme" },
    });
    const runner = createScriptedRunner([
      closedForkHead,
      JSON.stringify({
        owner: { login: "alice" },
        name: "app",
        parent: { owner: { login: "acme" }, name: "app" },
      }),
      JSON.stringify([{ number: 10, state: "closed", head: { sha: "old-head" } }]),
      JSON.stringify([{ number: 11, state: "open", head: { sha: "new-head" } }]),
      openUpstreamHead,
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headSha: "old-head",
    });

    expect(status).toMatchObject({ number: 11, repoOwner: "acme", state: "open" });
  });

  it("searches other configured remote owners in fork direct reads when fork and parent have no open PR", async () => {
    const closedForkHead = currentPullRequestJson({
      number: 10,
      url: "https://github.com/acme/app/pull/10",
      state: "CLOSED",
      mergedAt: null,
      headRefOid: "old-head",
      headRepositoryOwner: { login: "alice" },
    });
    const openAltForkHead = currentPullRequestJson({
      number: 12,
      url: "https://github.com/acme/app/pull/12",
      state: "OPEN",
      mergedAt: null,
      headRefOid: "new-head",
      headRepositoryOwner: { login: "bob" },
    });
    const runner = createScriptedRunner([
      closedForkHead,
      JSON.stringify({
        owner: { login: "alice" },
        name: "app",
        parent: { owner: { login: "acme" }, name: "app" },
      }),
      JSON.stringify([{ number: 10, state: "closed", head: { sha: "old-head" } }]),
      "[]",
      JSON.stringify([{ number: 12, state: "open", head: { sha: "new-head" } }]),
      openAltForkHead,
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoRemoteOwners: async () => [
        { host: "github.com", owner: "alice" },
        { host: "github.com", owner: "bob" },
      ],
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headSha: "old-head",
    });

    expect(status).toMatchObject({ number: 12, repoOwner: "acme", state: "open" });
  });

  it("resolves SSH host aliases and skips temporary PR remotes in listGitHubRemoteOwners", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "paseo-gh-remote-owners-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], {
        cwd: repoDir,
      });
      execFileSync("git", ["remote", "add", "fork", "git@github-work:alice/app.git"], {
        cwd: repoDir,
      });
      execFileSync("git", ["remote", "add", "paseo-pr-99", "git@github.com:stranger/app.git"], {
        cwd: repoDir,
      });

      const owners = await listGitHubRemoteOwners(repoDir, async (alias) =>
        alias === "github-work" ? "github.com" : null,
      );

      expect(owners).toEqual([
        { host: "github.com", owner: "acme" },
        { host: "github.com", owner: "alice" },
      ]);
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("prefers an open alternate-owner PR on the same repo in listed direct reads", async () => {
    const closedForkHead = JSON.parse(
      currentPullRequestJson({
        number: 10,
        url: "https://github.com/acme/app/pull/10",
        state: "CLOSED",
        mergedAt: null,
        headRepositoryOwner: { login: "alice" },
      }),
    );
    const openUpstreamHead = JSON.parse(
      currentPullRequestJson({
        number: 11,
        url: "https://github.com/acme/app/pull/11",
        state: "OPEN",
        mergedAt: null,
        headRepositoryOwner: { login: "acme" },
      }),
    );
    const upstreamRunner = createScriptedRunner([
      JSON.stringify(closedForkHead),
      JSON.stringify([openUpstreamHead, closedForkHead]),
    ]);
    const upstreamService = createGitHubService({
      runner: upstreamRunner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoSlug: async () => "acme/app",
      resolveRepoRemoteOwners: async () => [],
    });
    expect(
      await upstreamService.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/fork",
        headRepositoryOwner: "alice",
      }),
    ).toMatchObject({ number: 11, state: "open" });

    const closedUpstreamHead = { ...openUpstreamHead, state: "CLOSED" };
    const openForkHead = { ...closedForkHead, state: "OPEN" };
    const forkRemoteRunner = createScriptedRunner([
      JSON.stringify(closedUpstreamHead),
      JSON.stringify({ owner: { login: "acme" }, name: "app", parent: null }),
      JSON.stringify([closedUpstreamHead, openForkHead]),
    ]);
    const forkRemoteService = createGitHubService({
      runner: forkRemoteRunner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/app",
      resolveRepoRemoteOwners: async () => [{ host: "github.com", owner: "alice" }],
    });
    expect(
      await forkRemoteService.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/fork",
      }),
    ).toMatchObject({ number: 10, state: "open" });
  });

  it("reads an older open fork PR ahead of newer closed attempts on the same branch", async () => {
    const checkoutSha = "3333333333333333333333333333333333333333";
    const viewed: number[] = [];
    const runner: GitHubCommandRunner = async (args) => {
      if (args[0] === "repo" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            owner: { login: "forkOwner" },
            name: "parentRepo",
            parent: { owner: { login: "parentOwner" }, name: "parentRepo" },
          }),
          stderr: "",
        };
      }
      if (args[0] === "api") {
        if (!args[1]?.includes("head=forkOwner%3A")) {
          return { stdout: "[]", stderr: "" };
        }
        return {
          stdout: JSON.stringify([
            { number: 50, state: "closed", head: { sha: checkoutSha } },
            { number: 49, state: "closed", head: { sha: "4".repeat(40) } },
            { number: 48, state: "closed", head: { sha: "8".repeat(40) } },
            { number: 47, state: "open", head: { sha: "7".repeat(40) } },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "view" && /^\d+$/.test(args[2] ?? "")) {
        const number = Number(args[2]);
        viewed.push(number);
        return {
          stdout: currentPullRequestJson({
            number,
            url: `https://github.com/parentOwner/parentRepo/pull/${number}`,
            state: number === 47 ? "OPEN" : "CLOSED",
            mergedAt: null,
            headRefOid: number === 50 ? checkoutSha : `${number}`.repeat(20),
            headRepositoryOwner: { login: "forkOwner" },
          }),
          stderr: "",
        };
      }
      throw noPullRequestError(args);
    };
    const service = createGitHubService({
      runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headSha: checkoutSha,
    });

    expect(status).toMatchObject({ number: 47, state: "open" });
    expect(viewed).toContain(47);
    expect(viewed).toHaveLength(3);
  });

  it("resolves fork PR heads to the parent repository when gh pr view returns a stale branch match", async () => {
    const runner = createScriptedRunner([
      currentPullRequestJson({
        number: 7,
        url: "https://github.com/parentOwner/parentRepo/pull/7",
        title: "Stale tracking PR",
        headRefName: "old-branch",
      }),
      JSON.stringify({
        owner: { login: "forkOwner" },
        name: "parentRepo",
        parent: { owner: { login: "parentOwner" }, name: "parentRepo" },
      }),
      JSON.stringify([{ number: 41 }, { number: 42 }]),
      JSON.stringify({
        number: 41,
        url: "https://github.com/parentOwner/parentRepo/pull/41",
        title: "Wrong fork owner",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "feature/fork",
        mergedAt: null,
        statusCheckRollup: [],
        reviewDecision: "REVIEW_REQUIRED",
        headRepositoryOwner: { login: "otherFork" },
      }),
      JSON.stringify({
        number: 42,
        url: "https://github.com/parentOwner/parentRepo/pull/42",
        title: "Real fork PR",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "feature/fork",
        mergedAt: null,
        statusCheckRollup: [],
        reviewDecision: "REVIEW_REQUIRED",
        headRepositoryOwner: { login: "forkOwner" },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
    });

    expect(status).toMatchObject({
      number: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
      title: "Real fork PR",
      headRefName: "feature/fork",
    });
    expect(runner.calls.slice(0, 5).map((call) => call.args)).toEqual([
      ["pr", "view", "--json", CURRENT_PR_STATUS_FIELDS],
      ["repo", "view", "--json", "owner,name,parent,defaultBranchRef"],
      ["api", `repos/parentOwner/parentRepo/pulls?${FORK_PR_QUERY}`],
      ["pr", "view", "41", "--repo", "parentOwner/parentRepo", "--json", CURRENT_PR_STATUS_FIELDS],
      ["pr", "view", "42", "--repo", "parentOwner/parentRepo", "--json", CURRENT_PR_STATUS_FIELDS],
    ]);
  });

  it("reads the fork PR carrying the checked-out commit past newer attempts on the branch", async () => {
    const checkoutSha = "3333333333333333333333333333333333333333";
    const viewed: number[] = [];
    const runner: GitHubCommandRunner = async (args) => {
      if (args[0] === "repo" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            owner: { login: "forkOwner" },
            name: "parentRepo",
            parent: { owner: { login: "parentOwner" }, name: "parentRepo" },
          }),
          stderr: "",
        };
      }
      if (args[0] === "api") {
        if (!args[1]?.includes("head=forkOwner%3A")) {
          return { stdout: "[]", stderr: "" };
        }
        // Newest first, and the checkout is sitting on the oldest attempt.
        return {
          stdout: JSON.stringify([
            { number: 50, head: { sha: "5".repeat(40) } },
            { number: 49, head: { sha: "4".repeat(40) } },
            { number: 48, head: { sha: "8".repeat(40) } },
            { number: 47, head: { sha: checkoutSha } },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "view" && /^\d+$/.test(args[2] ?? "")) {
        const number = Number(args[2]);
        viewed.push(number);
        return {
          stdout: currentPullRequestJson({
            number,
            url: `https://github.com/parentOwner/parentRepo/pull/${number}`,
            state: "CLOSED",
            headRefOid: number === 47 ? checkoutSha : `${number}`.repeat(20),
            headRepositoryOwner: { login: "forkOwner" },
          }),
          stderr: "",
        };
      }
      throw noPullRequestError(args);
    };
    const service = createGitHubService({
      runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
      headSha: checkoutSha,
    });

    expect(status).toMatchObject({
      number: 47,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
    });
    expect(viewed).toContain(47);
    expect(viewed).toHaveLength(3);
  });

  it("propagates a failed fork PR lookup instead of reporting no pull request", async () => {
    const rateLimitError = new GitHubCommandError({
      args: ["api", "repos/parentOwner/parentRepo/pulls"],
      cwd: "/repo",
      exitCode: 1,
      stderr: "API rate limit exceeded",
    });
    const runner = createScriptedRunner([
      { error: noPullRequestError() },
      JSON.stringify({
        owner: { login: "forkOwner" },
        name: "parentRepo",
        parent: { owner: { login: "parentOwner" }, name: "parentRepo" },
      }),
      { error: rateLimitError },
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" }),
    ).rejects.toThrow(GitHubCommandError);
  });

  it("resolves a fork PR whose branch name is crowded in the parent repository", async () => {
    // Mirrors what `gh` really does: `pr list --head` matches the string
    // against headRefName, so an "owner:branch" head never matches, and a
    // popular branch name fills the candidate page with other forks' PRs.
    const calls: RunnerCall[] = [];
    function parentRepoPullRequest(
      number: number,
      headRepositoryOwner: string,
    ): Record<string, unknown> {
      return {
        number,
        url: `https://github.com/parentOwner/parentRepo/pull/${number}`,
        title: `PR ${number}`,
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "main",
        headRefOid: `${number}`.padStart(40, "0"),
        mergedAt: null,
        statusCheckRollup: [],
        reviewDecision: "REVIEW_REQUIRED",
        headRepositoryOwner: { login: headRepositoryOwner },
      };
    }
    const crowd = Array.from({ length: 10 }, (_, index) =>
      parentRepoPullRequest(100 + index, `otherFork${index}`),
    );
    const runner: GitHubCommandRunner = async (args, options) => {
      calls.push({ args, cwd: options.cwd });
      if (args[0] === "repo" && args[1] === "view") {
        return {
          stdout: JSON.stringify({
            owner: { login: "forkOwner" },
            name: "parentRepo",
            parent: { owner: { login: "parentOwner" }, name: "parentRepo" },
          }),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "view" && args[2] === "4984") {
        return { stdout: JSON.stringify(parentRepoPullRequest(4984, "forkOwner")), stderr: "" };
      }
      if (args[0] === "pr" && args[1] === "view") {
        throw noPullRequestError(args);
      }
      if (args[0] === "pr" && args[1] === "list") {
        const headRef = args[args.indexOf("--head") + 1];
        const limit = Number(args[args.indexOf("--limit") + 1]);
        const matching = crowd.filter((candidate) => candidate.headRefName === headRef);
        return { stdout: JSON.stringify(matching.slice(0, limit)), stderr: "" };
      }
      if (args[0] === "api" && args[1]?.startsWith("repos/")) {
        expect(args[1]).toContain("head=forkOwner%3Amain");
        return { stdout: JSON.stringify([{ number: 4984 }]), stderr: "" };
      }
      return { stdout: "{}", stderr: "" };
    };
    const service = createGitHubService({
      runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "main",
    });

    expect(status).toMatchObject({
      number: 4984,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
      headRefName: "main",
    });
  });

  it("retries the fork PR view without statusCheckRollup when token permissions are insufficient", async () => {
    const runner = createScriptedRunner([
      currentPullRequestJson({
        number: 7,
        url: "https://github.com/parentOwner/parentRepo/pull/7",
        title: "Stale tracking PR",
        headRefName: "old-branch",
      }),
      JSON.stringify({
        owner: { login: "forkOwner" },
        name: "parentRepo",
        parent: { owner: { login: "parentOwner" }, name: "parentRepo" },
      }),
      JSON.stringify([{ number: 42 }]),
      {
        error: statusCheckRollupPermissionError([
          "pr",
          "view",
          "42",
          "--repo",
          "parentOwner/parentRepo",
          "--json",
          CURRENT_PR_STATUS_FIELDS,
        ]),
      },
      JSON.stringify({
        number: 42,
        url: "https://github.com/parentOwner/parentRepo/pull/42",
        title: "Real fork PR",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "feature/fork",
        mergedAt: null,
        reviewDecision: "REVIEW_REQUIRED",
        headRepositoryOwner: { login: "forkOwner" },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
    });

    expect(status).toMatchObject({
      number: 42,
      repoOwner: "parentOwner",
      repoName: "parentRepo",
      headRefName: "feature/fork",
      checks: [],
      checksStatus: "none",
    });
    expect(runner.calls.slice(0, 5).map((call) => call.args)).toEqual([
      ["pr", "view", "--json", CURRENT_PR_STATUS_FIELDS],
      ["repo", "view", "--json", "owner,name,parent,defaultBranchRef"],
      ["api", `repos/parentOwner/parentRepo/pulls?${FORK_PR_QUERY}`],
      ["pr", "view", "42", "--repo", "parentOwner/parentRepo", "--json", CURRENT_PR_STATUS_FIELDS],
      [
        "pr",
        "view",
        "42",
        "--repo",
        "parentOwner/parentRepo",
        "--json",
        CURRENT_PR_STATUS_BASE_FIELDS,
      ],
    ]);
  });

  it("does not match another fork owner's PR when the current branch is main", async () => {
    const calls: RunnerCall[] = [];
    const runner: GitHubCommandRunner = async (args, options) => {
      calls.push({ args, cwd: options.cwd });
      if (args[0] === "pr" && args[1] === "view") {
        throw noPullRequestError(args);
      }
      if (args[0] === "pr" && args[1] === "list" && args.includes("--head")) {
        return {
          stdout: JSON.stringify([
            {
              number: 77,
              url: "https://github.com/parentOwner/parentRepo/pull/77",
              title: "Unrelated fork main branch",
              state: "OPEN",
              isDraft: false,
              baseRefName: "main",
              headRefName: "main",
              mergedAt: null,
              statusCheckRollup: [],
              reviewDecision: "REVIEW_REQUIRED",
              headRepositoryOwner: { login: "otherForkOwner" },
            },
          ]),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify({
          owner: { login: "repoOwner" },
          name: "repo",
          parent: null,
        }),
        stderr: "",
      };
    };
    const service = createGitHubService({
      runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "main",
      }),
    ).resolves.toBeNull();
    expect(calls.map((call) => call.args)).toEqual([
      ["pr", "view", "--json", CURRENT_PR_STATUS_FIELDS],
      ["repo", "view", "--json", "owner,name,parent,defaultBranchRef"],
      [
        "pr",
        "list",
        "--state",
        "all",
        "--head",
        "main",
        "--limit",
        "10",
        "--json",
        CURRENT_PR_STATUS_FIELDS,
      ],
    ]);
  });

  it("selects the requested fork owner when resolving a scoped PR worktree branch", async () => {
    const runner = createScriptedRunner([
      { error: noPullRequestError() },
      JSON.stringify([
        {
          number: 77,
          url: "https://github.com/repoOwner/repo/pull/77",
          title: "Unrelated fork main branch",
          state: "OPEN",
          isDraft: false,
          baseRefName: "main",
          headRefName: "main",
          mergedAt: null,
          statusCheckRollup: [],
          reviewDecision: "REVIEW_REQUIRED",
          headRepositoryOwner: { login: "otherForkOwner" },
        },
        {
          number: 345,
          url: "https://github.com/repoOwner/repo/pull/345",
          title: "Requested fork main branch",
          state: "OPEN",
          isDraft: false,
          baseRefName: "main",
          headRefName: "main",
          mergedAt: null,
          statusCheckRollup: [],
          reviewDecision: "REVIEW_REQUIRED",
          headRepositoryOwner: { login: "chethanuk" },
        },
      ]),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "main",
      headRepositoryOwner: "chethanuk",
    });

    expect(status).toMatchObject({
      number: 345,
      repoOwner: "repoOwner",
      repoName: "repo",
      headRefName: "main",
    });
    expect(runner.calls.slice(0, 2).map((call) => call.args)).toEqual([
      ["pr", "view", "--json", CURRENT_PR_STATUS_FIELDS],
      [
        "pr",
        "list",
        "--state",
        "all",
        "--head",
        "main",
        "--limit",
        "10",
        "--json",
        CURRENT_PR_STATUS_FIELDS,
      ],
    ]);
  });

  it("finds a fork PR in the parent repo when the direct current branch view is unavailable", async () => {
    const runner = createScriptedRunner([
      { error: noPullRequestError() },
      JSON.stringify({
        owner: { login: "forkOwner" },
        name: "repo",
        parent: { owner: { login: "parentOwner" }, name: "repo" },
      }),
      JSON.stringify([{ number: 88 }]),
      JSON.stringify({
        number: 88,
        url: "https://github.com/parentOwner/repo/pull/88",
        title: "Fork-only PR",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "feature/fork",
        mergedAt: null,
        statusCheckRollup: [],
        reviewDecision: null,
        headRepositoryOwner: { login: "forkOwner" },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/fork",
    });

    expect(status).toMatchObject({
      number: 88,
      repoOwner: "parentOwner",
      repoName: "repo",
      headRefName: "feature/fork",
    });
    expect(runner.calls[2]?.args).toEqual(["api", `repos/parentOwner/repo/pulls?${FORK_PR_QUERY}`]);
  });

  it("propagates DNS errors while resolving the current PR view", async () => {
    const dnsError = new GitHubCommandError({
      args: ["pr", "view"],
      cwd: "/repo",
      exitCode: 1,
      stderr: "could not resolve host: github.com",
    });
    const runner = createScriptedRunner([{ error: dnsError }]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/pr-pane",
      }),
    ).rejects.toBe(dnsError);
  });

  it("returns null when no current branch PR is matched by view or qualified fork lookup", async () => {
    const runner = createScriptedRunner([
      { error: noPullRequestError() },
      JSON.stringify({
        owner: { login: "forkOwner" },
        name: "repo",
        parent: { owner: { login: "parentOwner" }, name: "repo" },
      }),
      "[]",
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/missing",
      }),
    ).resolves.toBeNull();
  });

  it("measures a still-running check to now, so a pending check reports a duration too", () => {
    const nowMs = Date.parse("2026-04-02T13:55:00Z");

    const checks = parseStatusCheckRollup(
      [
        {
          __typename: "CheckRun",
          name: "still-going",
          status: "IN_PROGRESS",
          conclusion: null,
          detailsUrl: "https://github.com/acme/repo/runs/1",
          startedAt: "2026-04-02T13:50:00Z",
          completedAt: null,
        },
        {
          __typename: "CheckRun",
          name: "queued",
          status: "QUEUED",
          conclusion: null,
          detailsUrl: "https://github.com/acme/repo/runs/2",
          startedAt: null,
          completedAt: null,
        },
        {
          __typename: "CheckRun",
          name: "finished",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://github.com/acme/repo/runs/3",
          startedAt: "2026-04-02T13:50:00Z",
          completedAt: "2026-04-02T13:52:14Z",
        },
      ],
      nowMs,
    );

    expect(checks.map((check) => [check.name, check.duration])).toEqual([
      ["still-going", "5m"],
      ["queued", undefined],
      ["finished", "2m 14s"],
    ]);
  });

  it("does not let a newer skipped check run overwrite an earlier real run in status rollups", () => {
    const checks = parseStatusCheckRollup([
      {
        __typename: "CheckRun",
        databaseId: 1,
        name: "build",
        status: "COMPLETED",
        conclusion: "FAILURE",
        checkSuite: { workflowRun: { databaseId: 100 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 2,
        name: "build",
        status: "COMPLETED",
        conclusion: "SKIPPED",
        checkSuite: { workflowRun: { databaseId: 101 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 3,
        name: "test",
        status: "IN_PROGRESS",
        conclusion: null,
        checkSuite: { workflowRun: { databaseId: 100 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 4,
        name: "test",
        status: "COMPLETED",
        conclusion: "SKIPPED",
        checkSuite: { workflowRun: { databaseId: 101 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 5,
        name: "lint",
        status: "COMPLETED",
        conclusion: "FAILURE",
        checkSuite: { workflowRun: { databaseId: 100 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 6,
        name: "lint",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        checkSuite: { workflowRun: { databaseId: 101 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 7,
        name: "optional",
        status: "COMPLETED",
        conclusion: "SKIPPED",
        checkSuite: { workflowRun: { databaseId: 100 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 8,
        name: "optional",
        status: "COMPLETED",
        conclusion: "SKIPPED",
        checkSuite: { workflowRun: { databaseId: 101 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 9,
        name: "advisory",
        status: "COMPLETED",
        conclusion: "FAILURE",
        checkSuite: { workflowRun: { databaseId: 100 } },
      },
      {
        __typename: "CheckRun",
        databaseId: 10,
        name: "advisory",
        status: "COMPLETED",
        conclusion: "NEUTRAL",
        checkSuite: { workflowRun: { databaseId: 101 } },
      },
    ]);

    expect(checks).toEqual([
      expect.objectContaining({ name: "build", status: "failure", checkRunId: 1 }),
      expect.objectContaining({ name: "test", status: "pending", checkRunId: 3 }),
      expect.objectContaining({ name: "lint", status: "success", checkRunId: 6 }),
      expect.objectContaining({ name: "optional", status: "skipped", checkRunId: 8 }),
      expect.objectContaining({ name: "advisory", status: "skipped", checkRunId: 10 }),
    ]);
  });

  it("keeps S1 PR status schema additions optional and strips internal check timestamps", () => {
    const oldDaemonResponse = CheckoutPrStatusResponseSchema.parse({
      type: "checkout_pr_status_response",
      payload: {
        cwd: "/repo",
        status: {
          url: "https://github.com/acme/repo/pull/42",
          title: "Old daemon payload",
          state: "open",
          baseRefName: "main",
          headRefName: "feature",
          isMerged: false,
        },
        featuresEnabled: true,
        githubFeaturesEnabled: true,
        error: null,
        requestId: "req-old",
      },
    });
    expect(oldDaemonResponse.payload.status).toMatchObject({
      isDraft: false,
      checks: [],
    });

    const newDaemonResponse = CheckoutPrStatusResponseSchema.parse({
      type: "checkout_pr_status_response",
      payload: {
        cwd: "/repo",
        status: {
          number: 42,
          url: "https://github.com/acme/repo/pull/42",
          title: "New daemon payload",
          state: "open",
          baseRefName: "main",
          headRefName: "feature",
          isMerged: false,
          isDraft: true,
          checks: [
            {
              name: "server-tests",
              status: "success",
              url: "https://github.com/acme/repo/actions/runs/123",
              workflow: "Server CI",
              duration: "2m 14s",
              startedAt: "2026-04-02T13:50:00Z",
              completedAt: "2026-04-02T13:52:14Z",
              workflowRunDatabaseId: 123,
            },
          ],
          checksStatus: "success",
          reviewDecision: "pending",
        },
        featuresEnabled: true,
        githubFeaturesEnabled: true,
        error: null,
        requestId: "req-new",
      },
    });

    expect(newDaemonResponse.payload.status).toEqual({
      forge: "github",
      number: 42,
      url: "https://github.com/acme/repo/pull/42",
      title: "New daemon payload",
      state: "open",
      baseRefName: "main",
      headRefName: "feature",
      isMerged: false,
      isDraft: true,
      mergeable: "UNKNOWN",
      checks: [
        {
          name: "server-tests",
          status: "success",
          url: "https://github.com/acme/repo/actions/runs/123",
          workflow: "Server CI",
          duration: "2m 14s",
        },
      ],
      checksStatus: "success",
      reviewDecision: "pending",
    });
  });

  it("returns cached results for identical calls within the TTL", async () => {
    const runner = createRunner([pullRequestJson("First result")]);
    const service = createGitHubService({
      ttlMs: 1_000,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    const first = await service.listPullRequests({ cwd: "/repo", query: "bug", limit: 10 });
    const second = await service.listPullRequests({ cwd: "/repo", query: "bug", limit: 10 });

    expect(first).toEqual(second);
    expect(first[0]?.title).toBe("First result");
    expect(runner.calls).toHaveLength(1);
  });

  it("refreshes cached results after the TTL expires", async () => {
    let now = 100;
    const runner = createRunner([
      pullRequestJson("First result"),
      pullRequestJson("Second result"),
    ]);
    const service = createGitHubService({
      ttlMs: 50,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => now,
    });

    const first = await service.listPullRequests({ cwd: "/repo", query: "bug", limit: 10 });
    now = 151;
    const second = await service.listPullRequests({ cwd: "/repo", query: "bug", limit: 10 });

    expect(first[0]?.title).toBe("First result");
    expect(second[0]?.title).toBe("Second result");
    expect(runner.calls).toHaveLength(2);
  });

  it("coalesces concurrent identical calls into one runner invocation", async () => {
    const runner = createDeferredRunner();
    const service = createGitHubService({
      ttlMs: 1_000,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      now: () => 100,
    });

    const first = service.listPullRequests({ cwd: "/repo", query: "bug", limit: 10 });
    const second = service.listPullRequests({ cwd: "/repo", query: "bug", limit: 10 });
    await flushMicrotasks();
    runner.resolveNext(pullRequestJson("Shared result"));

    await expect(Promise.all([first, second])).resolves.toEqual([
      [
        {
          number: 123,
          title: "Shared result",
          url: "https://github.com/acme/repo/pull/123",
          state: "OPEN",
          body: null,
          baseRefName: "main",
          headRefName: "feature",
          labels: ["bug"],
          updatedAt: "",
        },
      ],
      [
        {
          number: 123,
          title: "Shared result",
          url: "https://github.com/acme/repo/pull/123",
          state: "OPEN",
          body: null,
          baseRefName: "main",
          headRefName: "feature",
          labels: ["bug"],
          updatedAt: "",
        },
      ],
    ]);
    expect(runner.calls).toHaveLength(1);
  });

  it("invalidates only cache entries matching the requested cwd", async () => {
    const runner = createRunner([
      pullRequestJson("Repo one"),
      pullRequestJson("Repo two"),
      pullRequestJson("Repo one refreshed"),
    ]);
    const service = createGitHubService({
      ttlMs: 1_000,
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await service.listPullRequests({ cwd: "/repo-one", query: "bug", limit: 10 });
    await service.listPullRequests({ cwd: "/repo-two", query: "bug", limit: 10 });
    service.invalidate({ cwd: "/repo-one" });
    const refreshed = await service.listPullRequests({ cwd: "/repo-one", query: "bug", limit: 10 });
    const cached = await service.listPullRequests({ cwd: "/repo-two", query: "bug", limit: 10 });

    expect(refreshed[0]?.title).toBe("Repo one refreshed");
    expect(cached[0]?.title).toBe("Repo two");
    expect(runner.calls).toHaveLength(3);
  });

  it("throws a typed missing-cli error when gh is unavailable", async () => {
    const runner = createRunner([]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => null,
      now: () => 100,
    });

    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      GitHubCliMissingError,
    );
    expect(runner.calls).toHaveLength(0);
  });

  it("throws a typed auth error for authentication failures", async () => {
    const service = createGitHubService({
      runner: async () => {
        throw new GitHubCommandError({
          args: ["auth", "status"],
          cwd: "/repo",
          exitCode: 1,
          stderr: "To authenticate, run: gh auth login",
        });
      },
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(service.isAuthenticated({ cwd: "/repo" })).rejects.toBeInstanceOf(
      GitHubAuthenticationError,
    );
  });

  it("throws a typed command error for non-zero exits", async () => {
    const service = createGitHubService({
      runner: async () => {
        throw new GitHubCommandError({
          args: ["pr", "list"],
          cwd: "/repo",
          exitCode: 2,
          stderr: "GraphQL: unavailable",
        });
      },
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toMatchObject({
      kind: "command-error",
      exitCode: 2,
      stderr: "GraphQL: unavailable",
    });
  });

  it("throws a typed command error for malformed JSON output", async () => {
    const runner = createRunner(["not-json"]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toMatchObject({
      kind: "command-error",
      args: [
        "pr",
        "list",
        "--search",
        "",
        "--json",
        "number,title,url,state,body,labels,baseRefName,headRefName,updatedAt",
        "--limit",
        "20",
      ],
      cwd: "/repo",
      exitCode: null,
      stderr: "gh did not return valid JSON (8 bytes)",
    });
  });

  it("searches GitHub issues and PRs", async () => {
    const runner = createRunner([issueJson("Issue title"), searchPullRequestJson("PR title")]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.searchIssuesAndPrs({ cwd: "/repo", query: "cache", limit: 5 }),
    ).resolves.toEqual({
      featuresEnabled: true,
      authState: "authenticated",
      githubFeaturesEnabled: true,
      items: [
        {
          kind: "change_request",
          number: 123,
          title: "PR title",
          url: "https://github.com/acme/repo/pull/123",
          state: "OPEN",
          body: "pr body",
          labels: ["enhancement"],
          baseRefName: "main",
          headRefName: "feature",
          updatedAt: "2026-04-18T13:00:00Z",
        },
        {
          kind: "issue",
          number: 55,
          title: "Issue title",
          url: "https://github.com/acme/repo/issues/55",
          state: "OPEN",
          body: "issue body",
          labels: ["bug"],
          baseRefName: null,
          headRefName: null,
          updatedAt: "2026-04-18T12:00:00Z",
        },
      ],
    });

    expect(runner.calls).toEqual([
      {
        cwd: "/repo",
        args: [
          "issue",
          "list",
          "--search",
          "cache",
          "--json",
          "number,title,url,state,body,labels,updatedAt",
          "--limit",
          "5",
        ],
      },
      {
        cwd: "/repo",
        args: [
          "pr",
          "list",
          "--search",
          "cache",
          "--json",
          "number,title,url,state,body,labels,baseRefName,headRefName,updatedAt",
          "--limit",
          "5",
        ],
      },
    ]);
  });

  it("treats a GitHub issue or PR URL as a search for that number", async () => {
    const runner = createRunner([issueJson("Issue title"), searchPullRequestJson("PR title")]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await service.searchIssuesAndPrs({
      cwd: "/repo",
      query: "https://github.com/getpaseo/paseo/pull/793",
      limit: 5,
    });

    expect(runner.calls.map((call) => call.args)).toEqual([
      [
        "issue",
        "list",
        "--search",
        "793",
        "--json",
        "number,title,url,state,body,labels,updatedAt",
        "--limit",
        "5",
      ],
      [
        "pr",
        "list",
        "--search",
        "793",
        "--json",
        "number,title,url,state,body,labels,baseRefName,headRefName,updatedAt",
        "--limit",
        "5",
      ],
    ]);
  });

  it("does not treat an unrelated tracker URL as a GitHub issue/PR number", async () => {
    const runner = createRunner([issueJson("Issue title"), searchPullRequestJson("PR title")]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      now: () => 100,
    });

    await service.searchIssuesAndPrs({
      cwd: "/repo",
      query: "https://gitlab.com/getpaseo/paseo/issues/793",
      limit: 5,
    });

    expect(runner.calls.map((call) => call.args)).toEqual([
      [
        "issue",
        "list",
        "--search",
        "https://gitlab.com/getpaseo/paseo/issues/793",
        "--json",
        "number,title,url,state,body,labels,updatedAt",
        "--limit",
        "5",
      ],
      [
        "pr",
        "list",
        "--search",
        "https://gitlab.com/getpaseo/paseo/issues/793",
        "--json",
        "number,title,url,state,body,labels,baseRefName,headRefName,updatedAt",
        "--limit",
        "5",
      ],
    ]);
  });

  it("treats a GitHub Enterprise issue/PR URL as a search for that number", async () => {
    const runner = createRunner([issueJson("Issue title"), searchPullRequestJson("PR title")]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => "github.acme.internal",
      now: () => 100,
    });

    await service.searchIssuesAndPrs({
      cwd: "/repo",
      query: "https://github.acme.internal/getpaseo/paseo/pull/793",
      limit: 5,
    });

    expect(runner.calls.map((call) => call.args)).toEqual([
      [
        "issue",
        "list",
        "--search",
        "793",
        "--json",
        "number,title,url,state,body,labels,updatedAt",
        "--limit",
        "5",
      ],
      [
        "pr",
        "list",
        "--search",
        "793",
        "--json",
        "number,title,url,state,body,labels,baseRefName,headRefName,updatedAt",
        "--limit",
        "5",
      ],
    ]);
  });

  it("searches only GitHub PRs when the search kinds request excludes issues", async () => {
    const runner = createRunner([searchPullRequestJson("PR title")]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.searchIssuesAndPrs({
        cwd: "/repo",
        query: "cache",
        limit: 5,
        kinds: ["github-pr"],
      }),
    ).resolves.toEqual({
      featuresEnabled: true,
      authState: "authenticated",
      githubFeaturesEnabled: true,
      items: [
        {
          kind: "change_request",
          number: 123,
          title: "PR title",
          url: "https://github.com/acme/repo/pull/123",
          state: "OPEN",
          body: "pr body",
          labels: ["enhancement"],
          baseRefName: "main",
          headRefName: "feature",
          updatedAt: "2026-04-18T13:00:00Z",
        },
      ],
    });

    expect(runner.calls).toEqual([
      {
        cwd: "/repo",
        args: [
          "pr",
          "list",
          "--search",
          "cache",
          "--json",
          "number,title,url,state,body,labels,baseRefName,headRefName,updatedAt",
          "--limit",
          "5",
        ],
      },
    ]);
  });

  it("reuses cached PR status without another gh call", async () => {
    let now = 100;
    const runner = createRunner([currentPullRequestJson()]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => now,
    });

    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" }),
    ).resolves.toMatchObject({ number: 42 });

    now = 101;
    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" }),
    ).resolves.toMatchObject({ number: 42 });

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(1);
  });

  it("bypasses the warm PR status cache for forced reads", async () => {
    const runner = createRunner([
      currentPullRequestJson({ number: 41, title: "First" }),
      currentPullRequestGithubFactsJson(),
      currentPullRequestJson({ number: 42, title: "Forced" }),
      currentPullRequestGithubFactsJson(),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" }),
    ).resolves.toMatchObject({ number: 41 });
    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/fork",
        force: true,
        reason: "test",
      }),
    ).resolves.toMatchObject({ number: 42 });

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(2);
  });

  it("coalesces concurrent PR status callers", async () => {
    const runner = createDeferredRunner();
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      now: () => 100,
    });

    const first = service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" });
    const second = service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/fork" });
    await flushMicrotasks();

    expect(currentPullRequestStatusCalls(runner.calls)).toHaveLength(1);
    runner.resolveNext(currentPullRequestJson());
    for (let i = 0; i < 10 && runner.calls.length < 2; i += 1) {
      await Promise.resolve();
    }
    expect(runner.calls[1]?.args[0]).toBe("api");
    runner.resolveNext(currentPullRequestGithubFactsJson());

    await expect(Promise.all([first, second])).resolves.toEqual([
      expect.objectContaining({ number: 42 }),
      expect.objectContaining({ number: 42 }),
    ]);
  });

  it("requires a reason for forced reads at runtime", async () => {
    const service = createGitHubService({
      runner: async () => ({ stdout: currentPullRequestJson(), stderr: "" }),
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
    });

    await expect(
      service.getCurrentPullRequestStatus({
        cwd: "/repo",
        headRef: "feature/fork",
        force: true,
      } as never),
    ).rejects.toThrow("ForgeService forced read requires a reason");
  });

  it("type: force true requires a reason", () => {
    // @ts-expect-error force: true requires reason
    const invalid: ForgeReadOptions = { force: true };
    const valid: ForgeReadOptions = { force: true, reason: "test" };

    expect(invalid.force).toBe(true);
    expect(valid.reason).toBe("test");
  });

  it("resolves the repo slug from the workspace when creating a pull request", async () => {
    const runner = createRunner([
      JSON.stringify({ owner: { login: "acme" }, name: "repo" }),
      JSON.stringify({
        url: "https://api.github.com/repos/acme/repo/pulls/7",
        html_url: "https://github.com/acme/repo/pull/7",
        number: 7,
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveRepoHost: async () => null,
    });

    await expect(
      service.createPullRequest({
        cwd: "/tmp/repo",
        title: "Add thing",
        head: "feature",
        base: "main",
      }),
    ).resolves.toEqual({ url: "https://github.com/acme/repo/pull/7", number: 7 });

    expect(runner.calls[0]?.args).toEqual([
      "repo",
      "view",
      "--json",
      "owner,name,parent,defaultBranchRef",
    ]);
    expect(runner.calls[1]?.args).toEqual([
      "api",
      "-X",
      "POST",
      "repos/acme/repo/pulls",
      "-f",
      "title=Add thing",
      "-f",
      "head=feature",
      "-f",
      "base=main",
    ]);
  });

  it.each([
    {
      originOwner: "fork-owner",
      currentOriginOwner: "fork-owner",
      selectedBase: "acme/repo",
      expectedBase: "acme/repo",
      expectedHead: "fork-owner:feature",
    },
    {
      originOwner: "fork-owner",
      currentOriginOwner: "fork-owner",
      selectedBase: null,
      expectedBase: "fork-owner/repo",
      expectedHead: "feature",
    },
    {
      originOwner: "old-owner",
      currentOriginOwner: "acme",
      selectedBase: "acme/repo",
      expectedBase: "acme/repo",
      expectedHead: "feature",
    },
    {
      originOwner: "old-owner",
      currentOriginOwner: "fork-owner",
      selectedBase: "acme/repo",
      expectedBase: "acme/repo",
      expectedHead: "fork-owner:feature",
    },
  ])(
    "creates a PR in $expectedBase from $originOwner/repo with selected base $selectedBase",
    async ({ originOwner, currentOriginOwner, selectedBase, expectedBase, expectedHead }) => {
      const cwd = mkdtempSync(join(tmpdir(), "gh-fork-pr-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd });
        execFileSync(
          "git",
          ["remote", "add", "origin", `https://github.com/${originOwner}/repo.git`],
          {
            cwd,
          },
        );
        execFileSync("git", ["remote", "add", "upstream", "https://github.com/acme/repo.git"], {
          cwd,
        });
        const calls: string[][] = [];
        const service = createGitHubService({
          resolveRepoHost: async () => null,
          runner: async (args) => {
            calls.push(args);
            if (args[1] === "set-default") {
              return { stdout: selectedBase ?? "", stderr: "" };
            }
            const result =
              args[0] === "repo" && args[1] === "view" && args[2] === `${originOwner}/repo`
                ? { owner: { login: currentOriginOwner }, name: "repo" }
                : {
                    number: 7,
                    url: "https://api.github.com/repos/acme/repo/pulls/7",
                    html_url: "https://github.com/acme/repo/pull/7",
                  };
            return { stdout: JSON.stringify(result), stderr: "" };
          },
        });
        await service.createPullRequest({ cwd, title: "Update", base: "main", head: "feature" });
        expect(calls.at(-1)).toEqual([
          "api",
          "-X",
          "POST",
          `repos/${expectedBase}/pulls`,
          "-f",
          "title=Update",
          "-f",
          `head=${expectedHead}`,
          "-f",
          "base=main",
        ]);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it("routes gh calls to the resolved GitHub Enterprise host via GH_HOST", async () => {
    const runner = createRunner([
      JSON.stringify({ owner: { login: "acme" }, name: "repo" }),
      JSON.stringify({
        url: "https://github.acme.internal/api/v3/repos/acme/repo/pulls/7",
        html_url: "https://github.acme.internal/acme/repo/pull/7",
        number: 7,
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveRepoHost: async () => "github.acme.internal",
    });

    await expect(
      service.createPullRequest({
        cwd: "/tmp/repo",
        title: "Add thing",
        head: "feature",
        base: "main",
      }),
    ).resolves.toEqual({ url: "https://github.acme.internal/acme/repo/pull/7", number: 7 });

    expect(runner.calls[1]?.args).toEqual([
      "api",
      "-X",
      "POST",
      "repos/acme/repo/pulls",
      "-f",
      "title=Add thing",
      "-f",
      "head=feature",
      "-f",
      "base=main",
    ]);
    // GH_HOST is injected on every gh call (the slug lookup and the POST alike).
    expect(runner.calls[0]?.envOverlay).toMatchObject({ GH_HOST: "github.acme.internal" });
    expect(runner.calls[1]?.envOverlay).toMatchObject({ GH_HOST: "github.acme.internal" });
  });

  it.skipIf(isPlatform("win32"))(
    "routes default gh calls to GitHub Enterprise only after host auth succeeds",
    async () => {
      vi.useRealTimers();
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: "https://github.acme.internal/acme/repo.git",
        authStatusSucceeds: true,
      });
      try {
        const service = createGitHubService();

        await expect(
          service.createPullRequest({
            cwd: fixture.cwd,
            title: "Add thing",
            head: "feature",
            base: "main",
          }),
        ).resolves.toEqual({ url: "https://github.acme.internal/acme/repo/pull/7", number: 7 });

        expect(readFakeGitHubCliLog(fixture.logPath)).toEqual(
          expect.arrayContaining([
            "api --hostname github.acme.internal --silent user|",
            "repo set-default --view|github.acme.internal",
            "api -X POST repos/acme/repo/pulls -f title=Add thing -f head=feature -f base=main|github.acme.internal",
          ]),
        );
      } finally {
        fixture.dispose();
      }
    },
  );

  it.skipIf(isPlatform("win32")).each([
    { path: "group/acme/repo", selected: null },
    { path: "acme/repo", selected: "other/repo" },
  ])(
    "uses individual polling for $path with selected repository $selected",
    async ({ path, selected }) => {
      vi.useRealTimers();
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: `https://code.acme.internal/${path}.git`,
        authStatusSucceeds: true,
      });
      const runner = createScriptedRunner([
        "",
        ...(selected ? [selected] : []),
        { error: noPullRequestError() },
        "[]",
      ]);
      const service = createGitHubService({
        runner: runner.runner,
        resolveGhPath: async () => "/usr/bin/gh",
      });
      try {
        await expect(service.isAuthenticated({ cwd: fixture.cwd })).resolves.toBe(true);
        vi.useFakeTimers();
        vi.setSystemTime(0);
        service.retainCurrentPullRequestStatusPoll?.({ cwd: fixture.cwd, headRef: "feature" });
        await vi.advanceTimersByTimeAsync(0);
        await vi.waitFor(() =>
          expect(currentPullRequestStatusCalls(runner.calls).length).toBeGreaterThan(0),
        );
        expect(runner.calls.some((call) => call.args[1] === "graphql")).toBe(false);
      } finally {
        service.dispose?.();
        fixture.dispose();
      }
    },
  );

  it.skipIf(isPlatform("win32"))(
    "retries GitHub Enterprise host probing after a transient auth-status failure",
    async () => {
      vi.useRealTimers();
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: "https://github.acme.internal/acme/repo.git",
        authStatusMode: "transient-once",
      });
      try {
        const service = createGitHubService();

        await expect(
          service.createPullRequest({
            cwd: fixture.cwd,
            title: "Add thing",
            head: "feature",
            base: "main",
          }),
        ).rejects.toThrow("Unable to verify GitHub Enterprise host github.acme.internal");

        await expect(
          service.createPullRequest({
            cwd: fixture.cwd,
            title: "Add thing",
            head: "feature",
            base: "main",
          }),
        ).resolves.toEqual({ url: "https://github.acme.internal/acme/repo/pull/7", number: 7 });

        const log = readFakeGitHubCliLog(fixture.logPath);
        expect(
          log.filter((line) => line === "api --hostname github.acme.internal --silent user|"),
        ).toHaveLength(2);
        expect(log).toEqual(
          expect.arrayContaining([
            "repo set-default --view|github.acme.internal",
            "api -X POST repos/acme/repo/pulls -f title=Add thing -f head=feature -f base=main|github.acme.internal",
          ]),
        );
      } finally {
        fixture.dispose();
      }
    },
  );

  it.skipIf(isPlatform("win32"))(
    "fails instead of routing gh calls to github.com for an unauthenticated Enterprise host",
    async () => {
      vi.useRealTimers();
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: "https://github.acme.internal/acme/repo.git",
        authStatusSucceeds: false,
      });
      try {
        const service = createGitHubService();

        // An unauthenticated Enterprise host must fail, not silently proceed
        // against github.com (the default when GH_HOST is unset).
        await expect(
          service.createPullRequest({
            cwd: fixture.cwd,
            title: "Add thing",
            head: "feature",
            base: "main",
          }),
        ).rejects.toThrow(/authentication failed/i);

        const log = readFakeGitHubCliLog(fixture.logPath);
        // Only the host probe ran. No repository command reached GitHub.
        expect(log.filter((line) => !line.startsWith("--version|"))).toEqual([
          "auth token --hostname github.acme.internal|",
          "api --hostname github.acme.internal --silent user|",
        ]);
      } finally {
        fixture.dispose();
      }
    },
  );

  it.skipIf(isPlatform("win32"))(
    "does not treat a host without a gh login as GitHub Enterprise",
    async () => {
      vi.useRealTimers();
      // Some self-hosted servers answer 200 to any path, including an anonymous /api/v3/user.
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: "https://git.example.test/team/demo.git",
        authStatusSucceeds: true,
        hostLogin: "no",
      });
      try {
        await expect(probeGitHubHost("git.example.test")).resolves.toBe(false);
        const log = readFakeGitHubCliLog(fixture.logPath);
        expect(log.some((line) => line.startsWith("api --hostname "))).toBe(false);
      } finally {
        fixture.dispose();
      }
    },
  );

  it.skipIf(isPlatform("win32"))(
    "keeps probing GitHub Enterprise with a gh that has no auth token command",
    async () => {
      vi.useRealTimers();
      const fixture = createFakeGitHubCliFixture({
        remoteUrl: "https://github.acme.internal/acme/repo.git",
        authStatusSucceeds: true,
        hostLogin: "unsupported",
      });
      try {
        await expect(probeGitHubHost("github.acme.internal")).resolves.toBe(true);
      } finally {
        fixture.dispose();
      }
    },
  );

  it.skipIf(isPlatform("win32"))("does not probe or route github.com through GH_HOST", async () => {
    vi.useRealTimers();
    const fixture = createFakeGitHubCliFixture({
      remoteUrl: "https://github.com/acme/repo.git",
      authStatusSucceeds: false,
    });
    try {
      const service = createGitHubService();

      await expect(
        service.createPullRequest({
          cwd: fixture.cwd,
          title: "Add thing",
          head: "feature",
          base: "main",
        }),
      ).resolves.toEqual({ url: "https://github.acme.internal/acme/repo/pull/7", number: 7 });

      const log = readFakeGitHubCliLog(fixture.logPath);
      expect(log.some((line) => line.startsWith("api --hostname "))).toBe(false);
      expect(log.every((line) => line.endsWith("|"))).toBe(true);
    } finally {
      fixture.dispose();
    }
  });

  it.skipIf(isPlatform("win32"))("checks only the active login for github.com", async () => {
    vi.useRealTimers();
    const fixture = createFakeGitHubCliFixture({
      remoteUrl: "https://github.com/acme/repo.git",
      authStatusSucceeds: true,
    });
    try {
      await expect(createGitHubService().isAuthenticated({ cwd: fixture.cwd })).resolves.toBe(true);
      expect(readFakeGitHubCliLog(fixture.logPath)).toContain(
        "api --hostname github.com --silent user|",
      );
    } finally {
      fixture.dispose();
    }
  });

  it("caches definitive null repo host resolutions", async () => {
    const runner = createRunner(["[]", "[]"]);
    let hostResolutions = 0;
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => {
        hostResolutions += 1;
        return null;
      },
    });

    await service.listPullRequests({ cwd: "/repo", query: "one", limit: 1 });
    await service.listPullRequests({ cwd: "/repo", query: "two", limit: 1 });

    expect(hostResolutions).toBe(1);
    expect(runner.calls.every((call) => call.envOverlay?.GH_HOST === undefined)).toBe(true);
  });

  it("re-resolves a null repo host after the TTL expires", async () => {
    const runner = createRunner(["[]", "[]"]);
    let hostResolutions = 0;
    let nowMs = 0;
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => nowMs,
      resolveRepoHost: async () => {
        hostResolutions += 1;
        return hostResolutions === 1 ? null : "ghe.example.com";
      },
    });

    await service.listPullRequests({ cwd: "/repo", query: "one", limit: 1 });
    expect(runner.calls[0]?.envOverlay?.GH_HOST).toBeUndefined();

    nowMs = 60_001;
    await service.listPullRequests({ cwd: "/repo", query: "two", limit: 1 });

    expect(hostResolutions).toBe(2);
    expect(runner.calls[1]?.envOverlay).toMatchObject({ GH_HOST: "ghe.example.com" });
  });

  it("re-resolves the host after invalidation when the remote changes", async () => {
    const runner = createRunner([]);
    let hostCall = 0;
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => (hostCall++ === 0 ? "host-a.internal" : "host-b.internal"),
    });

    await service.listPullRequests({ cwd: "/repo", query: "x", limit: 1 });
    expect(runner.calls[0]?.envOverlay).toMatchObject({ GH_HOST: "host-a.internal" });

    service.invalidate({ cwd: "/repo" });

    await service.listPullRequests({ cwd: "/repo", query: "x", limit: 1 });
    expect(runner.calls[1]?.envOverlay).toMatchObject({ GH_HOST: "host-b.internal" });
  });

  it("throws when the workspace repository cannot be resolved for pull request creation", async () => {
    const runner = createRunner([JSON.stringify({})]);
    const service = createGitHubService({ runner: runner.runner });

    await expect(
      service.createPullRequest({
        cwd: "/tmp/repo",
        title: "Add thing",
        head: "feature",
        base: "main",
      }),
    ).rejects.toThrow("Unable to resolve GitHub repository for pull request creation");
  });
});

describe("exact GitHub pull request observations", () => {
  it("shares alias batches and rejects an incomplete snapshot without discarding a healthy PR", async () => {
    vi.useFakeTimers();
    const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    const rateLimit = {
      limit: 5000,
      remaining: 4900,
      resetAt: new Date(Date.now() + 100_000).toISOString(),
    };
    const pr = {
      state: "OPEN",
      headRefOid: "abc",
      reviewDecision: null,
      statusCheckRollup: null,
      comments: empty,
      reviews: empty,
      reviewThreads: empty,
      timelineItems: { nodes: [] },
    };
    const paged = {
      pullRequest: {
        ...pr,
        comments: { ...empty, pageInfo: { hasNextPage: true, endCursor: "page-2" } },
      },
    };
    const comment = commentNode({
      id: "101",
      url: "https://github.com/owner/repo/pull/2#issuecomment-101",
      createdAt: "2026-11-27T09:00:00Z",
    });
    const runner = createRunner([
      JSON.stringify({ data: { rateLimit, request0: { pullRequest: pr }, request1: paged } }),
      JSON.stringify({ data: { rateLimit, request0: { pullRequest: null } } }),
      JSON.stringify({ data: { rateLimit, request0: { pullRequest: pr }, request1: paged } }),
      JSON.stringify({
        data: {
          rateLimit,
          request0: { pullRequest: { comments: { ...empty, nodes: [comment] } } },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      resolveGhPath: async () => "gh",
      resolveRepoHost: async () => {
        throw new Error("An exact URL must not resolve a checkout");
      },
    });
    const received: unknown[] = [];
    const errors: unknown[] = [];
    const callbacks = {
      async snapshot(snapshot: unknown) {
        received.push(snapshot);
      },
      error(error: unknown) {
        errors.push(error);
      },
    };
    try {
      const canonical = service.changeRequests.resolve(
        "https://GitHub.com/Owner/Repo/pull/01?x=1#checks",
      );
      expect(canonical).toBe("https://github.com/owner/repo/pull/1");
      service.changeRequests.observe(canonical, callbacks);
      service.changeRequests.observe("https://github.com/owner/repo/pull/2", callbacks);
      await vi.advanceTimersByTimeAsync(25);
      expect(received).toHaveLength(1);
      expect(errors).toHaveLength(1);
      expect(runner.calls).toHaveLength(2);
      expect(runner.calls[0]?.args.at(-1)).toContain("pullRequest(number: 1)");
      expect(runner.calls[0]?.args.at(-1)).toContain("pullRequest(number: 2)");
      expect(runner.calls[1]?.args.at(-1)).toContain('before: "page-2"');

      await vi.advanceTimersByTimeAsync(20_000);
      expect(received).toHaveLength(3);
      expect(received[2]).toMatchObject({
        activity: [
          {
            id: comment.id,
            url: comment.url,
            updatedAt: comment.createdAt,
            kind: "comment",
          },
        ],
      });
      expect(errors).toHaveLength(1);
    } finally {
      service.dispose?.();
      vi.useRealTimers();
    }
  });
  const emptyConnection = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };

  interface CommentNodeInput {
    id: string;
    url: string;
    createdAt: string;
    updatedAt?: string;
    lastEditedAt?: string | null;
  }

  function commentNode(input: CommentNodeInput) {
    return {
      id: input.id,
      url: input.url,
      createdAt: input.createdAt,
      updatedAt: input.updatedAt ?? input.createdAt,
      lastEditedAt: input.lastEditedAt ?? null,
    };
  }

  function pullRequestEnvelope(pullRequestFields: Record<string, unknown>) {
    return JSON.stringify({
      data: {
        rateLimit: {
          limit: 5000,
          remaining: 4900,
          resetAt: new Date(Date.now() + 100_000).toISOString(),
        },
        request0: {
          pullRequest: {
            state: "OPEN",
            headRefOid: "abc",
            reviewDecision: null,
            statusCheckRollup: null,
            comments: emptyConnection,
            reviews: emptyConnection,
            reviewThreads: emptyConnection,
            timelineItems: { nodes: [] },
            ...pullRequestFields,
          },
        },
      },
    });
  }

  interface CommentsPageInput {
    nodes: unknown[];
    hasNextPage?: boolean;
    endCursor?: string | null;
  }

  function commentsPageEnvelope(input: CommentsPageInput) {
    return JSON.stringify({
      data: {
        rateLimit: {
          limit: 5000,
          remaining: 4900,
          resetAt: new Date(Date.now() + 100_000).toISOString(),
        },
        request0: {
          pullRequest: {
            comments: {
              nodes: input.nodes,
              pageInfo: {
                hasNextPage: input.hasNextPage ?? false,
                endCursor: input.endCursor ?? null,
              },
            },
          },
        },
      },
    });
  }

  interface ObservationContext {
    runner: ReturnType<typeof createRunner>;
    snapshots: ChangeRequestSnapshot[];
    errors: unknown[];
  }

  interface ObservationInput<T> {
    responses: string[];
    url?: string;
    knownActivityRevisions?: () => Record<string, string> | undefined;
    run: (ctx: ObservationContext) => Promise<T>;
  }

  async function runExactObservation<T>(input: ObservationInput<T>): Promise<T> {
    vi.useFakeTimers();
    const runner = createRunner(input.responses);
    const service = createGitHubService({ runner: runner.runner, resolveGhPath: async () => "gh" });
    const snapshots: ChangeRequestSnapshot[] = [];
    const errors: unknown[] = [];
    try {
      service.changeRequests.observe(input.url ?? "https://github.com/acme/widgets/pull/41", {
        knownActivityRevisions: input.knownActivityRevisions,
        async snapshot(value) {
          snapshots.push(value);
        },
        error(error) {
          errors.push(error);
        },
      });
      return await input.run({ runner, snapshots, errors });
    } finally {
      service.dispose?.();
      vi.useRealTimers();
    }
  }

  function expectCommentsConnectionQuery(
    graphql: string | undefined,
    expectedFields: readonly string[],
  ) {
    const match = graphql?.match(/comments\(([^)]*)\)\s*\{[\s\S]*?nodes\s*\{([^}]*)\}/);
    if (!match?.[1] || !match[2]) {
      throw new Error(`Expected comments connection selection in GraphQL query: ${graphql ?? ""}`);
    }
    const orderByMatch = match[1].match(/orderBy\s*:\s*\{([^}]*)\}/);
    if (!orderByMatch?.[1]) {
      throw new Error(`Expected orderBy argument on comments connection: ${match[1]}`);
    }
    expect(orderByMatch[1]).toMatch(/\bfield\s*:\s*UPDATED_AT\b/);
    expect(orderByMatch[1]).toMatch(/\bdirection\s*:\s*ASC\b/);
    const selectedFields = new Set(match[2].trim().split(/\s+/));
    for (const field of expectedFields) {
      expect(selectedFields).toContain(field);
    }
  }

  function observePullRequest(fields: Record<string, unknown>) {
    return runExactObservation({
      responses: [pullRequestEnvelope(fields)],
      async run({ snapshots, errors }) {
        await vi.advanceTimersByTimeAsync(25);
        expect(errors).toEqual([]);
        return snapshots;
      },
    });
  }

  function observeChecks(rollup: { state: string; contexts: unknown[] }) {
    return observePullRequest({
      statusCheckRollup: {
        state: rollup.state,
        contexts: {
          nodes: rollup.contexts,
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    });
  }

  function checkRun(input: { id: string; name: string; conclusion: string; workflowRun: number }) {
    return {
      __typename: "CheckRun",
      id: input.id,
      name: input.name,
      status: "COMPLETED",
      conclusion: input.conclusion,
      checkSuite: { workflowRun: { databaseId: input.workflowRun } },
    };
  }

  it("counts only the latest run of each check, so a superseded cancelled run does not block passing", async () => {
    const snapshots = await observeChecks({
      // GitHub's rollup state still counts the superseded cancelled run.
      state: "FAILURE",
      contexts: [
        checkRun({ id: "plan-1", name: "plan", conclusion: "CANCELLED", workflowRun: 1 }),
        checkRun({ id: "plan-2", name: "plan", conclusion: "SUCCESS", workflowRun: 2 }),
        checkRun({ id: "build", name: "build", conclusion: "SUCCESS", workflowRun: 1 }),
      ],
    });

    expect(snapshots).toEqual([
      expect.objectContaining({
        checksState: "passed",
        checks: [
          expect.objectContaining({ id: "plan-2", state: "passed" }),
          expect.objectContaining({ id: "build", state: "passed" }),
        ],
      }),
    ]);
  });

  it("reports a cancelled run that no newer run replaced as failed", async () => {
    const snapshots = await observeChecks({
      state: "FAILURE",
      contexts: [
        checkRun({ id: "lint", name: "lint", conclusion: "CANCELLED", workflowRun: 1 }),
        checkRun({ id: "build", name: "build", conclusion: "SUCCESS", workflowRun: 1 }),
      ],
    });

    expect(snapshots).toEqual([
      expect.objectContaining({
        checksState: "failed",
        checks: [
          expect.objectContaining({ id: "lint", state: "failed" }),
          expect.objectContaining({ id: "build", state: "passed" }),
        ],
      }),
    ]);
  });

  it("reports a removal from the merge queue as new activity, except the one for a merge", async () => {
    const snapshots = await observePullRequest({
      timelineItems: {
        nodes: [
          { id: "RFMQE_1", reason: "failed_checks" },
          { id: "RFMQE_2", reason: "merged" },
        ],
      },
    });

    expect(snapshots).toEqual([
      expect.objectContaining({
        activity: [
          {
            id: "RFMQE_1",
            kind: "merge queue removal",
            url: "https://github.com/acme/widgets/pull/41",
            message: "Removed from the merge queue (failed_checks).",
          },
        ],
      }),
    ]);
  });

  it("reads edits in update order and stops paging after the committed revision", async () => {
    const url = "https://github.com/owner/repo/pull/42";
    const edited = commentNode({
      id: "edited",
      url,
      createdAt: "2026-11-27T09:00:00Z",
      updatedAt: "2026-11-27T12:00:00Z",
      lastEditedAt: "2026-11-27T12:00:00Z",
    });
    const known = commentNode({ id: "known", url, createdAt: "2026-11-27T11:00:00Z" });
    const older = commentNode({ id: "older", url, createdAt: "2026-11-27T10:00:00Z" });

    await runExactObservation({
      url,
      responses: [
        pullRequestEnvelope({
          comments: {
            nodes: [older, known, edited],
            pageInfo: { hasNextPage: true, endCursor: "older-comments" },
          },
        }),
      ],
      knownActivityRevisions: () => ({
        edited: "2026-11-27T09:00:00Z",
        known: known.updatedAt,
        older: older.updatedAt,
      }),
      async run({ runner, snapshots, errors }) {
        await vi.advanceTimersByTimeAsync(25);
        expect(errors).toEqual([]);
        expect(snapshots[0]).toMatchObject({
          activity: expect.arrayContaining([
            {
              id: edited.id,
              url,
              updatedAt: "2026-11-27T12:00:00Z",
              kind: "comment",
            },
          ]),
        });
        expect(runner.calls).toHaveLength(1);
        expectCommentsConnectionQuery(runner.calls[0]?.args.at(-1), [
          "id",
          "url",
          "createdAt",
          "updatedAt",
          "lastEditedAt",
        ]);
      },
    });
  });

  it("observes revisions of known comments on older pages and edited review activity", async () => {
    const address = "https://github.com/owner/repo/pull/42";
    const submittedAt = "2026-11-27T09:00:00Z";
    const revisions: Record<string, string> = {
      evenOlder: "2026-11-27T07:00:00Z",
      oldest: "2026-11-27T08:00:00Z",
      old: "2026-11-27T09:00:00Z",
      recent: "2026-11-27T10:00:00Z",
      review: submittedAt,
      inline: submittedAt,
    };
    const recentPage1 = commentNode({
      id: "recent",
      url: `${address}#issuecomment-4`,
      createdAt: "2026-11-27T10:00:00Z",
      updatedAt: "2026-11-27T12:00:00Z",
      lastEditedAt: "2026-11-27T12:00:00Z",
    });
    const evenOlder = commentNode({
      id: "evenOlder",
      url: `${address}#issuecomment-1`,
      createdAt: "2026-11-27T07:00:00Z",
    });
    const oldest = commentNode({
      id: "oldest",
      url: `${address}#issuecomment-2`,
      createdAt: "2026-11-27T08:00:00Z",
    });
    const oldEdited = commentNode({
      id: "old",
      url: `${address}#issuecomment-3`,
      createdAt: "2026-11-27T09:00:00Z",
      updatedAt: "2026-11-27T11:00:00Z",
      lastEditedAt: "2026-11-27T11:00:00Z",
    });

    const responses: string[] = [
      // Poll 1: recent is uncommitted on page 1, forcing page 2 where old was edited before stopping at oldest.
      pullRequestEnvelope({
        comments: {
          nodes: [recentPage1],
          pageInfo: { hasNextPage: true, endCursor: "page-2" },
        },
        reviews: {
          ...emptyConnection,
          nodes: [
            {
              id: "review",
              url: `${address}#pullrequestreview-1`,
              submittedAt,
              lastEditedAt: null,
            },
          ],
        },
        reviewThreads: {
          ...emptyConnection,
          nodes: [
            {
              id: "thread",
              comments: {
                ...emptyConnection,
                nodes: [
                  {
                    id: "inline",
                    url: `${address}#discussion_r1`,
                    publishedAt: submittedAt,
                    lastEditedAt: null,
                  },
                ],
              },
            },
          ],
        },
      }),
      commentsPageEnvelope({
        nodes: [evenOlder, oldest, oldEdited],
        hasNextPage: true,
        endCursor: "page-3",
      }),
      // Poll 2: GitHub bumps publication updatedAt (no lastEditedAt); reviews/inline keep submittedAt.
      pullRequestEnvelope({
        comments: {
          nodes: [oldEdited, recentPage1],
          pageInfo: { hasNextPage: true, endCursor: "page-2" },
        },
        reviews: {
          ...emptyConnection,
          nodes: [
            {
              id: "review",
              url: `${address}#pullrequestreview-1`,
              submittedAt,
              updatedAt: "2026-11-27T09:00:01Z",
              lastEditedAt: null,
            },
          ],
        },
        reviewThreads: {
          ...emptyConnection,
          nodes: [
            {
              id: "thread",
              comments: {
                ...emptyConnection,
                nodes: [
                  {
                    id: "inline",
                    url: `${address}#discussion_r1`,
                    publishedAt: submittedAt,
                    updatedAt: "2026-11-27T09:00:01Z",
                    lastEditedAt: null,
                  },
                ],
              },
            },
          ],
        },
      }),
      // Poll 3: real edit sets lastEditedAt on review and inline comment.
      pullRequestEnvelope({
        comments: {
          nodes: [oldEdited, recentPage1],
          pageInfo: { hasNextPage: true, endCursor: "page-2" },
        },
        reviews: {
          ...emptyConnection,
          nodes: [
            {
              id: "review",
              url: `${address}#pullrequestreview-1`,
              submittedAt,
              lastEditedAt: "2026-11-27T13:00:00Z",
            },
          ],
        },
        reviewThreads: {
          ...emptyConnection,
          nodes: [
            {
              id: "thread",
              comments: {
                ...emptyConnection,
                nodes: [
                  {
                    id: "inline",
                    url: `${address}#discussion_r1`,
                    publishedAt: submittedAt,
                    lastEditedAt: "2026-11-27T13:00:00Z",
                  },
                ],
              },
            },
          ],
        },
      }),
    ];

    await runExactObservation({
      url: address,
      responses,
      knownActivityRevisions: () => revisions,
      async run({ runner, snapshots, errors }) {
        await vi.advanceTimersByTimeAsync(25);
        expect(errors).toEqual([]);
        expect(runner.calls).toHaveLength(2);
        expect(snapshots[0]?.activity).toEqual(
          expect.arrayContaining([
            {
              id: "old",
              url: oldEdited.url,
              updatedAt: "2026-11-27T11:00:00Z",
              kind: "comment",
            },
            {
              id: "recent",
              url: recentPage1.url,
              updatedAt: "2026-11-27T12:00:00Z",
              kind: "comment",
            },
          ]),
        );

        revisions.old = "2026-11-27T11:00:00Z";
        revisions.recent = "2026-11-27T12:00:00Z";
        await vi.advanceTimersByTimeAsync(20_000);
        expect(errors).toEqual([]);
        expect(runner.calls).toHaveLength(3);
        expect(snapshots[1]?.activity).toEqual(
          expect.arrayContaining([
            {
              id: "review",
              url: `${address}#pullrequestreview-1`,
              updatedAt: submittedAt,
              kind: "review",
            },
            {
              id: "inline",
              url: `${address}#discussion_r1`,
              updatedAt: submittedAt,
              kind: "inline comment",
            },
          ]),
        );

        await vi.advanceTimersByTimeAsync(20_000);
        expect(errors).toEqual([]);
        expect(snapshots[2]?.activity).toEqual(
          expect.arrayContaining([
            {
              id: "review",
              url: `${address}#pullrequestreview-1`,
              updatedAt: "2026-11-27T13:00:00Z",
              kind: "review",
            },
            {
              id: "inline",
              url: `${address}#discussion_r1`,
              updatedAt: "2026-11-27T13:00:00Z",
              kind: "inline comment",
            },
          ]),
        );
      },
    });
  });

  it("ignores non-edit updatedAt bumps on PR conversation comments until lastEditedAt advances", async () => {
    const address = "https://github.com/owner/repo/pull/42";
    const createdAt = "2026-11-27T09:00:00Z";
    const polls: ReadonlyArray<readonly [string, string | null]> = [
      [createdAt, null],
      ["2026-11-27T09:30:00Z", null],
      ["2026-11-27T11:00:00Z", "2026-11-27T11:00:00Z"],
    ];
    const responses = polls.map(([updatedAt, lastEditedAt]) =>
      pullRequestEnvelope({
        comments: {
          ...emptyConnection,
          nodes: [
            commentNode({
              id: "comment-1",
              url: `${address}#issuecomment-1`,
              createdAt,
              updatedAt,
              lastEditedAt,
            }),
          ],
        },
      }),
    );

    await runExactObservation({
      url: address,
      responses,
      knownActivityRevisions: () => ({ "comment-1": createdAt }),
      async run({ runner, snapshots, errors }) {
        await vi.advanceTimersByTimeAsync(25);
        expectCommentsConnectionQuery(runner.calls[0]?.args.at(-1), [
          "id",
          "url",
          "createdAt",
          "updatedAt",
          "lastEditedAt",
        ]);
        expect(snapshots[0]?.activity).toEqual([
          {
            id: "comment-1",
            url: `${address}#issuecomment-1`,
            updatedAt: createdAt,
            kind: "comment",
          },
        ]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(snapshots[1]?.activity).toEqual([
          {
            id: "comment-1",
            url: `${address}#issuecomment-1`,
            updatedAt: createdAt,
            kind: "comment",
          },
        ]);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(errors).toEqual([]);
        expect(snapshots[2]?.activity).toEqual([
          {
            id: "comment-1",
            url: `${address}#issuecomment-1`,
            updatedAt: "2026-11-27T11:00:00Z",
            kind: "comment",
          },
        ]);
      },
    });
  });
});

it.each([
  { retry: false, calls: 1, queueFields: true },
  { retry: true, calls: 2, queueFields: false },
])(
  "batches co-due workspace discovery and exact PR reads with one check rollup (schema retry $retry)",
  async ({ retry, calls, queueFields }) => {
    vi.useFakeTimers();
    let now = 0;
    const pageInfo = { hasNextPage: false, endCursor: null };
    const rollup = {
      __typename: "StatusContext",
      id: "context",
      context: "ci",
      state: "SUCCESS",
    };
    const checkUrl = "https://github.com/acme/widgets/actions/runs/7";
    const check = {
      __typename: "CheckRun",
      id: "run",
      name: "build",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: checkUrl,
    };
    const targetUrl = "https://example.com/ci";
    const runner = createScriptedRunner([
      ...(retry
        ? [
            {
              error: new GitHubCommandError({
                args: ["api", "graphql"],
                cwd: "/repo",
                exitCode: 1,
                stderr: "GraphQL: Field 'isInMergeQueue' doesn't exist on type 'PullRequest'",
              }),
            },
          ]
        : []),
      batchPollStatusJson({
        t0: batchPollRepositoryJson([
          batchPollPrNodeJson({
            number: 41,
            headRefName: "feature",
            headRefOid: "abc",
            state: "OPEN",
          }),
        ]),
        rateLimit: {
          limit: 5000,
          remaining: 4900,
          resetAt: new Date(Date.now() + 100_000).toISOString(),
        },
        request0: {
          pullRequest: {
            state: "OPEN",
            headRefOid: "abc",
            statusCheckRollup: {
              state: "SUCCESS",
              contexts: { nodes: [{ ...rollup, targetUrl }, check], pageInfo },
            },
            reviewDecision: null,
            comments: { nodes: [], pageInfo },
            reviews: { nodes: [], pageInfo },
            reviewThreads: { nodes: [], pageInfo },
            timelineItems: { nodes: [] },
          },
        },
      }),
    ]);
    const service = createGitHubService({
      runner: runner.runner,
      now: () => now,
      resolveGhPath: async () => "gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "acme/widgets",
    });
    const statuses: unknown[] = [];
    const snapshots: unknown[] = [];
    const errors: unknown[] = [];
    try {
      service.changeRequests.observe("https://github.com/acme/widgets/pull/41", {
        async snapshot(value) {
          snapshots.push(value);
        },
        error(error) {
          errors.push(error);
        },
      });
      service.retainCurrentPullRequestStatusPoll?.({
        cwd: "/repo",
        headRef: "feature",
        headSha: "abc",
        onStatus: (status) => statuses.push(status),
      });
      now = 25;
      await vi.advanceTimersByTimeAsync(25);
      expect(errors).toEqual([]);
      expect(runner.calls).toHaveLength(calls);
      expect(runner.calls.at(-1)?.args.at(-1)?.includes("isInMergeQueue")).toBe(queueFields);
      expect(runner.calls.at(-1)?.args.at(-1)).toMatch(/query PaseoMixedPullRequestPoll/);
      expect(runner.calls.at(-1)?.args.at(-1)).toContain('pullRequests(headRefName: "feature"');
      expect(runner.calls.at(-1)?.args.at(-1)).toContain("pullRequest(number: 41)");
      expect(
        runner.calls
          .at(-1)
          ?.args.at(-1)
          ?.match(/statusCheckRollup/g),
      ).toHaveLength(1);
      expect(snapshots).toEqual([
        expect.objectContaining({
          headSha: "abc",
          checksState: "passed",
          checks: [
            expect.objectContaining({ id: "context", url: targetUrl }),
            expect.objectContaining({ id: "run", url: checkUrl }),
          ],
        }),
      ]);
      expect(statuses).toEqual([expect.objectContaining({ number: 41, checksStatus: "success" })]);
    } finally {
      service.dispose?.();
      vi.useRealTimers();
    }
  },
);

it("skips pagination after the last exact observer releases its PR", async () => {
  vi.useFakeTimers();
  const runner = createDeferredRunner();
  const service = createGitHubService({ runner: runner.runner, resolveGhPath: async () => "gh" });
  const snapshots: unknown[] = [];
  const errors: unknown[] = [];
  try {
    const release = service.changeRequests.observe("https://github.com/acme/widgets/pull/41", {
      async snapshot(value) {
        snapshots.push(value);
      },
      error(error) {
        errors.push(error);
      },
    });
    await vi.advanceTimersByTimeAsync(25);
    expect(runner.calls).toHaveLength(1);
    const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
    release();
    runner.resolveNext(
      batchPollStatusJson({
        rateLimit: {
          limit: 5000,
          remaining: 4900,
          resetAt: new Date(Date.now() + 100_000).toISOString(),
        },
        request0: {
          pullRequest: {
            state: "OPEN",
            headRefOid: "abc",
            statusCheckRollup: null,
            reviewDecision: null,
            comments: { nodes: [], pageInfo: { hasNextPage: true, endCursor: "more-comments" } },
            reviews: empty,
            reviewThreads: empty,
            timelineItems: { nodes: [] },
          },
        },
      }),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runner.calls).toHaveLength(1);
    expect(snapshots).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    service.dispose?.();
    vi.useRealTimers();
  }
});

it("forwards the resolved gh executablePath to the command runner", async () => {
  const seenExecutablePaths: Array<string | undefined> = [];
  const service = createGitHubService({
    resolveGhPath: async () => "/opt/github-cli/bin/gh",
    resolveRepoHost: async () => null,
    runner: async (_args, options) => {
      seenExecutablePaths.push(options.executablePath);
      return { stdout: "[]", stderr: "" };
    },
  });

  await service.searchIssuesAndPrs({ cwd: "/repo", query: "test", kinds: ["github-issue"] });
  expect(seenExecutablePaths).toEqual(["/opt/github-cli/bin/gh"]);
});

it("re-resolves gh and retries when the previously cached executable disappears", async () => {
  let availablePath = "/first/bin/gh";
  const seenExecutablePaths: Array<string | undefined> = [];
  const service = createGitHubService({
    resolveGhPath: async () => availablePath,
    resolveRepoHost: async () => null,
    runner: async (_args, options) => {
      seenExecutablePaths.push(options.executablePath);
      if (options.executablePath !== availablePath) {
        const error = new Error("spawn ENOENT") as NodeJS.ErrnoException;
        error.code = "ENOENT";
        throw error;
      }
      return { stdout: "[]", stderr: "" };
    },
  });

  await service.searchIssuesAndPrs({ cwd: "/repo", query: "first", kinds: ["github-issue"] });
  availablePath = "/second/bin/gh";
  const secondResult = await service.searchIssuesAndPrs({
    cwd: "/repo",
    query: "second",
    kinds: ["github-issue"],
  });

  expect(secondResult.featuresEnabled).toBe(true);
  expect(seenExecutablePaths).toEqual(["/first/bin/gh", "/first/bin/gh", "/second/bin/gh"]);
});

describe("cold-start host auth, repo-view dedup, and active-wave batch coalescing", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("deduplicates and caches isAuthenticated per host across many workspaces and respects invalidate", async () => {
    let now = 1_000;
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const service = createGitHubService({
      ttlMs: 30_000,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async (cwd) => (cwd.startsWith("/ghe/") ? "ghe.corp.test" : null),
      now: () => now,
      runner: async (args, options) => {
        calls.push({ args, cwd: options.cwd });
        await Promise.resolve();
        return { stdout: "", stderr: "" };
      },
    });

    // 20 concurrent worktrees on github.com share one auth probe.
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => service.isAuthenticated({ cwd: `/gh/wt-${i}` })),
    );
    expect(results).toEqual(Array(20).fill(true));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["api", "--hostname", "github.com", "--silent", "user"]);

    // Subsequent call within TTL on another github.com worktree reuses the host cache.
    await expect(service.isAuthenticated({ cwd: "/gh/wt-99" })).resolves.toBe(true);
    expect(calls).toHaveLength(1);

    // Different host (GHE) runs its own host-scoped auth probe, also shared across worktrees.
    await Promise.all([
      service.isAuthenticated({ cwd: "/ghe/wt-1" }),
      service.isAuthenticated({ cwd: "/ghe/wt-2" }),
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).toEqual(["api", "--hostname", "ghe.corp.test", "--silent", "user"]);

    // Invalidating a github.com cwd clears only github.com's cached auth.
    service.invalidate({ cwd: "/gh/wt-0" });
    await expect(service.isAuthenticated({ cwd: "/ghe/wt-1" })).resolves.toBe(true);
    expect(calls).toHaveLength(2);
    await expect(service.isAuthenticated({ cwd: "/gh/wt-5" })).resolves.toBe(true);
    expect(calls).toHaveLength(3);

    // Force read re-checks even within TTL.
    now += 1_000;
    await expect(
      service.isAuthenticated({ cwd: "/gh/wt-5", force: true, reason: "recheck" }),
    ).resolves.toBe(true);
    expect(calls).toHaveLength(4);
  });

  it("caches repo views by (host, slug) across worktrees sharing the same repository", async () => {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const forkView = JSON.stringify({
      owner: { login: "fork-owner" },
      name: "paseo",
      parent: { owner: { login: "getpaseo" }, name: "paseo" },
      defaultBranchRef: { name: "main" },
    });
    const service = createGitHubService({
      ttlMs: 30_000,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveOriginRepository: async () => "fork-owner/paseo",
      runner: async (args, options) => {
        calls.push({ args, cwd: options.cwd });
        await Promise.resolve();
        return { stdout: forkView, stderr: "" };
      },
    });

    const refs = await Promise.all(
      Array.from({ length: 10 }, (_, i) => service.getReferenceRepository?.({ cwd: `/wt-${i}` })),
    );
    expect(refs).toEqual(Array(10).fill("getpaseo/paseo"));
    expect(calls).toHaveLength(1);

    // A later worktree in the same repo reuses the cached (host, slug) repo view.
    await expect(service.getReferenceRepository?.({ cwd: "/wt-11" })).resolves.toBe(
      "getpaseo/paseo",
    );
    expect(calls).toHaveLength(1);
  });

  it("coalesces staggered immediate poll targets arriving during an active host wave into one batched query", async () => {
    vi.useFakeTimers();
    let now = 0;
    let releaseFirstWave!: () => void;
    const firstWaveGate = new Promise<void>((resolve) => {
      releaseFirstWave = resolve;
    });
    const graphqlQueries: string[] = [];

    const service = createGitHubService({
      ttlMs: 30_000,
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => now,
      runner: async (args) => {
        const query = args[3] ?? "";
        graphqlQueries.push(query);
        if (graphqlQueries.length === 1) {
          await firstWaveGate;
          return {
            stdout: JSON.stringify({
              data: {
                rateLimit: { remaining: 4900, limit: 5000, resetAt: "2026-04-12T01:00:00Z" },
                t0: {
                  owner: { login: "acme" },
                  name: "widgets",
                  isFork: false,
                  defaultBranchRef: { name: "main" },
                  pullRequests: { nodes: [] },
                },
              },
            }),
            stderr: "",
          };
        }
        const aliases: Record<string, unknown> = {
          rateLimit: { remaining: 4899, limit: 5000, resetAt: "2026-04-12T01:00:00Z" },
        };
        const matches = [...query.matchAll(/\b(t\d+): repository\(/g)];
        for (const match of matches) {
          aliases[match[1]!] = {
            owner: { login: "acme" },
            name: "widgets",
            isFork: false,
            defaultBranchRef: { name: "main" },
            pullRequests: { nodes: [] },
          };
        }
        return { stdout: JSON.stringify({ data: aliases }), stderr: "" };
      },
    });

    // pollRemoteUrl seeds github.com + acme/widgets synchronously so wave 1 launches immediately at t=0.
    const subs: Array<{ unsubscribe: () => void } | undefined> = [];
    subs.push(
      service.retainCurrentPullRequestStatusPoll?.({
        cwd: "/ws-0",
        headRef: "feat-0",
        pollRemoteUrl: "https://github.com/acme/widgets.git",
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(graphqlQueries).toHaveLength(1);

    // While wave 1 is still in flight, retain 10 more targets staggered by 10ms each.
    for (let i = 1; i <= 10; i += 1) {
      subs.push(
        service.retainCurrentPullRequestStatusPoll?.({
          cwd: `/ws-${i}`,
          headRef: `feat-${i}`,
          pollRemoteUrl: "https://github.com/acme/widgets.git",
        }),
      );
      now += 10;
      await vi.advanceTimersByTimeAsync(10);
    }

    // Still only 1 query in flight — none of the 10 staggered targets launched separate 1-target waves.
    expect(graphqlQueries).toHaveLength(1);

    // Release wave 1 — all 10 staggered targets must coalesce into ONE single batched wave (2 queries total, NOT 11).
    releaseFirstWave();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(graphqlQueries).toHaveLength(2);
    for (let i = 0; i < 10; i += 1) {
      expect(graphqlQueries[1]).toContain(`t${i}: repository(owner: "acme", name: "widgets")`);
    }

    for (const sub of subs) sub?.unsubscribe();
    service.dispose?.();
  });

  it("scopes bare repo view defaults per clone while sharing explicit repo views across clones", async () => {
    const repoViewCalls: Array<{ cwd: string; repo: string | null }> = [];
    const graphqlCalls: Array<{ cwd: string; owner: string; name: string }> = [];
    const service = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => "alice/widgets",
      resolveOriginRepository: async () => "alice/widgets",
      runner: async (args, options) => {
        if (args[0] === "repo" && args[1] === "view") {
          const explicitRepo = args[2]?.startsWith("--") ? null : (args[2] ?? null);
          repoViewCalls.push({ cwd: options.cwd, repo: explicitRepo });
          if (explicitRepo) {
            return {
              stdout: JSON.stringify({
                name: "widgets",
                owner: { login: "alice" },
                parent: { name: "widgets", owner: { login: "upstream" } },
              }),
              stderr: "",
            };
          }
          // Clone A has gh default set to upstream/widgets; clone B has gh default set to alice/widgets.
          const owner = options.cwd === "/clone-a" ? "upstream" : "alice";
          return {
            stdout: JSON.stringify({ name: "widgets", owner: { login: owner } }),
            stderr: "",
          };
        }
        if (args[0] === "api" && args[1] === "graphql") {
          const ownerArg = args.find((arg) => arg.startsWith("owner=")) ?? "";
          const nameArg = args.find((arg) => arg.startsWith("name=")) ?? "";
          const owner = ownerArg.slice("owner=".length);
          const name = nameArg.slice("name=".length);
          graphqlCalls.push({ cwd: options.cwd, owner, name });
          return {
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    number: 42,
                    baseRefName: "main",
                    headRefName: `pr-from-${owner}`,
                    headRepository: {
                      name,
                      url: `https://github.com/${owner}/${name}`,
                      sshUrl: `git@github.com:${owner}/${name}.git`,
                      owner: { login: owner },
                    },
                    headRepositoryOwner: { login: owner },
                    isCrossRepository: false,
                  },
                },
              },
            }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    // Two clones of the same fork (same origin slug) with different gh repo defaults must not collide.
    const targetA = await service.getPullRequestCheckoutTarget({ cwd: "/clone-a", number: 42 });
    const targetB = await service.getPullRequestCheckoutTarget({ cwd: "/clone-b", number: 42 });

    expect(targetA.headOwnerLogin).toBe("upstream");
    expect(targetB.headOwnerLogin).toBe("alice");
    expect(graphqlCalls).toEqual([
      { cwd: "/clone-a", owner: "upstream", name: "widgets" },
      { cwd: "/clone-b", owner: "alice", name: "widgets" },
    ]);

    // Explicit repo views (getReferenceRepository) still dedupe across both clones.
    const refA = await service.getReferenceRepository?.({ cwd: "/clone-a" });
    const refB = await service.getReferenceRepository?.({ cwd: "/clone-b" });
    expect(refA).toBe("upstream/widgets");
    expect(refB).toBe("upstream/widgets");
    expect(repoViewCalls.filter((call) => call.repo === "alice/widgets")).toHaveLength(1);
    expect(repoViewCalls.filter((call) => call.repo === null)).toHaveLength(2);
  });

  it("evicts least-recently-used primary cache, repoView, and per-cwd host/slug entries past their caps", async () => {
    let hostCalls = 0;
    let slugCalls = 0;
    let repoViewCalls = 0;
    let prViewCalls = 0;
    const service = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      now: () => 100,
      resolveRepoHost: async () => {
        hostCalls += 1;
        return "github.com";
      },
      resolveRepoSlug: async () => {
        slugCalls += 1;
        return "acme/repo";
      },
      resolveOriginRepository: async (cwd) => `acme/${cwd.slice(1)}`,
      runner: async (args) => {
        if (args[0] === "repo" && args[1] === "view") {
          repoViewCalls += 1;
          return {
            stdout: JSON.stringify({
              name: "repo",
              owner: { login: "acme" },
              parent: { name: "repo", owner: { login: "upstream" } },
            }),
            stderr: "",
          };
        }
        if (args[0] === "pr" && args[1] === "view") {
          prViewCalls += 1;
          const prNumber = Number(args[2] ?? prViewCalls);
          return {
            stdout: JSON.stringify({
              number: prNumber,
              url: `https://github.com/acme/repo/pull/${prNumber}`,
              title: "PR",
              state: "OPEN",
              isDraft: false,
              baseRefName: "main",
              headRefName: "feat",
              body: null,
              labels: [],
              updatedAt: "2026-12-01T00:00:00Z",
              mergedAt: null,
              statusCheckRollup: [],
              reviewDecision: null,
            }),
            stderr: "",
          };
        }
        return { stdout: "[]", stderr: "" };
      },
    });

    // Overflow per-cwd host cache (512) and default repoViewByKey cache (512) + primary cache (1024).
    const CWD_CAP = 512;
    const CACHE_CAP = 1024;
    for (let i = 0; i < CWD_CAP + 4; i++) {
      await service.getReferenceRepository?.({ cwd: `/repo-${i}` });
    }
    expect(hostCalls).toBe(CWD_CAP + 4);
    expect(repoViewCalls).toBe(CWD_CAP + 4);

    // Most recent cwd stays cached in repoHostByCwd; evicted oldest cwd must re-resolve host.
    await service.isAuthenticated({ cwd: `/repo-${CWD_CAP + 3}` });
    expect(hostCalls).toBe(CWD_CAP + 4);
    await service.isAuthenticated({ cwd: "/repo-0" });
    expect(hostCalls).toBe(CWD_CAP + 5);

    // Overflow primary response cache past 1024 entries (which also evicts earlier getReferenceRepository entries).
    for (let i = 0; i < CACHE_CAP + 4; i++) {
      await service.getPullRequest({
        cwd: `/repo-${i % 10}`,
        number: i + 1,
      });
    }
    const callsAfterFill = prViewCalls;
    // Most recent PR stays cached.
    await service.getPullRequest({
      cwd: `/repo-${(CACHE_CAP + 3) % 10}`,
      number: CACHE_CAP + 4,
    });
    expect(prViewCalls).toBe(callsAfterFill);

    // Oldest PR was evicted and must re-query.
    await service.getPullRequest({
      cwd: "/repo-0",
      number: 1,
    });
    expect(prViewCalls).toBe(callsAfterFill + 1);

    // Evicted repoViewByKey entry for /repo-1 must re-query repo view.
    await service.getReferenceRepository?.({ cwd: "/repo-1" });
    expect(repoViewCalls).toBe(CWD_CAP + 5);
    expect(slugCalls).toBe(0);
  });

  it("drops cached responses when remoteUrl changes on the same cwd", async () => {
    const parentsByRepo: Record<string, { owner: { login: string }; name: string } | null> = {
      "fork-a/widgets": { owner: { login: "upstream-a" }, name: "widgets" },
      "fork-b/widgets": { owner: { login: "upstream-b" }, name: "widgets" },
    };
    const service = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      runner: async (args) => {
        if (args[0] === "repo" && args[1] === "view") {
          const repo = args[2] ?? "";
          const [owner = "", name = ""] = repo.split("/");
          return {
            stdout: JSON.stringify({
              owner: { login: owner },
              name,
              parent: parentsByRepo[repo] ?? null,
              defaultBranchRef: { name: "main" },
            }),
            stderr: "",
          };
        }
        throw new Error(`unexpected gh call: ${args.join(" ")}`);
      },
    });

    await expect(
      service.getReferenceRepository?.({
        cwd: "/repo",
        remoteUrl: "https://github.com/fork-a/widgets.git",
      }),
    ).resolves.toBe("upstream-a/widgets");

    await expect(
      service.getReferenceRepository?.({
        cwd: "/repo",
        remoteUrl: "https://github.com/fork-b/widgets.git",
      }),
    ).resolves.toBe("upstream-b/widgets");
  });
});
