import {
  connectWorkspaceGitToRuntimeStore,
  createWorkspaceRuntimeStore,
} from "./workspace-runtime-store/index.js";
import { projectWorkspaceChangeRequest } from "./workspace-change-request/index.js";
import { isSnapshotHydrated } from "./session/workspace-git-observer/active-workspace-policy.js";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve as resolvePath } from "node:path";
import { createGitFixture } from "../test-utils/git-fixture.js";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import pino from "pino";
import { onTestFinished, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createGiteaService, TeaCommandError } from "../services/gitea-service.js";
import { createGitHubService } from "../services/github-service.js";
import type { CurrentPullRequestStatus, ForgeService } from "../services/forge-service.js";
import { defaultForgeRegistry } from "../services/forge-registry.js";
import {
  getCheckoutDiff as getCheckoutDiffUncached,
  getCheckoutIdentity as getCheckoutIdentityUncached,
  getCheckoutSnapshotFacts as getCheckoutSnapshotFactsUncached,
  getCheckoutStatus as getCheckoutStatusUncached,
  resolveAbsoluteGitDir as resolveAbsoluteGitDirReal,
  type CheckoutDiffCompare,
  type CheckoutDiffResult,
  type CheckoutIdentity,
  type CheckoutSnapshotFacts,
  type CheckoutStatusGit,
  type PullRequestStatusResult,
} from "../utils/checkout-git.js";
import {
  runGitCommand as runGitCommandReal,
  snapshotGitCommandRuntimeMetrics,
} from "../utils/run-git-command.js";
import {
  getWorkspaceGitSelfHealPhaseMs,
  snapshotHasLoadedForge,
  WorkspaceGitServiceImpl,
  type WorkspaceGitRuntimeSnapshot,
} from "./workspace-git-service.js";

const REPO_CWD = resolvePath("/tmp/repo");

function createLogger() {
  const logger = {
    child: () => logger,
    debug: vi.fn(),
    warn: vi.fn(),
  };
  return logger;
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createAsyncSubscription() {
  return {
    updateIgnore: vi.fn(() => Promise.resolve()),
    unsubscribe: vi.fn(() => Promise.resolve()),
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

function createCheckoutFacts(
  cwd: string,
  overrides?: Partial<Extract<CheckoutSnapshotFacts, { isGit: true }>>,
): CheckoutSnapshotFacts {
  return {
    isGit: true,
    worktreeRoot: cwd,
    currentBranch: "main",
    remoteUrl: "https://github.com/acme/repo.git",
    absoluteGitDir: join(cwd, ".git"),
    gitCommonDir: join(cwd, ".git"),
    paseoWorktree: { isPaseoOwnedWorktree: false },
    storedBaseRef: null,
    resolvedBaseRef: "main",
    mainRepoRoot: null,
    comparisonBaseRef: null,
    branchRemoteName: null,
    branchMergeRef: null,
    fetchRemotes: [],
    upstreamStatus: { state: "none" },
    pushTarget: null,
    pullRequestLookupTarget: { headRef: "main" },
    ...overrides,
  };
}

function createCheckoutStatus(
  cwd: string,
  overrides?: Partial<CheckoutStatusGit>,
): CheckoutStatusGit {
  return {
    isGit: true,
    repoRoot: cwd,
    mainRepoRoot: null,
    currentBranch: "main",
    isDirty: false,
    baseRef: "main",
    aheadBehind: { ahead: 0, behind: 0 },
    aheadOfOrigin: 0,
    behindOfOrigin: 0,
    hasRemote: true,
    remoteUrl: "https://github.com/acme/repo.git",
    isPaseoOwnedWorktree: false,
    ...overrides,
  };
}

function createPullRequestStatusResult(title = "Update feature"): PullRequestStatusResult {
  return {
    status: {
      url: "https://github.com/acme/repo/pull/123",
      title,
      state: "open",
      baseRefName: "main",
      headRefName: "feature",
      isMerged: false,
    },
    authState: "authenticated",
    featuresEnabled: true,
    githubFeaturesEnabled: true,
    checkedAt: "2026-04-12T00:00:00.000Z",
  };
}

function createCurrentPullRequestStatus(
  overrides?: Partial<CurrentPullRequestStatus>,
): CurrentPullRequestStatus {
  return {
    number: 14,
    url: "https://forge-self-heal.test/acme/repo/-/merge_requests/14",
    title: "MR self-healed",
    state: "open",
    baseRefName: "main",
    headRefName: "feature",
    isMerged: false,
    mergeable: "UNKNOWN",
    checks: [],
    checksStatus: "none",
    reviewDecision: null,
    ...overrides,
  };
}

function currentPullRequestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 123,
    url: "https://github.com/acme/repo/pull/123",
    title: "Update feature",
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: "feature",
    mergedAt: null,
    statusCheckRollup: [],
    reviewDecision: "REVIEW_REQUIRED",
    ...overrides,
  });
}

interface SnapshotOverrides {
  git?: Partial<WorkspaceGitRuntimeSnapshot["git"]>;
  forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]>;
}

function createBaseSnapshot(cwd: string): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: null,
      currentBranch: "main",
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: false,
      isDirty: false,
      baseRef: "main",
      aheadBehind: { ahead: 0, behind: 0 },
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      hasRemote: true,
      diffStat: { additions: 1, deletions: 0 },
    },
    forge: {
      featuresEnabled: true,
      pullRequest: {
        url: "https://github.com/acme/repo/pull/123",
        title: "Update feature",
        state: "open",
        baseRefName: "main",
        headRefName: "feature",
        isMerged: false,
      },
      error: null,
    },
  };
}

function hasGithubOverride(
  overrides: SnapshotOverrides | undefined,
  key: keyof WorkspaceGitRuntimeSnapshot["forge"],
): boolean {
  return Boolean(overrides?.forge && key in overrides.forge);
}

function resolveSnapshotForge(
  base: WorkspaceGitRuntimeSnapshot,
  overrides: SnapshotOverrides | undefined,
): string | undefined {
  if (hasGithubOverride(overrides, "forge")) {
    return overrides?.forge?.forge;
  }

  const remoteUrl = overrides?.git?.remoteUrl ?? base.git.remoteUrl;
  const explicitlyUnavailable =
    overrides?.forge?.featuresEnabled === false && overrides.forge.pullRequest === null;
  if (explicitlyUnavailable || !remoteUrl) {
    return undefined;
  }

  return "github";
}

function resolveSnapshotPullRequest(
  base: WorkspaceGitRuntimeSnapshot,
  overrides: SnapshotOverrides | undefined,
): WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"] {
  if (hasGithubOverride(overrides, "pullRequest")) {
    return overrides?.forge?.pullRequest ?? null;
  }

  return base.forge.pullRequest;
}

function resolveSnapshotError(
  base: WorkspaceGitRuntimeSnapshot,
  overrides: SnapshotOverrides | undefined,
): WorkspaceGitRuntimeSnapshot["forge"]["error"] {
  if (hasGithubOverride(overrides, "error")) {
    return overrides?.forge?.error ?? null;
  }

  return base.forge.error;
}

function createSnapshot(cwd: string, overrides?: SnapshotOverrides): WorkspaceGitRuntimeSnapshot {
  const base = createBaseSnapshot(cwd);

  const featuresEnabled = overrides?.forge?.featuresEnabled ?? base.forge.featuresEnabled;
  const authState =
    overrides?.forge?.authState ?? (featuresEnabled ? "authenticated" : "no_remote");
  const forge = resolveSnapshotForge(base, overrides);
  return {
    cwd,
    git: {
      ...base.git,
      ...overrides?.git,
    },
    forge: {
      ...base.forge,
      ...overrides?.forge,
      featuresEnabled,
      authState,
      ...(forge ? { forge } : {}),
      pullRequest: resolveSnapshotPullRequest(base, overrides),
      error: resolveSnapshotError(base, overrides),
      ...(authState === "authenticated" ? { checkedAt: "2026-04-12T00:00:00.000Z" } : {}),
    },
    // Every remote these fixtures use is on github.com.
    ...(forge ? { forgeWeb: { host: "github.com" } } : {}),
  };
}

function createGitHubServiceStub(): ForgeService {
  return {
    listPullRequests: vi.fn(async () => []),
    listIssues: vi.fn(async () => []),
    searchIssuesAndPrs: vi.fn(async () => ({
      items: [],
      featuresEnabled: true,
      githubFeaturesEnabled: true,
    })),
    getPullRequest: vi.fn(async () => ({
      number: 1,
      title: "PR",
      url: "https://github.com/acme/repo/pull/1",
      state: "OPEN",
      body: null,
      baseRefName: "main",
      headRefName: "feature",
      labels: [],
    })),
    getPullRequestHeadRef: vi.fn(async () => "feature"),
    getPullRequestCheckoutTarget: vi.fn(async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: "feature",
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
      headTrust: { trusted: true },
    })),
    getCurrentPullRequestStatus: vi.fn(async () => null),
    // The real GitHub adapter drives PR status through a retained poll rather than
    // the generic poll, so the stub mirrors that capability (a no-op subscription)
    // to keep the resolver/poll path faithful.
    retainCurrentPullRequestStatusPoll: vi.fn(() => ({ unsubscribe: vi.fn() })),
    getPullRequestTimeline: vi.fn(async () => ({
      pullRequest: null,
      events: [],
    })),
    createPullRequest: vi.fn(async () => ({
      url: "https://github.com/acme/repo/pull/1",
      number: 1,
    })),
    mergePullRequest: vi.fn(async () => ({ success: true })),
    isAuthenticated: vi.fn(async () => true),
    invalidate: vi.fn(),
  };
}

interface CreateServiceOptions {
  getCheckoutIdentity?: typeof getCheckoutIdentityUncached;
  subscribe?: ReturnType<typeof vi.fn>;
  getCheckoutSnapshotFacts?: ReturnType<typeof vi.fn>;
  getCheckoutStatus?: ReturnType<typeof vi.fn>;
  getCheckoutShortstat?: ReturnType<typeof vi.fn>;
  getCheckoutWorktreeState?: ReturnType<typeof vi.fn>;
  getPullRequestStatus?: ReturnType<typeof vi.fn>;
  getCheckoutDiff?: ReturnType<typeof vi.fn>;
  resolveBranchCheckout?: ReturnType<typeof vi.fn>;
  listBranchSuggestions?: ReturnType<typeof vi.fn>;
  listPaseoWorktrees?: ReturnType<typeof vi.fn>;
  github?: ForgeService;
  resolveAbsoluteGitDir?: ReturnType<typeof vi.fn>;
  hasOriginRemote?: ReturnType<typeof vi.fn>;
  runGitFetch?: ReturnType<typeof vi.fn>;
  runGitCommand?: ReturnType<typeof vi.fn>;
  now?: () => Date;
  getWorkspaceGitSelfHealPhaseMs?: (cwd: string) => number;
}

function buildDefaultServiceDeps() {
  return {
    subscribe: vi.fn(async () => ({
      updateIgnore: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
    })),
    getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => createCheckoutFacts(cwd)),
    getCheckoutRefDerivedState: vi.fn(async (_cwd, facts, current) => ({
      ...current,
      upstreamStatus: facts.upstreamStatus,
    })),
    getCheckoutStatus: vi.fn(async (cwd: string) => createCheckoutStatus(cwd)),
    getCheckoutIdentity: vi.fn(
      async (cwd: string): Promise<CheckoutIdentity> => ({
        isGit: true as const,
        gitCommonDir: null,
        repoRoot: cwd,
        mainRepoRoot: null,
        currentBranch: "main",
        remoteUrl: "https://github.com/acme/repo.git",
        isPaseoOwnedWorktree: false,
      }),
    ),
    readCheckoutCoverageState: vi.fn(async () => ({
      headOid: null,
      branchHead: "main",
      isDetached: false,
      isUnborn: false,
      upstreamName: null,
      upstreamGone: false,
      upstreamAheadBehind: null,
      isDirty: false,
      hasUntracked: false,
    })),
    getCheckoutShortstat: vi.fn(async () => ({
      additions: 1,
      deletions: 0,
    })),
    getCheckoutWorktreeState: vi.fn(),
    getPullRequestStatus: vi.fn(async () => createPullRequestStatusResult()),
    getCheckoutDiff: vi.fn(async () => ({ diff: "", structured: [] })),
    resolveBranchCheckout: vi.fn(async () => ({ kind: "not-found" })),
    listBranchSuggestions: vi.fn(async () => []),
    listPaseoWorktrees: vi.fn(async () => []),
    forgeOverrides: { github: createGitHubServiceStub() },
    resolveAbsoluteGitDir: vi.fn(async () => join(REPO_CWD, ".git")),
    hasOriginRemote: vi.fn(async () => false),
    runGitFetch: vi.fn(async () => {
      await createDeferred<void>().promise;
      return { changes: [], failures: [] };
    }),
    runGitCommand: vi.fn(async () => ({
      stdout: `${REPO_CWD}\n`,
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    })),
    getWorkspaceGitSelfHealPhaseMs: vi.fn(() => 30_000),
    createWatcherLivenessCanary: vi.fn(() => ({
      path: "",
      filterEvents: (events) => events,
      verify: vi.fn(async () => {}),
    })),
    workspaceFolderExists: vi.fn(async () => true),
    now: () => new Date("2026-04-12T00:00:00.000Z"),
  };
}

function buildServiceDeps(options?: CreateServiceOptions) {
  const { github, ...rest } = options ?? {};
  const defaults = buildDefaultServiceDeps();
  const deps = {
    ...defaults,
    ...rest,
    forgeOverrides: github ? { github } : defaults.forgeOverrides,
  };
  deps.getCheckoutWorktreeState =
    options?.getCheckoutWorktreeState ??
    vi.fn(async (cwd: string) => {
      const status = await deps.getCheckoutStatus(cwd);
      if (!status.isGit) {
        throw new Error("Expected a git checkout");
      }
      return {
        isDirty: status.isDirty,
        diffStat: await deps.getCheckoutShortstat(),
      };
    });
  return deps;
}

function createService(options?: CreateServiceOptions) {
  return new WorkspaceGitServiceImpl({
    logger: createLogger() as never,
    paseoHome: "/tmp/paseo-test",
    deps: buildServiceDeps(options),
  });
}

describe("WorkspaceGitServiceImpl primitive refresh entrypoint", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("getCheckout surfaces an unexpected Git read failure", async () => {
    const service = createService({
      getCheckoutIdentity: vi.fn(async (): Promise<CheckoutIdentity> => {
        throw new Error("Git read failed");
      }),
    });

    await expect(service.getCheckout(REPO_CWD)).rejects.toThrow("Git read failed");

    service.dispose();
  });

  test("getCheckout starts no Git command once its signal aborts", async () => {
    const controller = new AbortController();
    const reason = new Error("caller is gone");
    let commandOutcome: unknown;
    const service = createService({
      getCheckoutIdentity: async (_cwd, context): Promise<CheckoutIdentity> => {
        // Aborts mid-read, so the command is what has to notice. Its directory exists, so only the
        // signal can keep it from running.
        controller.abort(reason);
        commandOutcome = await context
          ?.runGitCommand?.(["version"], { cwd: process.cwd() })
          .catch((error: unknown) => error);
        return { isGit: false };
      },
    });

    await expect(service.getCheckout(REPO_CWD, { signal: controller.signal })).rejects.toBe(reason);

    expect(commandOutcome).toBe(reason);
    service.dispose();
  });

  test("getCheckout rejects an answer that outlived its signal instead of refreshing", async () => {
    const controller = new AbortController();
    const reason = new Error("caller is gone");
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => createCheckoutFacts(cwd));
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutIdentity: async (): Promise<CheckoutIdentity> => {
        controller.abort(reason);
        return { isGit: false };
      },
    });
    await service.getSnapshot(REPO_CWD, { includeForge: false });
    const readsBefore = getCheckoutSnapshotFacts.mock.calls.length;

    await expect(service.getCheckout(REPO_CWD, { signal: controller.signal })).rejects.toBe(reason);

    expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(readsBefore);

    service.dispose();
  });

  test("getSnapshot returns the current snapshot without shelling out", async () => {
    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });

    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD),
    );
    nowMs += 1_000;
    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD),
    );

    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("attributes Git commands submitted by a workspace refresh", async () => {
    const { dir: repoDir } = await createGitFixture();
    snapshotGitCommandRuntimeMetrics();
    const service = createService({
      getCheckoutSnapshotFacts: getCheckoutSnapshotFactsUncached as never,
      getCheckoutStatus: getCheckoutStatusUncached as never,
    });

    try {
      await service.getSnapshot(repoDir, {
        includeForge: true,
        force: true,
        reason: "provenance-test",
      });

      const metrics = snapshotGitCommandRuntimeMetrics();
      expect(metrics.submitted).toBeGreaterThan(0);
      expect(metrics.provenanceTop).toEqual([
        ["workspace-refresh:provenance-test", metrics.submitted],
      ]);
    } finally {
      service.dispose();
    }
  });

  test("getSnapshot cold-loads when no snapshot exists yet with one shell burst", async () => {
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const getCheckoutShortstat = vi.fn(async () => ({ additions: 1, deletions: 0 }));
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({
      getCheckoutStatus,
      getCheckoutShortstat,
      getPullRequestStatus,
    });

    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD),
    );

    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    expect(getCheckoutShortstat).toHaveBeenCalledTimes(1);
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("getSnapshot reports an unresolved self-hosted remote as neutral unauthenticated", async () => {
    vi.useRealTimers();
    const previousPath = process.env.PATH;
    const emptyPathDir = createTempDirSync("workspace-git-no-forge-cli-");
    process.env.PATH = emptyPathDir;
    const remoteUrl = "https://git.internal/acme/repo.git";
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) =>
        createCheckoutFacts(cwd, {
          remoteUrl,
        }),
      ),
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          remoteUrl,
        }),
      ),
      getPullRequestStatus,
    });

    try {
      const snapshot = await service.getSnapshot(REPO_CWD, { includeForge: true });
      expect(snapshot).toMatchObject({
        forge: {
          featuresEnabled: false,
          authState: "unauthenticated",
          forge: "git.internal",
          pullRequest: null,
          error: null,
        },
      });
      // No sign-in was checked, so SDK clients must not be told that one is missing.
      expect(projectWorkspaceChangeRequest("worktree", snapshot)).toEqual({
        status: "error",
        message: expect.stringContaining("git.internal"),
        last: null,
      });
      expect(getPullRequestStatus).not.toHaveBeenCalled();
    } finally {
      service.dispose();
      if (previousPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = previousPath;
      }
    }
  });

  test("registerWorkspace returns a subscription without waiting for a cold snapshot", async () => {
    const checkoutStatusDeferred = createDeferred<CheckoutStatusGit>();
    const getCheckoutStatus = vi.fn(async () => checkoutStatusDeferred.promise);
    const service = createService({ getCheckoutStatus });
    const listener = vi.fn();

    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);

    expect(subscription).toEqual({ unsubscribe: expect.any(Function) });
    expect(getCheckoutStatus).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(listener.mock.lastCall?.[0] ?? null).toBeNull();

    await vi.waitFor(() => {
      expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    });
    await flushPromises();
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    expect(listener.mock.lastCall?.[0] ?? null).toBeNull();

    checkoutStatusDeferred.resolve(createCheckoutStatus(REPO_CWD));

    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toMatchObject(
      createSnapshot(REPO_CWD),
    );
    expect(listener.mock.lastCall?.[0] ?? null).toMatchObject(createSnapshot(REPO_CWD));

    subscription.unsubscribe();
    service.dispose();
  });

  test("forced getSnapshot bypasses the internal min-gap and re-shells", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });

    await service.getSnapshot(REPO_CWD, { includeForge: true });
    nowMs = 1;
    await service.getSnapshot(REPO_CWD, { includeForge: true, force: true, reason: "test" });

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("forced getSnapshot emits even when the fingerprint matches", async () => {
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({ getCheckoutStatus });
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    const listener = vi.fn();
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);

    await service.getSnapshot(REPO_CWD, { includeForge: true, force: true, reason: "test" });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(createSnapshot(REPO_CWD));

    subscription.unsubscribe();
    service.dispose();
  });

  test("non-forced refresh with a matching fingerprint does not emit", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, { remoteUrl: null }),
    );
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    const listener = vi.fn();
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);

    nowMs = 3_000;
    await service.refresh(REPO_CWD);

    expect(listener).not.toHaveBeenCalled();

    subscription.unsubscribe();
    service.dispose();
  });

  test("two concurrent getSnapshot calls produce one shell burst and share the result", async () => {
    const checkoutStatusDeferred = createDeferred<CheckoutStatusGit>();
    const getCheckoutStatus = vi.fn(async () => checkoutStatusDeferred.promise);
    const service = createService({ getCheckoutStatus });

    const first = service.getSnapshot(REPO_CWD, { includeForge: true });
    const second = service.getSnapshot(join(REPO_CWD, "."), { includeForge: true });
    await vi.waitFor(() => {
      expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    });
    await flushPromises();
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    checkoutStatusDeferred.resolve(createCheckoutStatus(REPO_CWD));

    await expect(Promise.all([first, second])).resolves.toEqual([
      createSnapshot(REPO_CWD),
      createSnapshot(REPO_CWD),
    ]);
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("non-forced getSnapshot returns the current snapshot during an in-flight refresh", async () => {
    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    const refreshStatus = createDeferred<CheckoutStatusGit>();
    const getCheckoutStatus = vi
      .fn<(cwd: string) => Promise<CheckoutStatusGit>>()
      .mockImplementationOnce(async (cwd: string) => createCheckoutStatus(cwd))
      .mockImplementationOnce(async () => {
        const status = await refreshStatus.promise;
        return { ...status, currentBranch: "feature" };
      });
    const getCheckoutShortstat = vi.fn(async () => ({ additions: 4, deletions: 2 }));
    const service = createService({
      getCheckoutStatus,
      getCheckoutShortstat,
      now: () => new Date(nowMs),
    });

    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD, {
        git: { diffStat: { additions: 4, deletions: 2 } },
      }),
    );

    const initialSnapshot = createSnapshot(REPO_CWD, {
      git: { diffStat: { additions: 4, deletions: 2 } },
    });

    nowMs += 3_000;
    const refresh = service.refresh(REPO_CWD);
    await flushPromises();
    const directRead = service.getSnapshot(REPO_CWD, { includeForge: true });

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);
    expect(getCheckoutShortstat).toHaveBeenCalledTimes(1);
    await expect(directRead).resolves.toEqual(initialSnapshot);

    refreshStatus.resolve(createCheckoutStatus(REPO_CWD, { currentBranch: "feature" }));
    await refresh;
    // A branch change resets the PR status but not where the same remote lives on the web.
    expect(await service.getSnapshot(REPO_CWD, { includeForge: true })).toEqual({
      ...createSnapshot(REPO_CWD, {
        git: {
          currentBranch: "feature",
          diffStat: { additions: 4, deletions: 2 },
        },
        forge: {
          featuresEnabled: false,
          pullRequest: null,
          error: null,
        },
      }),
      forgeWeb: { host: "github.com" },
    });
    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);
    expect(getCheckoutShortstat).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("five ref-watch-triggered refreshes within debounce produce one shell burst", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    nowMs = 3_000;
    for (let index = 0; index < 5; index += 1) {
      service.scheduleRefreshForCwd(REPO_CWD);
    }
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("a forced call during an in-flight non-forced refresh queues one forced re-run", async () => {
    let nowMs = 0;
    const secondRefresh = createDeferred<CheckoutStatusGit>();
    const getCheckoutStatus = vi
      .fn<() => Promise<CheckoutStatusGit>>()
      .mockImplementationOnce(async () => createCheckoutStatus(REPO_CWD))
      .mockImplementationOnce(async () => secondRefresh.promise)
      .mockImplementation(async () => createCheckoutStatus(REPO_CWD));
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    nowMs = 3_000;
    const refreshPromise = service.refresh(REPO_CWD);
    await flushPromises();
    const forcedPromise = service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "test",
    });
    const duplicateForcedPromise = service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "test",
    });
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);

    secondRefresh.resolve(createCheckoutStatus(REPO_CWD));
    await Promise.all([refreshPromise, forcedPromise, duplicateForcedPromise]);

    expect(getCheckoutStatus).toHaveBeenCalledTimes(3);

    service.dispose();
  });

  test("a forced call during an in-flight forced refresh does not queue another re-run", async () => {
    const forcedRefresh = createDeferred<CheckoutStatusGit>();
    const getCheckoutStatus = vi
      .fn<() => Promise<CheckoutStatusGit>>()
      .mockImplementationOnce(async () => createCheckoutStatus(REPO_CWD))
      .mockImplementationOnce(async () => forcedRefresh.promise);
    const service = createService({ getCheckoutStatus });
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    const first = service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "test",
    });
    await flushPromises();
    const second = service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "test",
    });
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);

    forcedRefresh.resolve(createCheckoutStatus(REPO_CWD));
    await Promise.all([first, second]);

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("a forced GitHub-inclusive call during an in-flight forced git refresh queues a GitHub refresh", async () => {
    const forcedGitRefresh = createDeferred<CheckoutStatusGit>();
    const getCheckoutStatus = vi
      .fn<() => Promise<CheckoutStatusGit>>()
      .mockImplementationOnce(async () => forcedGitRefresh.promise)
      .mockImplementation(async () => createCheckoutStatus(REPO_CWD));
    const getPullRequestStatus = vi.fn(async () =>
      createPullRequestStatusResult("Fresh validation PR"),
    );
    const service = createService({ getCheckoutStatus, getPullRequestStatus });

    const gitRefresh = service.getSnapshot(REPO_CWD, {
      force: true,
      includeForge: false,
      reason: "watch",
    });
    await flushPromises();

    const validationRefresh = service.getSnapshot(REPO_CWD, {
      force: true,
      includeForge: true,
      reason: "merge-pr-validation",
    });
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    forcedGitRefresh.resolve(createCheckoutStatus(REPO_CWD));

    await expect(validationRefresh).resolves.toEqual(
      createSnapshot(REPO_CWD, {
        forge: {
          pullRequest: {
            url: "https://github.com/acme/repo/pull/123",
            title: "Fresh validation PR",
            state: "open",
            baseRefName: "main",
            headRefName: "feature",
            isMerged: false,
          },
        },
      }),
    );
    await gitRefresh;

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(getPullRequestStatus).toHaveBeenCalledWith(
      REPO_CWD,
      expect.anything(),
      {
        force: true,
        reason: "merge-pr-validation",
        remoteUrl: "https://github.com/acme/repo.git",
      },
      expect.anything(),
    );

    service.dispose();
  });

  test("ref-watch firing during an in-flight forced refresh does not produce an extra shell burst", async () => {
    const forcedRefresh = createDeferred<CheckoutStatusGit>();
    const getCheckoutStatus = vi
      .fn<() => Promise<CheckoutStatusGit>>()
      .mockImplementationOnce(async () => createCheckoutStatus(REPO_CWD))
      .mockImplementationOnce(async () => forcedRefresh.promise);
    const service = createService({ getCheckoutStatus });
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    const forcePromise = service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "test",
    });
    await flushPromises();
    service.scheduleRefreshForCwd(REPO_CWD);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();

    forcedRefresh.resolve(createCheckoutStatus(REPO_CWD));
    await forcePromise;

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("internal min-gap throttles back-to-back non-forced refreshes", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    nowMs = 3_000;
    await service.refresh(REPO_CWD);
    nowMs = 3_001;
    await service.refresh(REPO_CWD);

    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("non-forced getSnapshot keeps returning the current snapshot after time passes", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    nowMs = 16_000;
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("quiet observed workspaces do not refresh git on the observation re-ensure timer", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({
      getCheckoutStatus,
      getPullRequestStatus,
      now: () => new Date(nowMs),
    });
    const initialSnapshotReady = createDeferred<void>();
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, () => {
      initialSnapshotReady.resolve();
    });
    await initialSnapshotReady.promise;

    nowMs = 120_000;
    await vi.advanceTimersByTimeAsync(120_000);
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    expect(getPullRequestStatus).not.toHaveBeenCalled();

    subscription.unsubscribe();
    service.dispose();
  });

  test("observation re-ensure phase is stable across process restarts", () => {
    expect(getWorkspaceGitSelfHealPhaseMs("/tmp/repo")).toBe(54_185);
    expect(getWorkspaceGitSelfHealPhaseMs("/tmp/staggered-repo")).toBe(9_817);
  });

  test("observation re-ensure retries setup even when the git snapshot is still recent", async () => {
    let nowMs = 0;
    const getCheckoutSnapshotFacts = vi
      .fn<(cwd: string) => Promise<CheckoutSnapshotFacts>>()
      .mockRejectedValueOnce(new Error("git facts temporarily unavailable"))
      .mockImplementation(async (cwd: string) => createCheckoutFacts(cwd, { remoteUrl: null }));
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, { remoteUrl: null }),
    );
    const subscribe = vi.fn(async () => createAsyncSubscription());
    const readCheckoutCoverageState = vi.fn(async () => ({
      headOid: null,
      branchHead: "main",
      isDetached: false,
      isUnborn: false,
      upstreamName: null,
      upstreamGone: false,
      upstreamAheadBehind: null,
      isDirty: false,
      hasUntracked: false,
    }));
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutStatus,
      readCheckoutCoverageState,
      subscribe,
      now: () => new Date(nowMs),
    });

    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await vi.waitFor(() => {
      expect(getCheckoutSnapshotFacts).toHaveBeenCalled();
      expect(service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
      expect(service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
    });

    expect(getCheckoutSnapshotFacts).toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();

    nowMs = 30_000;
    await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "recovered-git-read",
    });
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    expect(subscribe).not.toHaveBeenCalled();

    nowMs = 60_000;
    await vi.advanceTimersByTimeAsync(60_000);
    await flushPromises();

    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2));
    // Setup itself does no snapshot read; once the watcher covers the tree, the
    // lightweight coverage probe verifies state without a redundant full checkout read.
    await vi.waitFor(() => expect(readCheckoutCoverageState).toHaveBeenCalledTimes(1));
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    subscription.unsubscribe();
    service.dispose();
  });

  test("stale workspace watcher callbacks do not refresh after unsubscribe", async () => {
    const watchCallbacks: Array<{
      path: string;
      callback: (error: Error | null, events: Array<{ path: string; type: "update" }>) => void;
    }> = [];
    const subscribe = vi.fn(
      async (watchPath: string, callback: (typeof watchCallbacks)[number]["callback"]) => {
        watchCallbacks.push({ path: watchPath, callback });
        return createAsyncSubscription();
      },
    );
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      resolveAbsoluteGitDir: vi.fn(async () => join(REPO_CWD, ".git")),
      subscribe,
    });

    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await flushPromises();

    await vi.waitFor(() => {
      expect(watchCallbacks.length).toBeGreaterThan(0);
    });
    const workingTreeCallback = watchCallbacks.find((entry) => entry.path === REPO_CWD)?.callback;
    expect(workingTreeCallback).toBeTypeOf("function");
    const callsBeforeStaleCallback = getCheckoutStatus.mock.calls.length;

    subscription.unsubscribe();
    workingTreeCallback?.(null, [{ path: join(REPO_CWD, "file.ts"), type: "update" }]);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(callsBeforeStaleCallback);

    service.dispose();
  });

  test("stale GitHub poll callbacks do not refresh after unsubscribe", async () => {
    let pollStatus: (() => void) | null = null;
    const pollUnsubscribe = vi.fn();
    const github = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll: vi.fn((options: { onStatus: () => void }) => {
        pollStatus = options.onStatus;
        return { unsubscribe: pollUnsubscribe };
      }),
    };
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      github,
    });

    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await flushPromises();

    await vi.waitFor(() => {
      expect(github.retainCurrentPullRequestStatusPoll).toHaveBeenCalledTimes(1);
    });
    const callsBeforeStaleCallback = getCheckoutStatus.mock.calls.length;

    subscription.unsubscribe();
    pollStatus?.();
    await flushPromises();

    expect(pollUnsubscribe).toHaveBeenCalledTimes(1);
    expect(getCheckoutStatus).toHaveBeenCalledTimes(callsBeforeStaleCallback);

    service.dispose();
  });

  test("subscription starts GitHub self-heal reads within the fast poll window", async () => {
    let nowMs = 0;
    const githubReadCalls: Array<{ reason: string | undefined; tickMs: number }> = [];
    const github = createGitHubService({
      ttlMs: 0,
      runner: vi.fn(async () => ({
        stdout: currentPullRequestJson({
          statusCheckRollup: [{ __typename: "StatusContext", context: "ci", state: "PENDING" }],
        }),
        stderr: "",
      })),
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => null,
      now: () => nowMs,
    });
    const getCurrentPullRequestStatus = github.getCurrentPullRequestStatus.bind(github);
    github.getCurrentPullRequestStatus = vi.fn(
      async (options): Promise<CurrentPullRequestStatus | null> => {
        githubReadCalls.push({ reason: options.reason, tickMs: nowMs });
        return getCurrentPullRequestStatus(options);
      },
    );
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, { currentBranch: "feature" }),
    );
    const service = createService({
      getCheckoutStatus,
      github,
      now: () => new Date(nowMs),
    });
    const listener = vi.fn();
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    const gitReadsAfterInitialSnapshot = getCheckoutStatus.mock.calls.length;

    nowMs = 20_000;
    await vi.advanceTimersByTimeAsync(20_000);
    await flushPromises();

    expect(githubReadCalls).toContainEqual({
      reason: "self-heal-github",
      tickMs: 20_000,
    });
    expect(getCheckoutStatus).toHaveBeenCalledTimes(gitReadsAfterInitialSnapshot);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        forge: expect.objectContaining({
          pullRequest: expect.objectContaining({
            checksStatus: "pending",
          }),
        }),
      }),
    );

    subscription.unsubscribe();
    service.dispose();
    github.dispose?.();
  });

  test("GitHub self-heal polling uses the fork PR head branch instead of the owner-prefixed local branch", async () => {
    const retainCurrentPullRequestStatusPoll = vi.fn(() => ({ unsubscribe: vi.fn() }));
    const github = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll,
    };
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) =>
      createCheckoutFacts(cwd, {
        currentBranch: "fork-owner/open-button-targets-active-file",
        branchRemoteName: "paseo-pr-1285",
        branchMergeRef: "refs/heads/open-button-targets-active-file",
        pullRequestLookupTarget: {
          headRef: "open-button-targets-active-file",
          headRepositoryOwner: "fork-owner",
        },
      }),
    );
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, {
        currentBranch: "fork-owner/open-button-targets-active-file",
        remoteUrl: "git@github.com:getpaseo/paseo.git",
      }),
    );
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutStatus,
      github,
    });

    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await flushPromises();

    await vi.waitFor(() => {
      expect(retainCurrentPullRequestStatusPoll).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: REPO_CWD,
          headRef: "open-button-targets-active-file",
          headRepositoryOwner: "fork-owner",
        }),
      );
    });

    subscription.unsubscribe();
    service.dispose();
  });

  test("settled GitHub self-heal reads stay on the slow poll window without refreshing git", async () => {
    let nowMs = 0;
    const githubReadCalls: Array<{ reason: string | undefined; tickMs: number }> = [];
    const runner = vi.fn(async () => ({
      stdout: currentPullRequestJson(),
      stderr: "",
    }));
    const github = createGitHubService({
      ttlMs: 0,
      runner,
      resolveGhPath: async () => "/usr/bin/gh",
      resolveRepoHost: async () => null,
      resolveRepoSlug: async () => null,
      now: () => nowMs,
    });
    const getCurrentPullRequestStatus = github.getCurrentPullRequestStatus.bind(github);
    github.getCurrentPullRequestStatus = vi.fn(
      async (options): Promise<CurrentPullRequestStatus | null> => {
        githubReadCalls.push({ reason: options.reason, tickMs: nowMs });
        return getCurrentPullRequestStatus(options);
      },
    );
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, { currentBranch: "feature" }),
    );
    const service = createService({
      getCheckoutStatus,
      github,
      now: () => new Date(nowMs),
    });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await flushPromises();
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => {
      expect(githubReadCalls).toContainEqual({
        reason: "self-heal-github",
        tickMs: 0,
      });
    });
    await flushPromises();
    const gitReadsAfterInitialSnapshot = getCheckoutStatus.mock.calls.length;

    nowMs = 20_000;
    await vi.advanceTimersByTimeAsync(20_000);
    await flushPromises();

    expect(githubReadCalls).not.toContainEqual({
      reason: "self-heal-github",
      tickMs: 20_000,
    });
    expect(getCheckoutStatus).toHaveBeenCalledTimes(gitReadsAfterInitialSnapshot);

    nowMs = 120_000;
    await vi.advanceTimersByTimeAsync(100_000);
    await flushPromises();

    expect(githubReadCalls).toContainEqual({
      reason: "self-heal-github",
      tickMs: 120_000,
    });

    subscription.unsubscribe();
    service.dispose();
    github.dispose?.();
  });

  test("subscription self-heal polls a resolved non-GitHub forge for PR status", async () => {
    const forge = {
      ...createGitHubServiceStub(),
      // A non-GitHub forge has no retained poll, so it uses the generic poll path.
      retainCurrentPullRequestStatusPoll: undefined,
      getCurrentPullRequestStatus: vi.fn(async () => createCurrentPullRequestStatus()),
    };
    const unregister = defaultForgeRegistry.register("gitlab-test", {
      createService: () => forge,
      matchesHost: (host) => host === "forge-self-heal.test",
    });
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) =>
      createCheckoutFacts(cwd, {
        currentBranch: "feature",
        remoteUrl: "https://forge-self-heal.test/acme/repo.git",
        pullRequestLookupTarget: {
          headRef: "feature",
          headSha: "1111111111111111111111111111111111111111",
        },
      }),
    );
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, {
        currentBranch: "feature",
        remoteUrl: "https://forge-self-heal.test/acme/repo.git",
      }),
    );
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutStatus,
    });
    const listener = vi.fn();

    try {
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);
      await flushPromises();

      await vi.advanceTimersByTimeAsync(120_000);
      await flushPromises();

      expect(forge.getCurrentPullRequestStatus).toHaveBeenCalledWith({
        cwd: REPO_CWD,
        headRef: "feature",
        headSha: "1111111111111111111111111111111111111111",
        reason: "self-heal-forge-pr-status",
        pollRemoteUrl: "https://forge-self-heal.test/acme/repo.git",
      });
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          forge: expect.objectContaining({
            forge: "gitlab-test",
            pullRequest: expect.objectContaining({
              title: "MR self-healed",
            }),
          }),
        }),
      );

      subscription.unsubscribe();
    } finally {
      service.dispose();
      unregister();
    }
  });

  test.each(["healthy", "retry-after", "cli-error"] as const)(
    "Forgejo self-heal shares repository reads and host cooldowns (%s)",
    async (scenario) => {
      const host = "forgejo-status.test";
      const origin = `https://${host}`;
      const worktree = (branch: string) => join(REPO_CWD, branch);
      const branches = ["one", "two", "three"] as const;
      const repoFor = (cwd: string) =>
        ["four", "five"].includes(basename(cwd)) ? "other" : "repo";
      const remoteFor = (cwd: string) => `${origin}/acme/${repoFor(cwd)}.git`;
      const reads: string[] = [];
      const statusRequests: string[] = [];
      let rejectionSent = false;
      let revision = 1;
      const pull = (
        repo: string,
        branch: string,
        number: number,
        state: string,
        merged = false,
      ) => ({
        number,
        html_url: `${origin}/acme/${repo}/pulls/${number}`,
        title: `${branch} v${revision}`,
        state,
        merged,
        head: { ref: branch, sha: String(number).repeat(40) },
        base: { ref: "main" },
      });
      const forge = createGiteaService({
        resolveTeaPath: async () => "/fake/tea",
        resolveRemoteUrl: async (cwd) => remoteFor(cwd),
        now: () => Date.now(),
        runner: async (args, { cwd }) => {
          const repo = repoFor(cwd);
          const endpoint = args.at(-1) ?? "";
          const includesHeaders = args.includes("-i");
          const cliList = args[0] === "pr" && args[1] === "list";
          const open = cliList || endpoint.includes("state=open");
          const terminal = endpoint.includes("state=all");
          const json = (data: unknown) => ({
            stdout: (includesHeaders ? "HTTP/1.1 200 OK\r\n\r\n" : "") + JSON.stringify(data),
            stderr: "",
          });
          if (includesHeaders || cliList || terminal) statusRequests.push(endpoint);
          if (!open && !terminal) {
            if (endpoint.includes("/commits/"))
              return json({ state: "", statuses: [], total_count: 0 });
            if (endpoint.includes("/actions/")) return json({ workflow_runs: [], total_count: 0 });
            return json({ full_name: `acme/${repo}`, default_branch: "main" });
          }

          reads.push(`${repo}:${open ? "open" : "terminal"}`);
          if (scenario !== "healthy" && !rejectionSent) {
            rejectionSent = true;
            if (scenario === "retry-after" && includesHeaders) {
              return {
                stdout: "{}",
                stderr:
                  "agent-vault: routing HTTP/HTTPS through MITM proxy (<agent-vault-proxy>:14322)\n" +
                  "agent-vault: agent-vault connected. Starting /usr/bin/env...\n\n" +
                  "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 19\r\n\r\n",
              };
            }
            throw new TeaCommandError({ args, cwd, exitCode: 1, stderr: "Too Many Requests" });
          }
          if (terminal)
            return json([pull(repo, "two", 2, "closed", true), pull(repo, "three", 3, "closed")]);
          if (repo === "other")
            return json([pull(repo, "four", 4, "open"), pull(repo, "five", 5, "open")]);

          const item = pull(repo, "one", 1, "open");
          return json(
            cliList
              ? [
                  {
                    index: "1",
                    state: "open",
                    title: item.title,
                    url: item.html_url,
                    head: item.head.ref,
                  },
                ]
              : [item],
          );
        },
      });
      const unregister = defaultForgeRegistry.register("forgejo-status-test", {
        createService: () => forge,
        matchesHost: (candidate) => candidate === host,
      });
      const service = createService({
        getCheckoutSnapshotFacts: async (cwd) =>
          createCheckoutFacts(cwd, {
            currentBranch: basename(cwd),
            remoteUrl: remoteFor(cwd),
            pullRequestLookupTarget: { headRef: basename(cwd) },
          }),
        getCheckoutStatus: async (cwd) =>
          createCheckoutStatus(cwd, { currentBranch: basename(cwd), remoteUrl: remoteFor(cwd) }),
      });
      const statuses = new Map<string, WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]>();
      const observe = (branch: string) =>
        service.registerWorkspace({ cwd: worktree(branch) }, (snapshot) => {
          statuses.set(branch, snapshot.forge.pullRequest);
        });
      const expectStatuses = (version: number) => {
        expect(
          branches.map((branch) => [statuses.get(branch)?.state, statuses.get(branch)?.title]),
        ).toEqual([
          ["open", `one v${version}`],
          ["merged", `two v${version}`],
          ["closed", `three v${version}`],
        ]);
      };
      try {
        branches.forEach(observe);
        await vi.advanceTimersByTimeAsync(0);
        if (scenario !== "healthy") {
          const cooldownMs = scenario === "retry-after" ? 19_000 : 60_000;
          expect(reads).toEqual(["repo:open"]);
          expect(statusRequests).toHaveLength(1);

          await vi.advanceTimersByTimeAsync(cooldownMs - 1);
          observe("four");
          await vi.advanceTimersByTimeAsync(0);
          expect(reads).toEqual(["repo:open"]);
          expect(statusRequests).toHaveLength(1);

          await vi.advanceTimersByTimeAsync(1);
          observe("five");
          await vi.advanceTimersByTimeAsync(0);
          expect(reads).toEqual(["repo:open", "other:open"]);
          expect(statuses.get("five")?.title).toBe("five v1");

          await vi.advanceTimersByTimeAsync(120_000);
          expect(reads).toEqual([
            "repo:open",
            "other:open",
            "repo:open",
            "repo:terminal",
            "other:open",
          ]);
          expect(statuses.get("four")?.title).toBe("four v1");
        } else {
          expect(reads).toEqual(["repo:open", "repo:terminal"]);
        }
        expectStatuses(1);

        reads.length = 0;
        revision = 2;
        await vi.advanceTimersByTimeAsync(120_000);
        expect(reads).toEqual(
          scenario === "healthy"
            ? ["repo:open", "repo:terminal"]
            : ["repo:open", "repo:terminal", "other:open"],
        );
        expectStatuses(2);
      } finally {
        service.dispose();
        unregister();
      }
    },
  );

  test("generic forge self-heal uses the fast poll window while checks are pending", async () => {
    const forge = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll: undefined,
      getCurrentPullRequestStatus: vi.fn(async () =>
        createCurrentPullRequestStatus({ checksStatus: "pending" }),
      ),
    };
    const unregister = defaultForgeRegistry.register("forge-pending-test", {
      createService: () => forge,
      matchesHost: (host) => host === "forge-pending.test",
    });
    const pendingResult = createPullRequestStatusResult();
    if (pendingResult.status) {
      pendingResult.status.checksStatus = "pending";
      pendingResult.status.checks = [{ name: "ci", status: "pending" }];
    }
    const service = createService({
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) =>
        createCheckoutFacts(cwd, {
          currentBranch: "feature",
          remoteUrl: "https://forge-pending.test/acme/repo.git",
          pullRequestLookupTarget: { headRef: "feature" },
        }),
      ),
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          currentBranch: "feature",
          remoteUrl: "https://forge-pending.test/acme/repo.git",
        }),
      ),
      getPullRequestStatus: vi.fn(async () => pendingResult),
    });

    try {
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      await vi.advanceTimersByTimeAsync(0);
      await flushPromises();
      expect(forge.getCurrentPullRequestStatus).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(20_000);
      await flushPromises();

      expect(forge.getCurrentPullRequestStatus).toHaveBeenCalledTimes(2);
      subscription.unsubscribe();
    } finally {
      service.dispose();
      unregister();
    }
  });

  test("generic forge poll refreshes immediately when checkout HEAD changes", async () => {
    let nowMs = 0;
    let headSha = "1111111111111111111111111111111111111111";
    const forge = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll: undefined,
      getCurrentPullRequestStatus: vi.fn(async () => createCurrentPullRequestStatus()),
    };
    const unregister = defaultForgeRegistry.register("forge-head-change-test", {
      createService: () => forge,
      matchesHost: (host) => host === "forge-head-change.test",
    });
    const service = createService({
      now: () => new Date(nowMs),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) =>
        createCheckoutFacts(cwd, {
          currentBranch: "feature",
          remoteUrl: "https://forge-head-change.test/acme/repo.git",
          pullRequestLookupTarget: { headRef: "feature", headSha },
        }),
      ),
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          currentBranch: "feature",
          remoteUrl: "https://forge-head-change.test/acme/repo.git",
        }),
      ),
      getPullRequestStatus: vi.fn(async () => createPullRequestStatusResult("Visible PR")),
    });

    const workspaceRuntimeStore = createWorkspaceRuntimeStore();
    service.onSnapshotUpdated((snapshot) => workspaceRuntimeStore.set(snapshot));
    try {
      workspaceRuntimeStore.set(await service.getSnapshot(REPO_CWD, { includeForge: true }));
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      expect(workspaceRuntimeStore.get(REPO_CWD)?.forge.pullRequest?.title).toBe("Visible PR");

      headSha = "2222222222222222222222222222222222222222";
      nowMs = 3_000;
      await service.refresh(REPO_CWD);

      expect(workspaceRuntimeStore.get(REPO_CWD)?.forge.pullRequest).toBeNull();
      expect(forge.getCurrentPullRequestStatus).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(0);
      await flushPromises();

      expect(forge.getCurrentPullRequestStatus).toHaveBeenCalledTimes(1);
      expect(workspaceRuntimeStore.get(REPO_CWD)?.forge.pullRequest?.title).toBe("MR self-healed");
      subscription.unsubscribe();
    } finally {
      service.dispose();
      unregister();
    }
  });

  test("subscription cancels generic forge PR status self-heal polling after unsubscribe", async () => {
    const forge = {
      ...createGitHubServiceStub(),
      getCurrentPullRequestStatus: vi.fn(async () => createCurrentPullRequestStatus()),
    };
    const unregister = defaultForgeRegistry.register("gitea-test", {
      createService: () => forge,
      matchesHost: (host) => host === "forge-self-heal.test",
    });
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) =>
      createCheckoutFacts(cwd, {
        currentBranch: "feature",
        remoteUrl: "https://forge-self-heal.test/acme/repo.git",
        pullRequestLookupTarget: { headRef: "feature" },
      }),
    );
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, {
        currentBranch: "feature",
        remoteUrl: "https://forge-self-heal.test/acme/repo.git",
      }),
    );
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutStatus,
    });

    try {
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      await flushPromises();
      subscription.unsubscribe();

      await vi.advanceTimersByTimeAsync(120_000);
      await flushPromises();

      expect(forge.getCurrentPullRequestStatus).not.toHaveBeenCalled();
    } finally {
      service.dispose();
      unregister();
    }
  });

  test("subscription skips GitHub self-heal polling when the checkout has no GitHub remote", async () => {
    const retainCurrentPullRequestStatusPoll = vi.fn(() => ({ unsubscribe: vi.fn() }));
    const github = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll,
    };
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, {
        hasRemote: false,
        remoteUrl: null,
      }),
    );
    const service = createService({
      getCheckoutStatus,
      github,
    });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await flushPromises();

    expect(retainCurrentPullRequestStatusPoll).not.toHaveBeenCalled();

    subscription.unsubscribe();
    service.dispose();
  });

  test("subscription starts GitHub self-heal polling for ssh.github.com remotes", async () => {
    const retainCurrentPullRequestStatusPoll = vi.fn(() => ({ unsubscribe: vi.fn() }));
    const github = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll,
    };
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, {
        remoteUrl: "ssh://git@ssh.github.com/acme/repo.git",
      }),
    );
    const service = createService({
      getCheckoutStatus,
      github,
    });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await flushPromises();

    await vi.waitFor(() => {
      expect(retainCurrentPullRequestStatusPoll).toHaveBeenCalledTimes(1);
    });

    subscription.unsubscribe();
    service.dispose();
  });

  test("multiple subscribers on the same target do not duplicate periodic git work", async () => {
    let nowMs = 0;
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) =>
      createCheckoutFacts(cwd, { remoteUrl: null }),
    );
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, { remoteUrl: null }),
    );
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });
    const first = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    const second = service.registerWorkspace({ cwd: join(REPO_CWD, ".") }, vi.fn());
    await service.getSnapshot(REPO_CWD, { includeForge: true });

    nowMs = 120_000;
    await vi.advanceTimersByTimeAsync(120_000);
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);

    first.unsubscribe();
    second.unsubscribe();
    service.dispose();
  });

  test("unsubscribe with no remaining subscribers clears the observation re-ensure timer", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());

    subscription.unsubscribe();
    nowMs = 600_000;
    await vi.advanceTimersByTimeAsync(600_000);
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(0);
    expect(vi.getTimerCount()).toBe(0);

    service.dispose();
  });

  test("service disposal clears all observation re-ensure timers", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({
      getCheckoutStatus,
      now: () => new Date(nowMs),
    });
    service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());

    service.dispose();
    nowMs = 600_000;
    await vi.advanceTimersByTimeAsync(600_000);
    await flushPromises();

    expect(getCheckoutStatus).toHaveBeenCalledTimes(0);
  });
});

describe("WorkspaceGitServiceImpl forge state for the SDK", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A checkout on a forge that is polled through the generic poll, observed by the runtime store. */
  function createPolledCheckout(
    options: {
      getPullRequestStatus?: ReturnType<typeof vi.fn>;
      workspaceFolderExists?: () => Promise<boolean>;
    } = {},
  ) {
    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    let head = { branch: "feature", sha: "1".repeat(40) };
    const answer = vi.fn(async (): Promise<CurrentPullRequestStatus | null> => null);
    const remoteUrl = "https://forge-sdk.test/acme/repo.git";
    const unregister = defaultForgeRegistry.register("forge-sdk-test", {
      createService: () => ({
        ...createGitHubServiceStub(),
        retainCurrentPullRequestStatusPoll: undefined,
        getCurrentPullRequestStatus: answer,
      }),
      matchesHost: (host) => host === "forge-sdk.test",
    });
    const getPullRequestStatus =
      options.getPullRequestStatus ??
      vi.fn(async () => ({
        status: await answer(),
        authState: "authenticated",
        githubFeaturesEnabled: true,
        checkedAt: new Date(nowMs).toISOString(),
      }));
    const service = createService({
      now: () => new Date(nowMs),
      ...(options.workspaceFolderExists
        ? { workspaceFolderExists: options.workspaceFolderExists }
        : {}),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) =>
        createCheckoutFacts(cwd, {
          currentBranch: head.branch,
          headSha: head.sha,
          remoteUrl,
          pullRequestLookupTarget: { headRef: head.branch, headSha: head.sha },
        }),
      ),
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, { currentBranch: head.branch, remoteUrl }),
      ),
      getPullRequestStatus,
    });
    const store = createWorkspaceRuntimeStore();
    connectWorkspaceGitToRuntimeStore(service, store);
    const updates = vi.fn();
    service.onSnapshotUpdated(updates);
    onTestFinished(async () => {
      await service.dispose();
      unregister();
    });
    return {
      service,
      answer,
      getPullRequestStatus,
      updates,
      forge: () => store.get(REPO_CWD)?.forge,
      snapshot: () => store.get(REPO_CWD)!,
      switchBranch: (branch: string) => {
        head = { branch, sha: "2".repeat(40) };
      },
      advance: async (ms: number) => {
        nowMs += ms;
        await vi.advanceTimersByTimeAsync(ms);
      },
    };
  }

  test("a failed first poll is reported and still leaves the forge state to be loaded", async () => {
    const checkout = createPolledCheckout();
    checkout.answer.mockRejectedValue(new Error("HTTP 502"));
    const subscription = checkout.service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await checkout.service.getGitSnapshot(REPO_CWD);
    await checkout.advance(0);

    expect(checkout.forge()).toMatchObject({
      pollError: { message: "HTTP 502" },
      pullRequest: null,
      error: null,
    });
    expect(snapshotHasLoadedForge(checkout.snapshot())).toBe(false);

    checkout.answer.mockResolvedValue(createCurrentPullRequestStatus());
    const loaded = await checkout.service.getSnapshot(REPO_CWD, { includeForge: true });
    expect(loaded.forge.pullRequest?.number).toBe(14);
    expect(loaded.forge.pollError).toBeUndefined();
    subscription.unsubscribe();
  });

  test("a failed later poll keeps the change request until the forge answers again", async () => {
    const checkout = createPolledCheckout();
    checkout.answer.mockResolvedValue(createCurrentPullRequestStatus());
    await checkout.service.getSnapshot(REPO_CWD, { includeForge: true });
    const subscription = checkout.service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());

    checkout.answer.mockRejectedValueOnce(new Error("HTTP 502"));
    await checkout.advance(120_000);
    expect(checkout.forge()).toMatchObject({
      pollError: { message: "HTTP 502" },
      pullRequest: { number: 14 },
      error: null,
    });

    await checkout.advance(120_000);
    expect(checkout.forge()?.pollError).toBeUndefined();
    expect(checkout.forge()?.pullRequest?.number).toBe(14);
    subscription.unsubscribe();
  });

  test("a poll that confirms the same facts pushes nothing and moves the check time", async () => {
    const checkout = createPolledCheckout();
    checkout.answer.mockResolvedValue(createCurrentPullRequestStatus());
    await checkout.service.getSnapshot(REPO_CWD, { includeForge: true });
    const listener = vi.fn();
    const subscription = checkout.service.registerWorkspace({ cwd: REPO_CWD }, listener);
    await checkout.advance(120_000);
    const before = checkout.forge()?.checkedAt;
    listener.mockClear();
    checkout.updates.mockClear();

    await checkout.advance(120_000);
    expect(Date.parse(checkout.forge()!.checkedAt!)).toBeGreaterThan(Date.parse(before!));
    expect(listener).not.toHaveBeenCalled();
    expect(checkout.updates).not.toHaveBeenCalled();
    subscription.unsubscribe();
  });

  test("refreshing asks the forge once for a commit and again after a branch switch", async () => {
    const checkout = createPolledCheckout();
    checkout.answer.mockResolvedValue(createCurrentPullRequestStatus());

    const [first, second] = await Promise.all([
      checkout.service.refreshForge(REPO_CWD),
      checkout.service.refreshForge(REPO_CWD),
    ]);
    expect(first.forge.pullRequest?.number).toBe(14);
    expect(second.forge).toEqual(first.forge);
    expect(checkout.getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(checkout.forge()).toEqual(first.forge);

    checkout.switchBranch("other");
    checkout.answer.mockResolvedValue(null);
    const other = await checkout.service.refreshForge(REPO_CWD);
    expect(other.git.currentBranch).toBe("other");
    expect(other.forge.pullRequest).toBeNull();
    expect(checkout.getPullRequestStatus).toHaveBeenCalledTimes(2);
  });

  test("a refresh rejects while the workspace folder is missing and keeps the last answer", async () => {
    let folderExists = true;
    const checkout = createPolledCheckout({ workspaceFolderExists: async () => folderExists });
    checkout.answer.mockResolvedValue(createCurrentPullRequestStatus());
    const { forge } = await checkout.service.refreshForge(REPO_CWD);

    folderExists = false;
    await expect(checkout.service.refreshForge(REPO_CWD)).rejects.toThrow("folder is missing");
    expect(checkout.forge()).toEqual(forge);
  });

  test("a refresh finishes when the last observer leaves during the lookup", async () => {
    const lookup = createDeferred<PullRequestStatusResult>();
    const checkout = createPolledCheckout({ getPullRequestStatus: vi.fn(() => lookup.promise) });
    const subscription = checkout.service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    const refresh = checkout.service.refreshForge(REPO_CWD);
    await vi.waitFor(() => expect(checkout.getPullRequestStatus).toHaveBeenCalled());
    subscription.unsubscribe();
    lookup.resolve(createPullRequestStatusResult("Found"));

    expect((await refresh).forge.pullRequest?.title).toBe("Found");
    const again = await checkout.service.refreshForge(REPO_CWD);
    expect(again.forge.pullRequest?.title).toBe("Found");
    expect(checkout.getPullRequestStatus).toHaveBeenCalledTimes(1);
  });
});

describe("WorkspaceGitServiceImpl D2 read methods", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("validateBranchRef cold-loads, warms, forces, and coalesces per cwd/ref", async () => {
    let nowMs = 0;
    const branchResolution = createDeferred<{ kind: "local"; name: string }>();
    const resolveBranchCheckout = vi
      .fn()
      .mockImplementationOnce(async () => branchResolution.promise)
      .mockResolvedValue({ kind: "local", name: "feature" });
    const service = createService({
      resolveBranchCheckout,
      now: () => new Date(nowMs),
    });

    const first = service.validateBranchRef(REPO_CWD, "feature");
    const second = service.validateBranchRef(join(REPO_CWD, "."), "feature");
    await flushPromises();

    expect(resolveBranchCheckout).toHaveBeenCalledTimes(1);
    branchResolution.resolve({ kind: "local", name: "feature" });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { kind: "local", name: "feature" },
      { kind: "local", name: "feature" },
    ]);

    nowMs = 1_000;
    await service.validateBranchRef(REPO_CWD, "feature");
    expect(resolveBranchCheckout).toHaveBeenCalledTimes(1);

    await service.validateBranchRef(REPO_CWD, "feature", { force: true, reason: "test" });
    expect(resolveBranchCheckout).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("hasLocalBranch cold-loads, warms, forces, and coalesces per cwd/ref", async () => {
    let nowMs = 0;
    const branchLookup = createDeferred<{
      stdout: string;
      stderr: string;
      truncated: boolean;
      exitCode: number;
      signal: NodeJS.Signals | null;
    }>();
    const runGitCommand = vi
      .fn()
      .mockImplementationOnce(async () => branchLookup.promise)
      .mockResolvedValue({
        stdout: "",
        stderr: "",
        truncated: false,
        exitCode: 1,
        signal: null,
      });
    const service = createService({
      runGitCommand,
      now: () => new Date(nowMs),
    });

    const first = service.hasLocalBranch(REPO_CWD, "feature");
    const second = service.hasLocalBranch(join(REPO_CWD, "."), "feature");
    await flushPromises();

    expect(runGitCommand).toHaveBeenCalledTimes(1);
    expect(runGitCommand).toHaveBeenCalledWith(
      ["rev-parse", "--verify", "--quiet", "refs/heads/feature"],
      expect.objectContaining({
        cwd: REPO_CWD,
        acceptExitCodes: [0, 1],
      }),
    );
    branchLookup.resolve({
      stdout: "",
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    });
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);

    nowMs = 1_000;
    await expect(service.hasLocalBranch(REPO_CWD, "feature")).resolves.toBe(true);
    expect(runGitCommand).toHaveBeenCalledTimes(1);

    await expect(
      service.hasLocalBranch(REPO_CWD, "feature", { force: true, reason: "test" }),
    ).resolves.toBe(false);
    expect(runGitCommand).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("validateBranchRef serves stale cache during internal min-gap after a failed refresh", async () => {
    let nowMs = 0;
    const resolveBranchCheckout = vi
      .fn()
      .mockResolvedValueOnce({ kind: "local", name: "feature-old" })
      .mockRejectedValueOnce(new Error("git is busy"))
      .mockResolvedValue({ kind: "local", name: "feature-new" });
    const service = createService({
      resolveBranchCheckout,
      now: () => new Date(nowMs),
    });

    await expect(service.validateBranchRef(REPO_CWD, "feature")).resolves.toEqual({
      kind: "local",
      name: "feature-old",
    });

    nowMs = 16_000;
    resolveBranchCheckout.mockClear();
    await expect(service.validateBranchRef(REPO_CWD, "feature")).rejects.toThrow("git is busy");
    expect(resolveBranchCheckout).toHaveBeenCalledTimes(1);

    nowMs = 16_500;
    await expect(service.validateBranchRef(REPO_CWD, "feature")).resolves.toEqual({
      kind: "local",
      name: "feature-old",
    });
    expect(resolveBranchCheckout).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("suggestBranchesForCwd cold-loads, warms, forces, and coalesces per query", async () => {
    let nowMs = 0;
    const suggestions = [{ name: "feature", committerDate: 1, hasLocal: true, hasRemote: false }];
    const suggestionsDeferred = createDeferred<typeof suggestions>();
    const listBranchSuggestions = vi
      .fn()
      .mockImplementationOnce(async () => suggestionsDeferred.promise)
      .mockResolvedValue(suggestions);
    const service = createService({
      listBranchSuggestions,
      now: () => new Date(nowMs),
    });

    const first = service.suggestBranchesForCwd(REPO_CWD, { query: "feat", limit: 5 });
    const second = service.suggestBranchesForCwd(join(REPO_CWD, "."), {
      query: "feat",
      limit: 5,
    });
    await flushPromises();

    expect(listBranchSuggestions).toHaveBeenCalledTimes(1);
    suggestionsDeferred.resolve(suggestions);
    await expect(Promise.all([first, second])).resolves.toEqual([suggestions, suggestions]);

    nowMs = 1_000;
    await service.suggestBranchesForCwd(REPO_CWD, { query: "feat", limit: 5 });
    expect(listBranchSuggestions).toHaveBeenCalledTimes(1);

    await service.suggestBranchesForCwd(
      REPO_CWD,
      { query: "feat", limit: 5 },
      { force: true, reason: "test" },
    );
    expect(listBranchSuggestions).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("listStashes cold-loads, warms, forces, and coalesces per cwd", async () => {
    let nowMs = 0;
    const stashOutput = "stash@{0}\u0000paseo-auto-stash: feature\n";
    const stashDeferred = createDeferred<{
      stdout: string;
      stderr: string;
      truncated: boolean;
      exitCode: number;
      signal: null;
    }>();
    const runGitCommand = vi
      .fn()
      .mockImplementationOnce(async () => stashDeferred.promise)
      .mockResolvedValue({
        stdout: stashOutput,
        stderr: "",
        truncated: false,
        exitCode: 0,
        signal: null,
      });
    const service = createService({
      runGitCommand,
      now: () => new Date(nowMs),
    });

    const first = service.listStashes(REPO_CWD, { paseoOnly: true });
    const second = service.listStashes(join(REPO_CWD, "."), { paseoOnly: true });
    await flushPromises();

    expect(runGitCommand).toHaveBeenCalledTimes(1);
    stashDeferred.resolve({
      stdout: stashOutput,
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    });
    await expect(Promise.all([first, second])).resolves.toEqual([
      [{ index: 0, message: "paseo-auto-stash: feature", branch: "feature", isPaseo: true }],
      [{ index: 0, message: "paseo-auto-stash: feature", branch: "feature", isPaseo: true }],
    ]);

    nowMs = 1_000;
    await service.listStashes(REPO_CWD, { paseoOnly: true });
    expect(runGitCommand).toHaveBeenCalledTimes(1);

    await service.listStashes(REPO_CWD, { paseoOnly: true }, { force: true, reason: "test" });
    expect(runGitCommand).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("listWorktrees cold-loads, warms, forces, and coalesces per repo root", async () => {
    let nowMs = 0;
    const worktrees = [
      {
        path: "/tmp/paseo-home/worktrees/repo/feature",
        createdAt: "2026-04-12T00:00:00.000Z",
        branchName: "feature",
      },
    ];
    const listPaseoWorktrees = vi.fn().mockResolvedValue(worktrees);
    const service = createService({
      listPaseoWorktrees,
      now: () => new Date(nowMs),
    });

    const first = service.listWorktrees(REPO_CWD);
    const second = service.listWorktrees(join(REPO_CWD, "."));
    await expect(Promise.all([first, second])).resolves.toEqual([worktrees, worktrees]);
    expect(listPaseoWorktrees).toHaveBeenCalledTimes(1);

    nowMs = 1_000;
    await service.listWorktrees(REPO_CWD);
    expect(listPaseoWorktrees).toHaveBeenCalledTimes(1);

    await service.listWorktrees(REPO_CWD, { force: true, reason: "test" });
    expect(listPaseoWorktrees).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("invalidating worktrees discards warm listings across checkout roots and in-flight reads", async () => {
    const worktrees = [
      {
        path: "/tmp/paseo-home/worktrees/repo/feature",
        createdAt: "2026-04-12T00:00:00.000Z",
        branchName: "feature",
      },
    ];
    const readStarted = createDeferred<void>();
    const oldRead = createDeferred<typeof worktrees>();
    const alternateCheckout = resolvePath("/tmp/alternate-checkout");
    let reads = 0;
    const service = createService({
      listPaseoWorktrees: async () => {
        reads += 1;
        if (reads <= 2) return worktrees;
        if (reads === 3) {
          readStarted.resolve();
          return oldRead.promise;
        }
        return [];
      },
    });
    try {
      await expect(service.listWorktrees(REPO_CWD)).resolves.toEqual(worktrees);
      await expect(service.listWorktrees(alternateCheckout)).resolves.toEqual(worktrees);
      const pending = service.listWorktrees(REPO_CWD, { force: true, reason: "test" });
      await readStarted.promise;
      service.invalidateWorktrees();
      await expect(service.listWorktrees(REPO_CWD)).resolves.toEqual([]);
      await expect(service.listWorktrees(alternateCheckout)).resolves.toEqual([]);
      oldRead.resolve(worktrees);
      await expect(pending).resolves.toEqual(worktrees);
      await expect(service.listWorktrees(REPO_CWD)).resolves.toEqual([]);
    } finally {
      oldRead.resolve(worktrees);
      await service.dispose();
    }
  });

  function worktreeFixture() {
    const root = createTempDirSync("worktree-cache-");
    const reads: string[] = [];
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: join(root, "home"),
      deps: {
        listPaseoWorktrees: async ({ cwd }) => {
          reads.push(cwd);
          return [];
        },
      },
    });
    onTestFinished(async () => {
      await service.dispose();
    });
    function repository(name: string) {
      const repo = join(root, name);
      execFileSync("git", ["init", "-b", "main", repo], { stdio: "pipe" });
      return repo;
    }
    return { root, service, repository, reads };
  }

  test("listWorktrees re-reads after the repository's worktree administration directory changes", async () => {
    const { service, repository, reads } = worktreeFixture();
    const repo = repository("repo");
    const child = join(repo, ".git", "worktrees", "x");
    await service.listWorktrees(repo);
    mkdirSync(child, { recursive: true });
    await service.listWorktrees(repo);
    expect(reads).toHaveLength(2);
    await service.listWorktrees(repo);
    expect(reads).toHaveLength(2);
    removeTempDirSync(child);
    await service.listWorktrees(repo);
    expect(reads).toHaveLength(3);
  });

  test("listWorktrees follows a refreshed identity after the Git directory moves", async () => {
    const { root, service, repository, reads } = worktreeFixture();
    const repo = repository("repo");
    const moved = join(root, "moved");
    await service.listWorktrees(repo);
    execFileSync("git", ["init", "--separate-git-dir", moved], { cwd: repo, stdio: "pipe" });
    await service.resolveRepoRoot(repo, { force: true, reason: "test" });
    await service.listWorktrees(repo);
    const before = reads.length;
    mkdirSync(join(moved, "worktrees", "x"), { recursive: true });
    await service.listWorktrees(repo);
    expect(reads).toHaveLength(before + 1);
  });

  test("listWorktrees keeps other repositories cached when one repository's worktrees change", async () => {
    const { service, repository, reads } = worktreeFixture();
    const a = repository("a");
    const b = repository("b");
    await service.listWorktrees(a);
    await service.listWorktrees(b);
    mkdirSync(join(a, ".git", "worktrees", "x"), { recursive: true });
    await service.listWorktrees(a);
    await service.listWorktrees(b);
    const canonical = (path: string) => realpathSync.native(path);
    expect(reads.map(canonical)).toEqual([a, b, a].map(canonical));
  });

  test("listWorktrees rejects a non-git directory instead of degrading", async () => {
    const { root, service } = worktreeFixture();
    writeFileSync(join(root, ".git"), "gitdir: missing\n");
    await expect(service.listWorktrees(root)).rejects.toThrow(
      "Create worktree requires a git repository",
    );
  });

  test("listWorktrees shares one repo-root scoped read across sibling workspace cwds", async () => {
    const tempDir = createTempDirSync("workspace-git-service-");
    const repoDir = join(tempDir, "repo");
    const nestedWorkspaceDir = join(repoDir, "packages", "app");
    mkdirSync(nestedWorkspaceDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });

    const worktrees = [
      {
        path: join(tempDir, "paseo-home", "worktrees", "repo", "feature"),
        createdAt: "2026-04-12T00:00:00.000Z",
        branchName: "feature",
      },
    ];
    const listPaseoWorktrees = vi.fn(async () => worktrees);
    const service = createService({
      getCheckoutIdentity: getCheckoutIdentityUncached,
      getCheckoutSnapshotFacts: getCheckoutSnapshotFactsUncached as never,
      getCheckoutStatus: getCheckoutStatusUncached as never,
      listPaseoWorktrees,
    });

    try {
      await expect(
        Promise.all([service.listWorktrees(repoDir), service.listWorktrees(nestedWorkspaceDir)]),
      ).resolves.toEqual([worktrees, worktrees]);
      await expect(service.listWorktrees(nestedWorkspaceDir)).resolves.toEqual(worktrees);

      expect(listPaseoWorktrees).toHaveBeenCalledTimes(1);
      expect(listPaseoWorktrees).toHaveBeenCalledWith({
        cwd: realpathSync.native(repoDir).replace(/\\/g, "/"),
        paseoHome: "/tmp/paseo-test",
      });
    } finally {
      service.dispose();
    }
  });

  test("resolveRepoRoot cold-loads via getCheckoutIdentity, warms, forces, coalesces, and uses warm snapshot without shelling out", async () => {
    let nowMs = 0;
    const identityDeferred = createDeferred<CheckoutIdentity>();
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const getCheckoutIdentity = vi
      .fn<typeof getCheckoutIdentityUncached>()
      .mockImplementationOnce(async () => identityDeferred.promise)
      .mockResolvedValue({
        isGit: true as const,
        gitCommonDir: null,
        repoRoot: REPO_CWD,
        mainRepoRoot: null,
        currentBranch: "main",
        remoteUrl: "https://github.com/acme/repo.git",
        isPaseoOwnedWorktree: false,
      });
    const service = createService({
      getCheckoutStatus,
      getCheckoutIdentity,
      now: () => new Date(nowMs),
    });

    const first = service.resolveRepoRoot(REPO_CWD);
    const second = service.resolveRepoRoot(join(REPO_CWD, "."));
    await vi.waitFor(() => {
      expect(getCheckoutIdentity).toHaveBeenCalledTimes(1);
    });
    await flushPromises();
    expect(getCheckoutIdentity).toHaveBeenCalledTimes(1);
    expect(getCheckoutStatus).not.toHaveBeenCalled();
    identityDeferred.resolve({
      isGit: true,
      gitCommonDir: null,
      repoRoot: REPO_CWD,
      mainRepoRoot: null,
      currentBranch: "main",
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: false,
    });
    await expect(Promise.all([first, second])).resolves.toEqual([REPO_CWD, REPO_CWD]);

    nowMs = 1_000;
    await service.resolveRepoRoot(REPO_CWD);
    expect(getCheckoutIdentity).toHaveBeenCalledTimes(1);

    await service.resolveRepoRoot(REPO_CWD, { force: true, reason: "test" });
    expect(getCheckoutIdentity).toHaveBeenCalledTimes(2);
    expect(getCheckoutStatus).not.toHaveBeenCalled();

    // Once a warm snapshot exists, resolveRepoRoot reads from latestSnapshot with zero identity calls.
    await service.getGitSnapshot(REPO_CWD);
    nowMs = 60_000;
    await expect(service.resolveRepoRoot(REPO_CWD)).resolves.toBe(REPO_CWD);
    expect(getCheckoutIdentity).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("resolveRepoRemoteUrl reads remote URL via getCheckoutIdentity and caches cold reads", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const getCheckoutIdentity = vi.fn(
      async (cwd: string): Promise<CheckoutIdentity> => ({
        isGit: true as const,
        gitCommonDir: null,
        repoRoot: cwd,
        mainRepoRoot: null,
        currentBranch: "main",
        remoteUrl: "https://github.com/getpaseo/paseo.git",
        isPaseoOwnedWorktree: false,
      }),
    );
    const service = createService({
      getCheckoutStatus,
      getCheckoutIdentity,
      now: () => new Date(nowMs),
    });

    await expect(service.resolveRepoRemoteUrl(REPO_CWD)).resolves.toBe(
      "https://github.com/getpaseo/paseo.git",
    );
    nowMs = 1_000;
    await expect(service.resolveRepoRemoteUrl(join(REPO_CWD, "."))).resolves.toBe(
      "https://github.com/getpaseo/paseo.git",
    );

    expect(getCheckoutIdentity).toHaveBeenCalledTimes(1);
    expect(getCheckoutStatus).not.toHaveBeenCalled();

    service.dispose();
  });

  test("getProjectSlug derives the slug via getCheckoutIdentity and caches cold reads", async () => {
    let nowMs = 0;
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const getCheckoutIdentity = vi.fn(
      async (): Promise<CheckoutIdentity> => ({
        isGit: true as const,
        gitCommonDir: null,
        repoRoot: REPO_CWD,
        mainRepoRoot: null,
        currentBranch: "feature/service-metadata",
        remoteUrl: "https://github.com/getpaseo/paseo.git",
        isPaseoOwnedWorktree: false,
      }),
    );
    const service = createService({
      getCheckoutStatus,
      getCheckoutIdentity,
      now: () => new Date(nowMs),
    });

    await expect(service.getProjectSlug(REPO_CWD)).resolves.toBe("paseo");

    nowMs = 1_000;
    await service.getProjectSlug(join(REPO_CWD, "."));
    expect(getCheckoutIdentity).toHaveBeenCalledTimes(1);
    expect(getCheckoutStatus).not.toHaveBeenCalled();

    service.dispose();
  });

  test("getCheckoutDiff returns real staged and unstaged changes from a temp git repo", async () => {
    const repo = await createGitFixture();
    const repoDir = repo.dir;
    writeFileSync(join(repoDir, "tracked.txt"), "before\n");
    await repo.git(["add", "tracked.txt"]);
    await repo.git(["commit", "-m", "add tracked file"]);
    writeFileSync(join(repoDir, "tracked.txt"), "before\nafter\n");
    writeFileSync(join(repoDir, "staged.txt"), "staged\n");
    await repo.git(["add", "staged.txt"]);

    const service = createService({
      getCheckoutDiff: getCheckoutDiffUncached as never,
    });

    try {
      const diff = await service.getCheckoutDiff(repoDir, {
        mode: "uncommitted",
        includeStructured: true,
      });

      expect(diff.diff).toContain("tracked.txt");
      expect(diff.diff).toContain("staged.txt");
      expect(diff.structured?.map((file) => file.path).sort()).toEqual([
        "staged.txt",
        "tracked.txt",
      ]);
    } finally {
      service.dispose();
    }
  });

  test("getCheckoutDiff coalesces concurrent callers per cwd and compare options", async () => {
    const diffDeferred = createDeferred<CheckoutDiffResult>();
    const getCheckoutDiff = vi
      .fn<(cwd: string, compare: CheckoutDiffCompare) => Promise<CheckoutDiffResult>>()
      .mockImplementationOnce(async () => diffDeferred.promise)
      .mockResolvedValue({ diff: "second" });
    const service = createService({ getCheckoutDiff, now: () => new Date(0) });

    const first = service.getCheckoutDiff(REPO_CWD, { mode: "uncommitted" });
    const second = service.getCheckoutDiff(join(REPO_CWD, "."), { mode: "uncommitted" });
    await flushPromises();

    expect(getCheckoutDiff).toHaveBeenCalledTimes(1);
    diffDeferred.resolve({ diff: "shared" });
    await expect(Promise.all([first, second])).resolves.toEqual([
      { diff: "shared" },
      { diff: "shared" },
    ]);
    expect(getCheckoutDiff).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("forced getCheckoutDiff bypasses warm cache and internal min-gap", async () => {
    let nowMs = 0;
    const getCheckoutDiff = vi
      .fn()
      .mockResolvedValueOnce({ diff: "first" })
      .mockResolvedValueOnce({ diff: "forced" });
    const service = createService({
      getCheckoutDiff,
      now: () => new Date(nowMs),
    });

    await expect(service.getCheckoutDiff(REPO_CWD, { mode: "uncommitted" })).resolves.toEqual({
      diff: "first",
    });
    nowMs = 1;
    await expect(
      service.getCheckoutDiff(REPO_CWD, { mode: "uncommitted" }, { force: true, reason: "test" }),
    ).resolves.toEqual({ diff: "forced" });

    expect(getCheckoutDiff).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("getCheckoutDiff serves cached value within the internal min-gap for non-forced reads", async () => {
    let nowMs = 0;
    const getCheckoutDiff = vi
      .fn()
      .mockResolvedValueOnce({ diff: "first" })
      .mockRejectedValueOnce(new Error("git is busy"))
      .mockResolvedValueOnce({ diff: "second" });
    const service = createService({
      getCheckoutDiff,
      now: () => new Date(nowMs),
    });

    await expect(service.getCheckoutDiff(REPO_CWD, { mode: "uncommitted" })).resolves.toEqual({
      diff: "first",
    });
    nowMs = 16_000;
    await expect(service.getCheckoutDiff(REPO_CWD, { mode: "uncommitted" })).rejects.toThrow(
      "git is busy",
    );
    nowMs = 16_500;
    await expect(service.getCheckoutDiff(REPO_CWD, { mode: "uncommitted" })).resolves.toEqual({
      diff: "first",
    });

    expect(getCheckoutDiff).toHaveBeenCalledTimes(2);

    service.dispose();
  });

  test("getCheckoutDiff uses different cache keys for different compare arguments", async () => {
    const getCheckoutDiff = vi
      .fn()
      .mockResolvedValueOnce({ diff: "main" })
      .mockResolvedValueOnce({ diff: "release" })
      .mockResolvedValueOnce({ diff: "main-whitespace" });
    const service = createService({
      getCheckoutDiff,
      now: () => new Date(0),
    });

    await expect(
      service.getCheckoutDiff(REPO_CWD, { mode: "base", baseRef: "main" }),
    ).resolves.toEqual({ diff: "main" });
    await expect(
      service.getCheckoutDiff(REPO_CWD, { mode: "base", baseRef: "release" }),
    ).resolves.toEqual({ diff: "release" });
    await expect(
      service.getCheckoutDiff(REPO_CWD, {
        mode: "base",
        baseRef: "main",
        ignoreWhitespace: true,
      }),
    ).resolves.toEqual({ diff: "main-whitespace" });

    expect(getCheckoutDiff).toHaveBeenCalledTimes(3);

    service.dispose();
  });

  test("working tree observation prunes ignored trees but retains trees with tracked files", async () => {
    const tempDir = createTempDirSync("workspace-git-service-ignored-");
    const repoDir = join(tempDir, "repo");
    mkdirSync(join(repoDir, "ignored", "deep"), { recursive: true });
    mkdirSync(join(repoDir, "mixed"), { recursive: true });
    mkdirSync(join(repoDir, "kept"), { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
    writeFileSync(join(repoDir, ".gitignore"), "ignored/\nmixed/\n");
    writeFileSync(join(repoDir, "ignored", "log.txt"), "noise\n");
    writeFileSync(join(repoDir, "ignored", "deep", "log.txt"), "noise\n");
    writeFileSync(join(repoDir, "mixed", "tracked.txt"), "tracked\n");
    writeFileSync(join(repoDir, "kept", "file.txt"), "keep\n");
    execFileSync("git", ["add", "-f", "mixed/tracked.txt"], { cwd: repoDir, stdio: "pipe" });

    const subscribe = vi.fn(async () => createAsyncSubscription());

    const service = createService({
      subscribe,
      runGitCommand: runGitCommandReal as never,
      getCheckoutSnapshotFacts: getCheckoutSnapshotFactsUncached as never,
      getCheckoutStatus: getCheckoutStatusUncached as never,
      resolveAbsoluteGitDir: resolveAbsoluteGitDirReal as never,
    });

    try {
      const subscription = await service.requestWorkingTreeWatch(repoDir, vi.fn());

      const ignoredRoot = join(repoDir, "ignored");
      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(subscribe).toHaveBeenCalledWith(repoDir, expect.any(Function), {
        ignore: [join(repoDir, ".git"), ignoredRoot],
        precision: "exact",
        signal: expect.any(AbortSignal),
      });

      subscription.unsubscribe();
    } finally {
      service.dispose();
    }
  });

  test("onWorkspaceStateMayHaveChanged invalidates github cache and schedules a forced github-inclusive refresh", async () => {
    const github = createGitHubServiceStub();
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({
      getCheckoutStatus,
      getPullRequestStatus,
      github,
    });

    await service.getSnapshot(REPO_CWD, { includeForge: true });
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);

    service.onWorkspaceStateMayHaveChanged(REPO_CWD);

    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();

    expect(github.invalidate).toHaveBeenCalledWith({ cwd: REPO_CWD });
    expect(getCheckoutStatus).toHaveBeenCalledTimes(2);
    expect(getPullRequestStatus).toHaveBeenCalledTimes(2);

    await service.dispose();
  });

  test("onWorkspaceStateMayHaveChanged preserves includeForge when a file watcher fires within the debounce window", async () => {
    const github = createGitHubServiceStub();
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({
      getCheckoutStatus,
      getPullRequestStatus,
      github,
    });

    await service.getSnapshot(REPO_CWD, { includeForge: true });
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);

    service.onWorkspaceStateMayHaveChanged(REPO_CWD);
    // File watcher fires 200ms later (before debounce expires)
    await vi.advanceTimersByTimeAsync(200);
    service.scheduleRefreshForCwd(REPO_CWD);

    // Advance past the debounce
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();

    // Should still refresh GitHub because the first signal asked for it
    expect(getPullRequestStatus).toHaveBeenCalledTimes(2);
    service.dispose();
  });

  test("onWorkspaceStateMayHaveChanged is a no-op for unknown cwds", () => {
    const github = createGitHubServiceStub();
    const service = createService({ github });

    service.onWorkspaceStateMayHaveChanged("/unknown/cwd");

    expect(github.invalidate).not.toHaveBeenCalled();
    service.dispose();
  });

  test("resolveRepoRoot, getProjectSlug, and resolveRepoRemoteUrl never invoke forge CLIs on cold unwatched cwds", async () => {
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const getReferenceRepository = vi.fn(async () => "upstream/repo");
    const github = {
      ...createGitHubServiceStub(),
      getReferenceRepository,
    };
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, { remoteUrl: "https://github.com/acme/repo.git" }),
    );
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) =>
      createCheckoutFacts(cwd, { remoteUrl: "https://github.com/acme/repo.git" }),
    );
    const service = createService({
      github,
      getCheckoutStatus,
      getCheckoutSnapshotFacts,
      getPullRequestStatus,
    });

    const repoRoot = await service.resolveRepoRoot(REPO_CWD);
    const slug = await service.getProjectSlug(REPO_CWD);
    const remoteUrl = await service.resolveRepoRemoteUrl(REPO_CWD);
    await flushPromises();

    expect(repoRoot).toBe(REPO_CWD);
    expect(slug).toBe("repo");
    expect(remoteUrl).toBe("https://github.com/acme/repo.git");
    expect(getCheckoutStatus).not.toHaveBeenCalled();
    expect(getCheckoutSnapshotFacts).not.toHaveBeenCalled();
    expect(getPullRequestStatus).not.toHaveBeenCalled();
    expect(getReferenceRepository).not.toHaveBeenCalled();

    await service.dispose();
  });

  test("getGitSnapshot skips forge CLIs, returns sync-derived forgeWeb on unwatched cwds, and leaves forge unhydrated for later includeForge reads", async () => {
    let remoteUrl = "https://github.com/acme/repo.git";
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const getReferenceRepository = vi.fn(async () => "upstream/repo");
    const github = {
      ...createGitHubServiceStub(),
      getReferenceRepository,
    };
    const service = createService({
      github,
      getCheckoutStatus: vi.fn(async (cwd: string) => createCheckoutStatus(cwd, { remoteUrl })),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) =>
        createCheckoutFacts(cwd, { remoteUrl }),
      ),
      getPullRequestStatus,
    });

    const localSnapshot = await service.getGitSnapshot(REPO_CWD);
    await flushPromises();
    expect(localSnapshot.cwd).toBe(REPO_CWD);
    expect(localSnapshot.git.remoteUrl).toBe("https://github.com/acme/repo.git");
    expect(localSnapshot.forgeWeb).toEqual({ host: "github.com" });
    expect("forge" in localSnapshot).toBe(false);
    expect(getPullRequestStatus).not.toHaveBeenCalled();
    expect(getReferenceRepository).not.toHaveBeenCalled();

    // Switching remotes on an unwatched cwd updates sync-derived forgeWeb without invoking forge CLIs.
    remoteUrl = "https://gitlab.com/acme/repo.git";
    const updatedLocalSnapshot = await service.getGitSnapshot(REPO_CWD, {
      force: true,
      reason: "remote-changed",
    });
    await flushPromises();
    expect(updatedLocalSnapshot.forgeWeb).toEqual({ host: "gitlab.com" });
    expect(getPullRequestStatus).not.toHaveBeenCalled();
    expect(getReferenceRepository).not.toHaveBeenCalled();

    // A later explicit forge-inclusive read still hydrates forge because latestForgeLoadedAtMs stayed null.
    remoteUrl = "https://github.com/acme/repo.git";
    await service.getGitSnapshot(REPO_CWD, { force: true, reason: "remote-restored" });
    await flushPromises();
    expect(getPullRequestStatus).not.toHaveBeenCalled();
    expect(getReferenceRepository).not.toHaveBeenCalled();

    const fullSnapshot = await service.getSnapshot(REPO_CWD, { includeForge: true });
    await flushPromises();
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(getReferenceRepository).toHaveBeenCalledTimes(1);
    expect(fullSnapshot.forge.pullRequest?.url).toBe("https://github.com/acme/repo/pull/123");

    await service.dispose();
  });

  test("background getSnapshot with includeForge hydrates runtime store without installing file watchers, releases orphan target after grace, and yields to promoted work", async () => {
    const subscribe = vi.fn(async () => ({ unsubscribe: vi.fn() }));
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({
      subscribe,
      getPullRequestStatus,
    });
    const runtimeStore = createWorkspaceRuntimeStore();
    service.onSnapshotUpdated((snapshot) => runtimeStore.set(snapshot));

    const snapshot = await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });

    expect(snapshot.forge.pullRequest?.url).toBe("https://github.com/acme/repo/pull/123");
    expect(runtimeStore.get(REPO_CWD)?.forge.pullRequest?.url).toBe(
      "https://github.com/acme/repo/pull/123",
    );
    expect(subscribe).not.toHaveBeenCalled();
    expect(service.getMetrics()).toMatchObject({
      workspaceListenerCount: 0,
      workingTreeWatchTargetCount: 0,
      repositoryTargetCount: 0,
    });

    // After release grace expires, the orphan target is released cleanly while runtimeStore retains the snapshot.
    await vi.advanceTimersByTimeAsync(90_000);
    await flushPromises();
    expect(service.getMetrics().workspaceTargetCount).toBe(0);
    expect(runtimeStore.get(REPO_CWD)?.forge.pullRequest?.url).toBe(
      "https://github.com/acme/repo/pull/123",
    );

    await service.dispose();
  });

  test("registerWorkspace immediately promotes an already-queued background getSnapshot ahead of remaining background refreshes", async () => {
    const started: string[] = [];
    const deferredByCwd = new Map<
      string,
      ReturnType<typeof createDeferred<CheckoutSnapshotFacts>>
    >();
    const service = createService({
      getCheckoutSnapshotFacts: vi.fn((cwd: string) => {
        started.push(cwd);
        const deferred = createDeferred<CheckoutSnapshotFacts>();
        deferredByCwd.set(cwd, deferred);
        return deferred.promise;
      }),
    });

    // Saturate all 4 admission slots with background refreshes, then queue 2 more background cwds.
    const slotCwds = Array.from({ length: 4 }, (_, i) => join(REPO_CWD, `slot-${i}`));
    const queuedLow = join(REPO_CWD, "queued-low");
    const queuedPromoted = join(REPO_CWD, "queued-promoted");

    const inflight = [
      ...slotCwds.map((cwd) =>
        service.getSnapshot(cwd, {
          includeForge: true,
          priority: "background",
          reason: "ambient-hydration",
        }),
      ),
      service.getSnapshot(queuedLow, {
        includeForge: true,
        priority: "background",
        reason: "ambient-hydration",
      }),
      service.getSnapshot(queuedPromoted, {
        includeForge: true,
        priority: "background",
        reason: "ambient-hydration",
      }),
    ];
    await flushPromises();
    expect(started).toEqual(slotCwds);

    // Focusing/registering queuedPromoted jumps it ahead of queuedLow in workspaceRefreshLimit.
    const sub = service.registerWorkspace({ cwd: queuedPromoted }, vi.fn());

    // Release one admission slot -> queuedPromoted must start before queuedLow.
    deferredByCwd.get(slotCwds[0]!)!.resolve(createCheckoutFacts(slotCwds[0]!));
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    expect(started[4]).toBe(queuedPromoted);

    for (const cwd of [...slotCwds.slice(1), queuedPromoted]) {
      deferredByCwd.get(cwd)!.resolve(createCheckoutFacts(cwd));
    }
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    expect(started[5]).toBe(queuedLow);
    deferredByCwd.get(queuedLow)!.resolve(createCheckoutFacts(queuedLow));
    await Promise.all(inflight);

    sub.unsubscribe();
    await service.dispose();
  });

  test("retained Git-only snapshots stay marked unhydrated for hosted repos and do not short-circuit background includeForge reads", async () => {
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({
      getPullRequestStatus,
    });
    const runtimeStore = createWorkspaceRuntimeStore();
    service.onSnapshotUpdated((snapshot) => runtimeStore.set(snapshot));

    // Initial Git-only read on a hosted GitHub repo seeds forge identity ("github") while leaving forge unhydrated.
    await service.getGitSnapshot(REPO_CWD);
    expect(runtimeStore.get(REPO_CWD)?.forge.forge).toBe("github");
    expect(isSnapshotHydrated(runtimeStore.get(REPO_CWD))).toBe(false);
    expect(getPullRequestStatus).not.toHaveBeenCalled();

    // Let the orphan target release into retainedSnapshots after the default 90s release grace.
    await vi.advanceTimersByTimeAsync(90_000);
    await flushPromises();
    expect(service.getMetrics().workspaceTargetCount).toBe(0);

    // Subsequent background includeForge hydration must wait for real Forge loading instead of returning the retained Git-only snapshot.
    const hydrated = await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(hydrated.forge.pullRequest?.url).toBe("https://github.com/acme/repo/pull/123");
    expect(isSnapshotHydrated(hydrated)).toBe(true);

    // Local filesystem remotes (no forge host) satisfy retained includeForge reads immediately
    // without blocking on the background revalidation read.
    const localRemoteCwd = join(REPO_CWD, "local-remote");
    const revalidationFacts = createDeferred<CheckoutSnapshotFacts>();
    const localFacts = vi
      .fn<(cwd: string) => Promise<CheckoutSnapshotFacts>>()
      .mockResolvedValueOnce(
        createCheckoutFacts(localRemoteCwd, { remoteUrl: "/tmp/upstream.git" }),
      )
      .mockImplementationOnce(() => revalidationFacts.promise);
    const localService = createService({
      getPullRequestStatus,
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, { remoteUrl: "/tmp/upstream.git" }),
      ),
      getCheckoutSnapshotFacts: localFacts,
    });
    await localService.getGitSnapshot(localRemoteCwd);
    await vi.advanceTimersByTimeAsync(90_000);
    await flushPromises();
    expect(localService.getMetrics().workspaceTargetCount).toBe(0);

    // Must resolve from the retained snapshot immediately while revalidationFacts is still pending.
    const localRetained = await localService.getSnapshot(localRemoteCwd, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });
    expect(localRetained.git.remoteUrl).toBe("/tmp/upstream.git");
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);

    revalidationFacts.resolve(
      createCheckoutFacts(localRemoteCwd, { remoteUrl: "/tmp/upstream.git" }),
    );
    await flushPromises();
    await localService.dispose();
    await service.dispose();
  });

  test("observeForge polls Forge PR status with zero filesystem watchers and delivers open -> merged to listeners and onSnapshotUpdated", async () => {
    const pollUnsubscribe = vi.fn();
    let onPollStatus: ((status: CurrentPullRequestStatus | null) => void) | null = null;
    const retainCurrentPullRequestStatusPoll = vi.fn((input) => {
      onPollStatus = input.onStatus ?? null;
      return { unsubscribe: pollUnsubscribe };
    });
    const githubService: ForgeService = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll,
    };
    const openPr = createPullRequestStatusResult().status!;
    const service = createService({
      github: githubService,
      getPullRequestStatus: vi.fn(async () => createPullRequestStatusResult({ status: openPr })),
    });
    const runtimeStore = createWorkspaceRuntimeStore();
    const publishedSnapshots: WorkspaceGitRuntimeSnapshot[] = [];
    service.onSnapshotUpdated((snapshot) => {
      runtimeStore.set(snapshot);
      publishedSnapshots.push(snapshot);
    });

    // Hydrate via one-shot getSnapshot and let orphan target release into retainedSnapshots.
    await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });
    await vi.advanceTimersByTimeAsync(90_000);
    await flushPromises();
    expect(service.getMetrics().workspaceTargetCount).toBe(0);

    // Attach Forge-only PR polling from the retained snapshot: zero working-tree or .git watchers!
    const forgeUpdates: WorkspaceGitRuntimeSnapshot[] = [];
    const sub = service.observeForge({ cwd: REPO_CWD }, (snapshot) => {
      forgeUpdates.push(snapshot);
    });
    await flushPromises();

    expect(retainCurrentPullRequestStatusPoll).toHaveBeenCalledTimes(1);
    expect(service.getMetrics()).toMatchObject({
      workspaceTargetCount: 1,
      workspaceListenerCount: 0,
      forgeListenerCount: 1,
      workingTreeWatchTargetCount: 0,
      repositoryTargetCount: 0,
    });

    // Simulate Forge PR poll reporting open -> merged transition.
    expect(onPollStatus).not.toBeNull();
    onPollStatus!({
      ...openPr,
      state: "MERGED",
      isMerged: true,
      checksStatus: "success",
    });

    expect(forgeUpdates).toHaveLength(1);
    expect(forgeUpdates[0]?.forge.pullRequest?.isMerged).toBe(true);
    expect(runtimeStore.get(REPO_CWD)?.forge.pullRequest?.isMerged).toBe(true);
    expect(publishedSnapshots.at(-1)?.forge.pullRequest?.isMerged).toBe(true);

    // Releasing Forge-only observation stops the poll and cleans up the target immediately.
    sub.unsubscribe();
    expect(pollUnsubscribe).toHaveBeenCalledTimes(1);
    expect(service.getMetrics()).toMatchObject({
      workspaceTargetCount: 0,
      workspaceListenerCount: 0,
      forgeListenerCount: 0,
      workingTreeWatchTargetCount: 0,
      repositoryTargetCount: 0,
    });

    await service.dispose();
  });

  test("upgrading and downgrading between registerWorkspace and observeForge preserves the PR poll without teardown or duplication", async () => {
    vi.useRealTimers();
    const tempDir = createTempDirSync("paseo-forge-observe-");
    const gitDir = join(tempDir, ".git");
    mkdirSync(gitDir);
    const pollUnsubscribe = vi.fn();
    const retainCurrentPullRequestStatusPoll = vi.fn(() => ({
      unsubscribe: pollUnsubscribe,
    }));
    const githubService: ForgeService = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll,
    };
    const service = createService({
      github: githubService,
      resolveAbsoluteGitDir: vi.fn(async () => gitDir),
      getPullRequestStatus: vi.fn(async () => createPullRequestStatusResult()),
    });

    try {
      // Start with full live watch (Mode 1).
      const fullSub = service.registerWorkspace({ cwd: tempDir }, () => {});
      await vi.waitFor(() => {
        expect(service.getMetrics()).toMatchObject({
          workspaceListenerCount: 1,
          forgeListenerCount: 0,
          workingTreeWatchTargetCount: 1,
          repositoryTargetCount: 1,
        });
      });
      expect(retainCurrentPullRequestStatusPoll).toHaveBeenCalledTimes(1);
      expect(pollUnsubscribe).toHaveBeenCalledTimes(0);

      // Downgrade cleanly: attach Forge-only before releasing full watch.
      const forgeSub = service.observeForge({ cwd: tempDir }, () => {});
      fullSub.unsubscribe();

      // Filesystem watchers drop immediately to 0, while the existing PR poll stays uninterrupted!
      expect(retainCurrentPullRequestStatusPoll).toHaveBeenCalledTimes(1);
      expect(pollUnsubscribe).toHaveBeenCalledTimes(0);
      expect(service.getMetrics()).toMatchObject({
        workspaceTargetCount: 1,
        workspaceListenerCount: 0,
        forgeListenerCount: 1,
        workingTreeWatchTargetCount: 0,
        repositoryTargetCount: 0,
      });

      // Upgrade cleanly back to full live watch: attach full watch before releasing Forge-only.
      const fullSub2 = service.registerWorkspace({ cwd: tempDir }, () => {});
      forgeSub.unsubscribe();
      await vi.waitFor(() => {
        expect(service.getMetrics()).toMatchObject({
          workspaceTargetCount: 1,
          workspaceListenerCount: 1,
          forgeListenerCount: 0,
          workingTreeWatchTargetCount: 1,
          repositoryTargetCount: 1,
        });
      });

      // Filesystem watchers re-attach, still using the exact same single PR poll subscription!
      expect(retainCurrentPullRequestStatusPoll).toHaveBeenCalledTimes(1);
      expect(pollUnsubscribe).toHaveBeenCalledTimes(0);

      fullSub2.unsubscribe();
    } finally {
      await service.dispose();
    }
  });

  test("transient forge errors do not mark snapshots as loaded and recover on subsequent includeForge reads", async () => {
    const openPr = createPullRequestStatusResult().status!;
    const getPullRequestStatus = vi
      .fn<() => Promise<PullRequestStatusResult>>()
      .mockRejectedValueOnce(new Error("gh rate limit exceeded"))
      .mockResolvedValueOnce(createPullRequestStatusResult({ status: openPr }));

    const service = createService({
      getPullRequestStatus,
    });

    // First read fails transiently: snapshot carries forge.error and must NOT count as loaded.
    const errored = await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });
    expect(errored.forge.error?.message).toContain("gh rate limit exceeded");
    expect(snapshotHasLoadedForge(errored)).toBe(false);

    // Subsequent non-forced includeForge read must retry instead of returning the cached error.
    const recovered = await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });
    expect(getPullRequestStatus).toHaveBeenCalledTimes(2);
    expect(recovered.forge.error).toBeNull();
    expect(recovered.forge.pullRequest?.url).toBe(openPr.url);
    expect(snapshotHasLoadedForge(recovered)).toBe(true);

    // Non-auth throw from isAuthenticated (e.g. CLI timeout) surfaces authState: "error" + forge.error
    // instead of poisoning the snapshot as "unauthenticated".
    const timeoutCwd = join(REPO_CWD, "auth-timeout");
    const isAuthenticated = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error("gh auth status timed out"))
      .mockResolvedValueOnce(true);
    const timeoutService = createService({
      github: {
        ...createGitHubServiceStub(),
        isAuthenticated,
        authProbeCanThrow: true,
      },
      getPullRequestStatus: vi.fn(async () => createPullRequestStatusResult({ status: openPr })),
    });
    const timedOut = await timeoutService.getSnapshot(timeoutCwd, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });
    expect(timedOut.forge.authState).toBe("error");
    expect(timedOut.forge.error?.message).toContain("gh auth status timed out");
    expect(snapshotHasLoadedForge(timedOut)).toBe(false);

    const recoveredAfterTimeout = await timeoutService.getSnapshot(timeoutCwd, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });
    expect(recoveredAfterTimeout.forge.authState).toBe("authenticated");
    expect(recoveredAfterTimeout.forge.pullRequest?.url).toBe(openPr.url);
    expect(snapshotHasLoadedForge(recoveredAfterTimeout)).toBe(true);

    await timeoutService.dispose();
    await service.dispose();
  });

  test("Forge-only target revalidates local Git on non-forced getSnapshot after an external branch change", async () => {
    let activeBranch = "feature-a";
    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) =>
      createCheckoutFacts(cwd, { currentBranch: activeBranch }),
    );
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, { currentBranch: activeBranch }),
    );
    const getPullRequestStatus = vi.fn(async () =>
      createPullRequestStatusResult({
        status: {
          ...createPullRequestStatusResult().status!,
          headRefName: activeBranch,
        },
      }),
    );
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutStatus,
      getPullRequestStatus,
      now: () => new Date(nowMs),
    });

    const forgeSub = service.observeForge({ cwd: REPO_CWD }, () => {});
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(1);

    // Simulate an external branch switch while the target is Forge-only (no filesystem watchers).
    activeBranch = "feature-b";
    nowMs += 10_000;
    const staleWhileRevalidate = await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      reason: "checkout-pr-status",
    });
    expect(staleWhileRevalidate.git.currentBranch).toBe("feature-a");

    // Background revalidation picks up the new branch from disk.
    await vi.advanceTimersByTimeAsync(0);
    await flushPromises();
    expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
    const updated = await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      reason: "checkout-pr-status",
    });
    expect(updated.git.currentBranch).toBe("feature-b");

    forgeSub.unsubscribe();
    await service.dispose();
  });

  test("onWorkspaceStateMayHaveChanged and markUnwatchedStateStale invalidate unwatched snapshots and notify runtimeStore without erasing displayed data", async () => {
    const github = createGitHubServiceStub();
    const openPr = createPullRequestStatusResult().status!;
    const getPullRequestStatus = vi
      .fn<() => Promise<PullRequestStatusResult>>()
      .mockResolvedValueOnce({
        featuresEnabled: true,
        authState: "authenticated",
        status: null,
      })
      .mockResolvedValueOnce({
        featuresEnabled: true,
        authState: "authenticated",
        status: openPr,
      });

    const service = createService({
      github,
      getPullRequestStatus,
    });
    const runtimeStore = createWorkspaceRuntimeStore();
    connectWorkspaceGitToRuntimeStore(service, runtimeStore);

    // Hydrate while connected (no PR yet), then disconnect and let orphan target release.
    await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      priority: "background",
      reason: "ambient-hydration",
    });
    await vi.advanceTimersByTimeAsync(90_000);
    await flushPromises();
    expect(service.getMetrics().workspaceTargetCount).toBe(0);
    expect(runtimeStore.get(REPO_CWD)?.forge.pullRequest).toBeNull();
    expect(runtimeStore.isStale(REPO_CWD)).toBe(false);

    // While disconnected, agent runs `gh pr create` -> onWorkspaceStateMayHaveChanged fires.
    service.onWorkspaceStateMayHaveChanged(REPO_CWD);
    expect(github.invalidate).toHaveBeenCalledWith({ cwd: REPO_CWD });
    expect(runtimeStore.isStale(REPO_CWD)).toBe(true);
    // Cached snapshot stays readable so sidebar does not flicker blank while re-fetching on reconnect.
    expect(runtimeStore.get(REPO_CWD)?.git.currentBranch).toBe("main");

    // Reconnecting session re-hydrates and clears staleness, surfacing the newly created PR.
    const refreshed = await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      priority: "background",
      reason: "live-watch-exit-hydration",
    });
    expect(refreshed.forge.pullRequest?.url).toBe(openPr.url);
    expect(runtimeStore.isStale(REPO_CWD)).toBe(false);
    expect(runtimeStore.get(REPO_CWD)?.forge.pullRequest?.url).toBe(openPr.url);

    // markUnwatchedStateStale skips live-watched cwds but marks unwatched cwds stale.
    const liveSub = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
    service.markUnwatchedStateStale(REPO_CWD);
    expect(runtimeStore.isStale(REPO_CWD)).toBe(false);

    liveSub.unsubscribe();
    await vi.advanceTimersByTimeAsync(90_000);
    await flushPromises();
    service.markUnwatchedStateStale(REPO_CWD);
    expect(runtimeStore.isStale(REPO_CWD)).toBe(true);

    await service.dispose();
  });

  test("Forge-only polls and invalidated in-flight refreshes do not clear runtimeStore staleness", async () => {
    const firstGitDeferred = createDeferred<CheckoutSnapshotFacts>();
    const secondGitDeferred = createDeferred<CheckoutSnapshotFacts>();
    const openPr = createPullRequestStatusResult().status!;
    const mergedPr = { ...openPr, state: "merged" as const, isMerged: true };
    const getCheckoutSnapshotFacts = vi
      .fn<(cwd: string) => Promise<CheckoutSnapshotFacts>>()
      .mockResolvedValueOnce(createCheckoutFacts(REPO_CWD, { currentBranch: "feature" }))
      .mockImplementationOnce(() => firstGitDeferred.promise)
      .mockImplementationOnce(() => secondGitDeferred.promise);
    const getPullRequestStatus = vi.fn<() => Promise<PullRequestStatusResult>>().mockResolvedValue({
      featuresEnabled: true,
      authState: "authenticated",
      status: openPr,
    });

    let onPollStatus: ((status: PullRequestStatusResult["status"]) => void) | null = null;
    const github = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll: vi.fn((input) => {
        onPollStatus = input.onStatus ?? null;
        return { unsubscribe: vi.fn() };
      }),
    };

    const service = createService({
      github,
      getCheckoutSnapshotFacts,
      getPullRequestStatus,
    });
    const runtimeStore = createWorkspaceRuntimeStore();
    connectWorkspaceGitToRuntimeStore(service, runtimeStore);

    // Initial hydration and switch to Mode 2 (Forge-only).
    await service.getSnapshot(REPO_CWD, { includeForge: true, priority: "background" });
    const forgeSub = service.observeForge({ cwd: REPO_CWD }, () => {});
    await flushPromises();
    expect(runtimeStore.isStale(REPO_CWD)).toBe(false);

    // Unwatched invalidation happens while Forge-only polling is active.
    service.markUnwatchedStateStale(REPO_CWD);
    expect(runtimeStore.isStale(REPO_CWD)).toBe(true);

    // A Forge-only poll emission updates the displayed PR without clearing staleness.
    expect(onPollStatus).not.toBeNull();
    onPollStatus!(mergedPr);
    expect(runtimeStore.get(REPO_CWD)?.forge.pullRequest?.isMerged).toBe(true);
    expect(runtimeStore.isStale(REPO_CWD)).toBe(true);

    // Start a refresh, then invalidate again before it finishes -> stale in-flight read must not clear staleness.
    const staleInFlight = service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "test-force",
    });
    await flushPromises();
    service.markUnwatchedStateStale(REPO_CWD);
    firstGitDeferred.resolve(createCheckoutFacts(REPO_CWD, { currentBranch: "feature" }));
    await staleInFlight;
    expect(runtimeStore.isStale(REPO_CWD)).toBe(true);

    // A fresh post-invalidation refresh clears staleness even when snapshot fields match.
    const freshRefresh = service.getSnapshot(REPO_CWD, { includeForge: true });
    await flushPromises();
    secondGitDeferred.resolve(createCheckoutFacts(REPO_CWD, { currentBranch: "feature" }));
    await freshRefresh;
    expect(runtimeStore.isStale(REPO_CWD)).toBe(false);

    forgeSub.unsubscribe();
    await service.dispose();
  });
});
