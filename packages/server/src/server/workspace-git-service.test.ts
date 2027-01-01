import { isDeepStrictEqual } from "node:util";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path, { join } from "node:path";
import { createTempDir, removeTempDirSync } from "../test-utils/temp-dir.js";
import type pino from "pino";
import { ForgeAuthenticationError, ForgeCliMissingError } from "../services/forge-cli-command.js";
import type { ForgeService } from "../services/forge-service.js";
import { createGitHubService } from "../services/github-service.js";
import type {
  CheckoutIdentity,
  CheckoutSnapshotFacts,
  CheckoutStatusGit,
  PullRequestStatusResult,
  RemoteFetchOutcome,
} from "../utils/checkout-git.js";
import {
  BACKGROUND_GIT_FETCH_INTERVAL_MS,
  BACKGROUND_GIT_FETCH_MAX_BACKOFF_MS,
  PriorityConcurrencyLimit,
  WORKSPACE_GIT_OBSERVATION_REENSURE_INTERVAL_MS,
  WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY,
  WORKSPACE_GIT_REFRESH_CONCURRENCY,
  WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS,
  WorkspaceGitServiceImpl,
  computeBackgroundGitFetchDelayMs,
  sameWorkspaceGitRuntimeSnapshot,
  type WorkspaceGitRuntimeSnapshot,
  workspaceFolderExists,
} from "./workspace-git-service.js";
import { FileObservationLimitError } from "./file-observer/index.js";
import { parseGitConfigSections } from "./git-config-sections.js";

const REPO_CWD = path.resolve("/tmp/repo");

function createLogger() {
  const logger = {
    child: () => logger,
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  };
  return logger;
}

/** Leaves out the updates that differ from the one before only in their fetch state. */
function withoutFetchProgress(
  snapshots: readonly WorkspaceGitRuntimeSnapshot[],
): WorkspaceGitRuntimeSnapshot[] {
  return snapshots.filter((snapshot, index) => {
    const previous = snapshots[index - 1];
    return (
      !previous ||
      isDeepStrictEqual(previous.fetchState, snapshot.fetchState) ||
      !isDeepStrictEqual({ ...previous, fetchState: null }, { ...snapshot, fetchState: null })
    );
  });
}

function createSnapshot(
  cwd: string,
  overrides?: {
    git?: Partial<WorkspaceGitRuntimeSnapshot["git"]>;
    forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]>;
  },
): WorkspaceGitRuntimeSnapshot {
  const base: WorkspaceGitRuntimeSnapshot = {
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

  const featuresEnabled = overrides?.forge?.featuresEnabled ?? base.forge.featuresEnabled;
  const authState =
    overrides?.forge?.authState ?? (featuresEnabled ? "authenticated" : "no_remote");
  const forgeName = resolveSnapshotForgeName(featuresEnabled, overrides);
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
      ...(forgeName ? { forge: forgeName } : {}),
      pullRequest: resolveSnapshotPullRequest(base, overrides),
      error: resolveSnapshotError(base, overrides),
    },
    // Every remote these fixtures use is on github.com.
    ...(forgeName ? { forgeWeb: { host: "github.com" } } : {}),
  };
}

function hasForgeOverride(
  overrides: { forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]> } | undefined,
  key: keyof WorkspaceGitRuntimeSnapshot["forge"],
): boolean {
  return Boolean(overrides?.forge && key in overrides.forge);
}

function resolveSnapshotForgeName(
  featuresEnabled: boolean,
  overrides: { forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]> } | undefined,
): string | undefined {
  if (hasForgeOverride(overrides, "forge")) {
    return overrides?.forge?.forge;
  }
  return featuresEnabled ? "github" : undefined;
}

function resolveSnapshotPullRequest(
  base: WorkspaceGitRuntimeSnapshot,
  overrides: { forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]> } | undefined,
): WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"] {
  if (hasForgeOverride(overrides, "pullRequest")) {
    return overrides?.forge?.pullRequest ?? null;
  }
  return base.forge.pullRequest;
}

function resolveSnapshotError(
  base: WorkspaceGitRuntimeSnapshot,
  overrides: { forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]> } | undefined,
): WorkspaceGitRuntimeSnapshot["forge"]["error"] {
  if (hasForgeOverride(overrides, "error")) {
    return overrides?.forge?.error ?? null;
  }
  return base.forge.error;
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

function createCheckoutSnapshotFacts(cwd: string): CheckoutSnapshotFacts {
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
    branchRemoteName: "origin",
    branchMergeRef: "refs/heads/main",
    fetchRemotes: ["origin"],
    upstreamStatus: { state: "none" },
    pushTarget: null,
    pullRequestLookupTarget: { headRef: "main" },
  };
}

function createPullRequestStatusResult(
  overrides?: Partial<PullRequestStatusResult>,
): PullRequestStatusResult {
  return {
    status: {
      url: "https://github.com/acme/repo/pull/123",
      title: "Update feature",
      state: "open",
      baseRefName: "main",
      headRefName: "feature",
      isMerged: false,
    },
    authState: "authenticated",
    featuresEnabled: true,
    githubFeaturesEnabled: true,
    ...overrides,
  };
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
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
    createPullRequest: vi.fn(async () => ({
      url: "https://github.com/acme/repo/pull/1",
      number: 1,
    })),
    mergePullRequest: vi.fn(async () => ({ success: true })),
    isAuthenticated: vi.fn(async () => true),
    authProbeCanThrow: true,
    invalidate: vi.fn(),
  };
}

interface CreateServiceTestOptions {
  logger?: ReturnType<typeof createLogger>;
  subscribe?: ReturnType<typeof vi.fn>;
  getCheckoutStatus?: ReturnType<typeof vi.fn>;
  getCheckoutSnapshotFacts?: (cwd: string) => Promise<CheckoutSnapshotFacts>;
  getCheckoutShortstat?: ReturnType<typeof vi.fn>;
  getCheckoutWorktreeState?: ReturnType<typeof vi.fn>;
  getPullRequestStatus?: ReturnType<typeof vi.fn>;
  github?: ForgeService;
  resolveAbsoluteGitDir?: ReturnType<typeof vi.fn>;
  hasOriginRemote?: ReturnType<typeof vi.fn>;
  runGitFetch?: ReturnType<typeof vi.fn>;
  runGitCommand?: ReturnType<typeof vi.fn>;
  getWorkspaceGitSelfHealPhaseMs?: (cwd: string) => number;
  workspaceFolderExists?: (cwd: string) => Promise<boolean>;
  now?: () => Date;
}

function buildDefaultTestServiceDeps() {
  return {
    subscribe: vi.fn(async () => ({
      updateIgnore: vi.fn(async () => {}),
      unsubscribe: vi.fn(async () => {}),
    })),
    getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => createCheckoutSnapshotFacts(cwd)),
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
    forgeOverrides: { github: createGitHubServiceStub() },
    resolveAbsoluteGitDir: vi.fn(async () => join(REPO_CWD, ".git")),
    hasOriginRemote: vi.fn(async () => false),
    runGitFetch: vi.fn(async () => ({ changes: [], failures: [] })),
    runGitCommand: vi.fn(async () => ({
      stdout: `${REPO_CWD}\n`,
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    })),
    getWorkspaceGitSelfHealPhaseMs: vi.fn(() => 30_000),
    workspaceFolderExists: vi.fn(async () => true),
    createWatcherLivenessCanary: vi.fn(() => ({
      path: "",
      filterEvents: (events) => events,
      verify: vi.fn(async () => {}),
    })),
    now: () => new Date("2026-04-12T00:00:00.000Z"),
    // No retry jitter, so recovery deadlines in these tests are exact.
    random: () => 0,
  };
}

// Registering a workspace reads the checkout once at start, then runs a
// lightweight coverage probe once watchers subscribe (only refreshing again if state moved).
function createService(options?: CreateServiceTestOptions) {
  const deps = { ...buildDefaultTestServiceDeps(), ...options };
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
  return new WorkspaceGitServiceImpl({
    logger: (options?.logger ?? createLogger()) as unknown as pino.Logger,
    paseoHome: "/tmp/paseo-test",
    deps,
  });
}

type WatchCallback = (error: Error | null, events: Array<{ path: string; type: "update" }>) => void;

interface FolderBackedGitOptions {
  facts?: (cwd: string) => CheckoutSnapshotFacts;
  unwatchableDirectories?: string[];
  heldWatch?: { directory: string; release: Promise<void> };
}

type RunGitFetch = NonNullable<
  ConstructorParameters<typeof WorkspaceGitServiceImpl>[0]["deps"]
>["runGitFetch"];

function createFolderBackedGit(options?: FolderBackedGitOptions) {
  const watchCallbacks = new Map<string, WatchCallback>();
  const subscribe = vi.fn(async (directory: string, callback: WatchCallback) => {
    if (!existsSync(directory) || options?.unwatchableDirectories?.includes(directory)) {
      throw new Error(`Cannot watch ${directory}`);
    }
    if (options?.heldWatch?.directory === directory) {
      await options.heldWatch.release;
    }
    watchCallbacks.set(directory, callback);
    return createAsyncSubscription();
  });
  const getCheckoutSnapshotFacts = vi.fn(
    async (cwd: string): Promise<CheckoutSnapshotFacts> =>
      existsSync(cwd) ? (options?.facts ?? createCheckoutSnapshotFacts)(cwd) : { isGit: false },
  );
  const getCheckoutStatus = vi.fn(async (cwd: string) =>
    existsSync(cwd) ? createCheckoutStatus(cwd) : ({ isGit: false } as const),
  );
  const getCheckoutIdentity = vi.fn(
    async (cwd: string): Promise<CheckoutIdentity> =>
      existsSync(cwd)
        ? {
            isGit: true as const,
            gitCommonDir: null,
            repoRoot: cwd,
            mainRepoRoot: null,
            currentBranch: "main",
            remoteUrl: "https://github.com/acme/repo.git",
            isPaseoOwnedWorktree: false,
          }
        : ({ isGit: false } as const),
  );
  const readCheckoutCoverageState = vi.fn(async (cwd: string) =>
    existsSync(cwd)
      ? {
          headOid: null,
          branchHead: "main",
          isDetached: false,
          isUnborn: false,
          upstreamName: null,
          upstreamGone: false,
          upstreamAheadBehind: null,
          isDirty: false,
          hasUntracked: false,
        }
      : null,
  );
  const getCheckoutShortstat = vi.fn(async (_cwd: string) => ({ additions: 1, deletions: 0 }));
  const getCheckoutWorktreeState = vi.fn(async (_cwd: string) => ({
    isDirty: false,
    diffStat: { additions: 1, deletions: 0 },
  }));
  const runGitCommand = vi.fn(async (args: string[], runOptions: { cwd: string }) => ({
    stdout: args[0] === "rev-parse" ? `${runOptions.cwd}\n` : "",
    stderr: "",
    truncated: false,
    exitCode: 0,
    signal: null,
  }));
  const runGitFetch = vi.fn<RunGitFetch>(async () => ({ changes: [], failures: [] }));
  const callsIn = (fake: ReturnType<typeof vi.fn>, cwd: string) =>
    fake.mock.calls.filter(([calledCwd]) => calledCwd === cwd).length;

  return {
    deps: {
      subscribe,
      getCheckoutSnapshotFacts,
      getCheckoutStatus,
      getCheckoutIdentity,
      readCheckoutCoverageState,
      getCheckoutShortstat,
      getCheckoutWorktreeState,
      runGitCommand,
      runGitFetch,
      workspaceFolderExists: async (cwd: string) => existsSync(cwd),
      now: () => new Date(),
    },
    watchCallbackFor(directory: string): WatchCallback {
      const callback = watchCallbacks.get(directory);
      if (!callback) {
        throw new Error(`No watcher was started for ${directory}`);
      }
      return callback;
    },
    watchAttemptsFor: (directory: string) => callsIn(subscribe, directory),
    pollsOf: (cwd: string) => callsIn(getCheckoutShortstat, cwd),
    fetchesIn: (cwd: string) => callsIn(runGitFetch, cwd),
    gitCommandsIn(cwd: string): number {
      const cwdCommands = [
        getCheckoutSnapshotFacts,
        getCheckoutStatus,
        getCheckoutShortstat,
        getCheckoutWorktreeState,
        runGitFetch,
      ].reduce((count, fake) => count + callsIn(fake, cwd), 0);
      const commandsRunInCwd = runGitCommand.mock.calls.filter(
        ([, runOptions]) => runOptions.cwd === cwd,
      ).length;
      return cwdCommands + commandsRunInCwd;
    },
  };
}

function linkedWorktreeFacts(gitCommonDir: string) {
  return (cwd: string): CheckoutSnapshotFacts => ({
    ...createCheckoutSnapshotFacts(cwd),
    absoluteGitDir: join(gitCommonDir, "worktrees", path.basename(cwd)),
    gitCommonDir,
  });
}

async function settle(assertion: () => void): Promise<void> {
  // Observation setup resolves real filesystem paths even while the polling clock is frozen.
  // Give that I/O wall-clock time without advancing the service's polling deadlines.
  const deadline = performance.now() + 5_000;
  while (true) {
    try {
      assertion();
      return;
    } catch (failure) {
      if (performance.now() >= deadline) throw failure;
    }
    await delay(1);
    await vi.advanceTimersByTimeAsync(0);
  }
}

async function waitForRefreshesToSettle(service: WorkspaceGitServiceImpl): Promise<void> {
  await settle(() => {
    expect(service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
  });
}

async function waitForObservationToSettle(
  service: WorkspaceGitServiceImpl,
  repositoryWorkspaceLinkCount: number,
): Promise<void> {
  await settle(() => {
    const metrics = service.getMetrics();
    expect(metrics.repositoryWorkspaceLinkCount).toBe(repositoryWorkspaceLinkCount);
    expect(metrics.workspaceObservationSetupInFlightCount).toBe(0);
    expect(metrics.workspaceRefreshInFlightCount).toBe(0);
  });
}

async function advanceThroughDegradedPolls(service: WorkspaceGitServiceImpl): Promise<void> {
  for (const delayMs of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
    await vi.advanceTimersByTimeAsync(delayMs);
    await waitForRefreshesToSettle(service);
  }
}

async function advanceThroughWorkingTreeRecoveryAttempts(
  service: WorkspaceGitServiceImpl,
): Promise<void> {
  for (const delayMs of [30_000, 60_000, 120_000]) {
    await vi.advanceTimersByTimeAsync(delayMs);
    await waitForRefreshesToSettle(service);
  }
}

// Stalls every subscription for `watchPath` the way a CPU-starved startup scan does, until the
// service aborts it at the subscribe deadline. Other paths subscribe immediately.
function createStallingWatchSetup(watchPath: string) {
  const signals: AbortSignal[] = [];
  let acceptNext = false;
  let acceptedCallback: WatchCallback | null = null;
  const subscribe = vi.fn(
    async (directory: string, callback: WatchCallback, options?: { signal?: AbortSignal }) => {
      if (directory !== watchPath) {
        return createAsyncSubscription();
      }
      const signal = options?.signal;
      if (!signal) throw new Error("watcher subscribed without a deadline signal");
      signals.push(signal);
      if (acceptNext) {
        acceptNext = false;
        acceptedCallback = callback;
        return createAsyncSubscription();
      }
      return new Promise<ReturnType<typeof createAsyncSubscription>>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  );
  return {
    subscribe,
    signals,
    acceptNextAttempt() {
      acceptNext = true;
    },
    failAcceptedWatcher() {
      acceptedCallback?.(new Error("accepted watcher stopped"), []);
    },
    async expectAttemptAbortedAtDeadline() {
      const signal = signals.at(-1);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
      expect(signal?.aborted).toBe(true);
      expect(signal?.reason).toMatchObject({ name: "WorkspaceGitWatcherSubscriptionTimeoutError" });
    },
    async expectNextAttemptAfter(delayMs: number, service: WorkspaceGitServiceImpl) {
      const attempts = signals.length;
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      await waitForRefreshesToSettle(service);
      expect(signals).toHaveLength(attempts);
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => expect(signals).toHaveLength(attempts + 1));
    },
  };
}

// Several checkouts whose watchers can all fail at once. Unless accepted, no retry
// finishes on its own, so each one holds its setup slot until the subscribe deadline.
function createSimultaneousWatcherOutage(kind: string, checkoutCount: number) {
  const cwds = Array.from({ length: checkoutCount }, (_, index) => `${REPO_CWD}-${index}`);
  const setups = new Map<string, ReturnType<typeof createStallingWatchSetup>>();
  function stallWatcher(cwd: string) {
    const watchPath = kind === "repository metadata" ? join(cwd, ".git") : cwd;
    const setup = createStallingWatchSetup(watchPath);
    setups.set(watchPath, setup);
    return setup;
  }
  for (const cwd of cwds) {
    stallWatcher(cwd).acceptNextAttempt();
  }
  let startingCount = 0;
  const subscribe = vi.fn(
    async (directory: string, callback: WatchCallback, options?: { signal?: AbortSignal }) => {
      const setup = setups.get(directory);
      return setup ? setup.subscribe(directory, callback, options) : createAsyncSubscription();
    },
  );
  return {
    watchPaths: () => Array.from(setups.keys()),
    // Every attempt after the accepted one.
    retries: () => Array.from(setups.values()).flatMap((setup) => setup.signals.slice(1)),
    subscribedPaths: () => subscribe.mock.calls.map(([directory]) => directory),
    overrides: {
      subscribe,
      getCheckoutSnapshotFacts: async (cwd: string) => createCheckoutSnapshotFacts(cwd),
      getCheckoutStatus: async (cwd: string) => createCheckoutStatus(cwd),
    },
    acceptNextAttempts() {
      for (const setup of setups.values()) {
        setup.acceptNextAttempt();
      }
    },
    async failEveryWatcher(service: WorkspaceGitServiceImpl) {
      const subscriptions = cwds.map((cwd) => service.registerWorkspace({ cwd }, () => {}));
      await waitForObservationToSettle(service, checkoutCount);
      for (const setup of setups.values()) {
        setup.failAcceptedWatcher();
      }
      return () => subscriptions.forEach((subscription) => subscription.unsubscribe());
    },
    // A new checkout whose startup subscribe holds a setup slot until its deadline.
    async startStalledCheckout(service: WorkspaceGitServiceImpl) {
      const cwd = `${REPO_CWD}-starting-${startingCount++}`;
      const setup = stallWatcher(cwd);
      service.registerWorkspace({ cwd }, () => {});
      await settle(() => expect(setup.signals).toHaveLength(1));
    },
  };
}

describe("WorkspaceGitServiceImpl", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("registerWorkspace returns a subscription without an initial snapshot contract", async () => {
    const service = createService();
    const workspaceRuntimeStore = createWorkspaceRuntimeStore();
    service.onSnapshotUpdated((snapshot) => workspaceRuntimeStore.set(snapshot));

    const listener = vi.fn();
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);

    expect(subscription).toEqual({ unsubscribe: expect.any(Function) });
    expect("initial" in subscription).toBe(false);
    expect(listener).not.toHaveBeenCalled();
    expect(workspaceRuntimeStore.get(REPO_CWD)).toBeNull();

    subscription.unsubscribe();
    service.dispose();
  });

  test("shared watches publish to the runtime store before listeners and retain data after teardown", async () => {
    const subscribe = vi.fn(async () => createAsyncSubscription());
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({ subscribe, getPullRequestStatus });
    const store = createWorkspaceRuntimeStore();
    service.onSnapshotUpdated((snapshot) => store.set(snapshot));
    const observed: WorkspaceGitRuntimeSnapshot[] = [];
    const listener = (snapshot: WorkspaceGitRuntimeSnapshot) => {
      expect(store.get(REPO_CWD)).toBe(snapshot);
      observed.push(snapshot);
    };
    const first = service.registerWorkspace({ cwd: REPO_CWD }, listener);
    const second = service.registerWorkspace({ cwd: join(REPO_CWD, ".") }, (snapshot) =>
      listener(snapshot),
    );
    await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "runtime-store",
    });
    await flushPromises();
    expect(observed.length).toBeGreaterThan(0);
    expect(service.getMetrics().workspaceTargetCount).toBe(1);
    const subscriptionCount = subscribe.mock.calls.length;
    const snapshot = store.get(REPO_CWD);
    expect(snapshot?.forge.pullRequest).not.toBeNull();
    first.unsubscribe();
    expect(service.getMetrics().workspaceListenerCount).toBe(1);
    second.unsubscribe();
    expect(service.getMetrics().workspaceTargetCount).toBe(0);
    const pollCount = getPullRequestStatus.mock.calls.length;
    await vi.advanceTimersByTimeAsync(360_000);
    expect(getPullRequestStatus).toHaveBeenCalledTimes(pollCount);
    expect(subscribe).toHaveBeenCalledTimes(subscriptionCount);
    expect(store.get(REPO_CWD)).toBe(snapshot);
    await service.dispose();
  });

  test("a client reconnecting within the release grace reuses the warm target", async () => {
    const getCheckoutStatus = vi.fn(buildDefaultTestServiceDeps().getCheckoutStatus);
    const service = createService({ getCheckoutStatus });
    try {
      const first = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      const snapshot = await service.getSnapshot(REPO_CWD, { includeForge: true });
      await waitForObservationToSettle(service, 1);
      first.unsubscribe();
      expect(service.getMetrics().workspaceTargetCount).toBe(1);
      const reads = getCheckoutStatus.mock.calls.length;

      const second = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toMatchObject(
        snapshot,
      );
      expect(getCheckoutStatus).toHaveBeenCalledTimes(reads);
      second.unsubscribe();

      await vi.advanceTimersByTimeAsync(90_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(0);
    } finally {
      await service.dispose();
    }
  });

  test("past the 90s release grace, getSnapshot returns the retained snapshot immediately while refreshing in the background", async () => {
    const delayedRefresh = createDeferred<CheckoutStatusGit>();
    const delayedStarted = createDeferred<void>();
    let delayNextRefresh = false;
    const getCheckoutStatus = vi.fn(async (cwd: string) => {
      if (!delayNextRefresh) {
        return createCheckoutStatus(cwd, { currentBranch: "main" });
      }
      delayedStarted.resolve();
      return delayedRefresh.promise;
    });
    const service = createService({ getCheckoutStatus });
    const published: WorkspaceGitRuntimeSnapshot[] = [];
    service.onSnapshotUpdated((snapshot) => published.push(snapshot));
    try {
      const first = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      const initial = await service.getSnapshot(REPO_CWD, { includeForge: true });
      await waitForObservationToSettle(service, 1);
      first.unsubscribe();

      await vi.advanceTimersByTimeAsync(90_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(0);

      // Reconnecting past the 90s grace must return the retained snapshot immediately
      // without waiting on the slow background Git refresh.
      delayNextRefresh = true;
      const stale = await service.getSnapshot(REPO_CWD, { includeForge: true });
      expect(stale).toEqual(initial);

      // Background revalidation still runs and publishes the fresh snapshot when it lands.
      await delayedStarted.promise;
      delayedRefresh.resolve(
        createCheckoutStatus(REPO_CWD, { currentBranch: "feature/revalidated" }),
      );
      await settle(() => {
        expect(published.at(-1)?.git.currentBranch).toBe("feature/revalidated");
      });
      await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toMatchObject({
        git: { currentBranch: "feature/revalidated" },
      });
    } finally {
      delayedRefresh.resolve(
        createCheckoutStatus(REPO_CWD, { currentBranch: "feature/revalidated" }),
      );
      await service.dispose();
    }
  });

  test("reconnecting past the 90s release grace stays quiet on unchanged revalidation and emits when Git changed", async () => {
    let branch = "main";
    const getCheckoutStatus = vi.fn(async (cwd: string) =>
      createCheckoutStatus(cwd, { currentBranch: branch }),
    );
    const service = createService({ getCheckoutStatus });
    const published: WorkspaceGitRuntimeSnapshot[] = [];
    service.onSnapshotUpdated((snapshot) => published.push(snapshot));
    try {
      const first = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      await service.getSnapshot(REPO_CWD, { includeForge: true });
      await waitForObservationToSettle(service, 1);
      first.unsubscribe();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(0);
      expect(withoutFetchProgress(published)).toHaveLength(1);

      // Unchanged revalidation after grace must not emit redundant updates.
      const second = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      await waitForRefreshesToSettle(service);
      await waitForObservationToSettle(service, 1);
      expect(withoutFetchProgress(published)).toHaveLength(1);
      second.unsubscribe();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(0);

      // A real Git change during disconnect must emit once revalidation finishes
      // (local Git immediately, followed by background forge hydration for the new branch).
      branch = "feature/changed-while-away";
      const received: WorkspaceGitRuntimeSnapshot[] = [];
      const third = service.registerWorkspace({ cwd: REPO_CWD }, (snapshot) => {
        received.push(snapshot);
      });
      await settle(() => {
        expect(withoutFetchProgress(received)).toHaveLength(2);
      });
      const [localGit, withForge] = withoutFetchProgress(received);
      expect(localGit.git.currentBranch).toBe("feature/changed-while-away");
      expect(withForge.git.currentBranch).toBe("feature/changed-while-away");
      expect(withForge.forge.authState).toBe("authenticated");
      expect(withoutFetchProgress(published)).toHaveLength(3);
      third.unsubscribe();
    } finally {
      await service.dispose();
    }
  });

  test("late refresh retains its snapshot unless a newer target generation already exists, and forced reads bypass retention", async () => {
    const staleStatus = createDeferred<CheckoutStatusGit>();
    const staleStarted = createDeferred<void>();
    let mode: "initial" | "stale" | "newer" | "forced" = "initial";
    const service = new WorkspaceGitServiceImpl({
      logger: createLogger() as unknown as pino.Logger,
      paseoHome: "/tmp/paseo-test",
      releaseGraceMs: 0,
      deps: {
        ...buildDefaultTestServiceDeps(),
        getCheckoutStatus: async (cwd: string) => {
          if (mode === "initial") return createCheckoutStatus(cwd, { currentBranch: "main" });
          if (mode === "stale") {
            staleStarted.resolve();
            return staleStatus.promise;
          }
          if (mode === "newer")
            return createCheckoutStatus(cwd, { currentBranch: "feature/newer" });
          return createCheckoutStatus(cwd, { currentBranch: "feature/forced" });
        },
      },
    });
    try {
      const older = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      await service.getSnapshot(REPO_CWD, { includeForge: true });
      await waitForObservationToSettle(service, 1);
      mode = "stale";
      const staleRefresh = service.getSnapshot(REPO_CWD, {
        includeForge: true,
        force: true,
        reason: "stale",
      });
      await staleStarted.promise;
      older.unsubscribe();

      mode = "newer";
      const newer = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      await service.getSnapshot(REPO_CWD, { includeForge: true, force: true, reason: "newer" });
      newer.unsubscribe();

      // Older target's late refresh resolves after newer target already retained its snapshot.
      staleStatus.resolve(createCheckoutStatus(REPO_CWD, { currentBranch: "feature/stale" }));
      await staleRefresh;

      // Non-forced read gets the newer retained snapshot, not the stale one.
      mode = "forced";
      await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toMatchObject({
        git: { currentBranch: "feature/newer" },
      });

      // Forced read bypasses the retained snapshot and returns fresh Git state.
      await expect(
        service.getSnapshot(REPO_CWD, {
          includeForge: true,
          force: true,
          reason: "explicit-refresh",
        }),
      ).resolves.toMatchObject({
        git: { currentBranch: "feature/forced" },
      });
    } finally {
      staleStatus.resolve(createCheckoutStatus(REPO_CWD, { currentBranch: "feature/stale" }));
      await service.dispose();
    }
  });

  test("onSnapshotUpdated delivers without workspace subscribers and can unsubscribe", async () => {
    const service = createService();
    const snapshots: WorkspaceGitRuntimeSnapshot[] = [];
    const subscription = service.onSnapshotUpdated((snapshot) => snapshots.push(snapshot));
    try {
      const initial = await service.getSnapshot(REPO_CWD, { includeForge: true });
      expect(snapshots).toEqual([initial]);
      expect(service.getMetrics().workspaceListenerCount).toBe(0);

      await service.getSnapshot(REPO_CWD, { includeForge: true });
      expect(snapshots).toEqual([initial]);

      const refreshed = await service.getSnapshot(REPO_CWD, {
        includeForge: true,
        force: true,
        reason: "unobserved-refresh",
      });
      expect(snapshots).toEqual([initial, refreshed]);

      subscription.unsubscribe();
      await service.getSnapshot(REPO_CWD, {
        includeForge: true,
        force: true,
        reason: "after-unsubscribe",
      });
      expect(snapshots).toEqual([initial, refreshed]);
    } finally {
      await service.dispose();
    }
  });

  test("a retired target's late refresh cannot overwrite the runtime store's newer snapshot", async () => {
    const retiredRead = createDeferred<PullRequestStatusResult>();
    const retiredReadStarted = createDeferred<void>();
    const merged = createPullRequestStatusResult();
    if (!merged.status) throw new Error("Expected pull request status");
    merged.status = { ...merged.status, state: "merged", isMerged: true };
    let reads = 0;
    const service = new WorkspaceGitServiceImpl({
      logger: createLogger() as unknown as pino.Logger,
      paseoHome: "/tmp/paseo-test",
      releaseGraceMs: 0,
      deps: {
        ...buildDefaultTestServiceDeps(),
        getPullRequestStatus: async () => {
          reads += 1;
          if (reads === 1) {
            retiredReadStarted.resolve();
            return retiredRead.promise;
          }
          return merged;
        },
      },
    });
    const store = createWorkspaceRuntimeStore();
    const published: WorkspaceGitRuntimeSnapshot[] = [];
    service.onSnapshotUpdated((snapshot) => {
      store.set(snapshot);
      published.push(snapshot);
    });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
    const oldRefresh = service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "retiring-target",
    });
    try {
      await retiredReadStarted.promise;
      subscription.unsubscribe();
      expect(service.getMetrics().workspaceTargetCount).toBe(0);

      const latest = await service.getSnapshot(REPO_CWD, {
        includeForge: true,
        force: true,
        reason: "replacement-target",
      });
      expect(latest.forge.pullRequest).toMatchObject({ state: "merged", isMerged: true });
      expect(store.get(REPO_CWD)).toBe(latest);

      retiredRead.resolve(createPullRequestStatusResult());
      const retired = await oldRefresh;
      expect(retired.forge.pullRequest).toMatchObject({ state: "open", isMerged: false });
      expect(store.get(REPO_CWD)).toBe(latest);
      expect(published).toEqual([latest]);
    } finally {
      retiredRead.resolve(createPullRequestStatusResult());
      await oldRefresh;
      await service.dispose();
    }
  });

  test("getSnapshot populates github pull request state in the runtime snapshot", async () => {
    const getPullRequestStatus = vi.fn(async () =>
      createPullRequestStatusResult({
        status: {
          url: "https://github.com/acme/repo/pull/999",
          title: "Ship runtime centralization",
          state: "open",
          baseRefName: "main",
          headRefName: "workspace-git-service",
          isMerged: false,
        },
      }),
    );

    const service = createService({
      getPullRequestStatus,
      now: () => new Date("2026-04-12T02:03:04.000Z"),
    });

    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD, {
        forge: {
          pullRequest: {
            url: "https://github.com/acme/repo/pull/999",
            title: "Ship runtime centralization",
            state: "open",
            baseRefName: "main",
            headRefName: "workspace-git-service",
            isMerged: false,
          },
        },
      }),
    );
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("getSnapshot does not probe isAuthenticated for a forge adapter that never throws from it", async () => {
    const gitlabIsAuthenticated = vi.fn(async () => false);
    const gitlabStub: ForgeService = {
      ...createGitHubServiceStub(),
      isAuthenticated: gitlabIsAuthenticated,
      authProbeCanThrow: undefined,
    };
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());

    const service = createService({
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, { remoteUrl: "https://gitlab.com/acme/repo.git" }),
      ),
      getPullRequestStatus,
      forgeOverrides: { gitlab: gitlabStub },
    });

    await service.getSnapshot(REPO_CWD, { includeForge: true });

    expect(gitlabIsAuthenticated).not.toHaveBeenCalled();
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("getSnapshot keeps plain git classification when shortstat lookup fails", async () => {
    const getCheckoutShortstat = vi.fn(async () => {
      throw new Error(
        "Missing Paseo worktree base metadata: /tmp/repo/.git/worktrees/feature/paseo/worktree.json",
      );
    });
    const service = createService({
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          repoRoot: cwd,
          currentBranch: "feature/worktree",
          isPaseoOwnedWorktree: false,
          mainRepoRoot: "/tmp/main-repo",
        }),
      ),
      getCheckoutShortstat,
    });

    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD, {
        git: {
          repoRoot: REPO_CWD,
          currentBranch: "feature/worktree",
          isPaseoOwnedWorktree: false,
          mainRepoRoot: "/tmp/main-repo",
          diffStat: null,
        },
      }),
    );
  });

  test("non-forced workspace refresh does not reload GitHub or emit when state is unchanged", async () => {
    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const service = createService({
      getPullRequestStatus,
      now: () => new Date(nowMs),
    });
    const listener = vi.fn();
    await service.getSnapshot(REPO_CWD, { includeForge: true });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);

    nowMs += 3_000;
    await service.refresh(REPO_CWD);

    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();

    subscription.unsubscribe();
    service.dispose();
  });

  test("cold getSnapshot calls share one workspace target setup and cache the snapshot", async () => {
    const checkoutStatusDeferred = createDeferred<CheckoutStatusGit>();
    const getCheckoutStatus = vi.fn(async () => checkoutStatusDeferred.promise);
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const resolveAbsoluteGitDir = vi.fn(async () => join(REPO_CWD, ".git"));

    const service = createService({
      getCheckoutStatus,
      getPullRequestStatus,
      resolveAbsoluteGitDir,
    });

    const firstSnapshotPromise = service.getSnapshot(REPO_CWD, { includeForge: true });
    const secondSnapshotPromise = service.getSnapshot(join(REPO_CWD, "."), { includeForge: true });
    await vi.waitFor(() => {
      expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    });
    expect(getPullRequestStatus).toHaveBeenCalledTimes(0);
    expect(resolveAbsoluteGitDir).toHaveBeenCalledTimes(0);

    checkoutStatusDeferred.resolve(createCheckoutStatus(REPO_CWD));

    await expect(Promise.all([firstSnapshotPromise, secondSnapshotPromise])).resolves.toEqual([
      createSnapshot(REPO_CWD),
      createSnapshot(REPO_CWD),
    ]);

    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(resolveAbsoluteGitDir).toHaveBeenCalledTimes(0);

    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD),
    );
    expect(getCheckoutStatus).toHaveBeenCalledTimes(1);
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test("a refresh requested after a mutation waits for a new snapshot", async () => {
    const gate = createDeferred<CheckoutStatusGit>();
    let reads = 0;
    const service = createService({
      getCheckoutStatus: (cwd: string) => {
        reads += 1;
        return reads === 1
          ? gate.promise
          : Promise.resolve(createCheckoutStatus(cwd, { currentBranch: "new-base" }));
      },
    });
    const first = service.getSnapshot(REPO_CWD, {
      force: true,
      includeForge: false,
      reason: "before-mutation",
    });
    await vi.waitFor(() => expect(reads).toBe(1));
    const after = service.getSnapshot(REPO_CWD, {
      force: true,
      includeForge: false,
      reason: "after-mutation",
      afterInFlight: true,
    });
    gate.resolve(createCheckoutStatus(REPO_CWD, { currentBranch: "old-base" }));
    await first;
    expect((await after).git.currentBranch).toBe("new-base");
    service.dispose();
  });

  test("bounds refresh generations and re-enqueues hot workspace successors fairly", async () => {
    const hotCwds = Array.from({ length: WORKSPACE_GIT_REFRESH_CONCURRENCY }, (_, index) =>
      path.resolve(`/tmp/hot-repo-${index}`),
    );
    const fifthCwd = path.resolve("/tmp/fifth-repo");
    const firstReadGates = new Map(
      [...hotCwds, fifthCwd].map((cwd) => [cwd, createDeferred<CheckoutStatusGit>()]),
    );
    const pendingFirstReads = new Set(firstReadGates.keys());
    const startedReads: string[] = [];
    const getCheckoutStatus = vi.fn((cwd: string) => {
      startedReads.push(cwd);
      const firstRead = firstReadGates.get(cwd);
      if (firstRead && pendingFirstReads.delete(cwd)) {
        return firstRead.promise;
      }
      return Promise.resolve(createCheckoutStatus(cwd, { currentBranch: "successor" }));
    });
    const service = createService({ getCheckoutStatus });

    const hotInitialReads = hotCwds.map((cwd) => service.getSnapshot(cwd, { includeForge: false }));
    await vi.waitFor(() => {
      expect(startedReads).toEqual(hotCwds);
    });

    const fifthRead = service.getSnapshot(fifthCwd, { includeForge: false });
    const hotSuccessorReads = hotCwds.map((cwd) =>
      service.getSnapshot(cwd, {
        force: true,
        includeForge: false,
        reason: "hot-successor",
      }),
    );
    expect(service.getMetrics()).toMatchObject({
      workspaceRefreshAdmissionActiveCount: WORKSPACE_GIT_REFRESH_CONCURRENCY,
      workspaceRefreshAdmissionPendingCount: 1,
      workspaceRefreshQueuedCount: WORKSPACE_GIT_REFRESH_CONCURRENCY,
    });

    firstReadGates.get(hotCwds[0])?.resolve(createCheckoutStatus(hotCwds[0]));
    await vi.waitFor(() => {
      expect(startedReads).toContain(fifthCwd);
    });
    expect(startedReads.filter((cwd) => cwd === hotCwds[0])).toHaveLength(1);

    for (const [cwd, gate] of firstReadGates) {
      gate.resolve(createCheckoutStatus(cwd));
    }
    await Promise.all([...hotInitialReads, fifthRead, ...hotSuccessorReads]);

    for (const cwd of hotCwds) {
      expect(startedReads.filter((startedCwd) => startedCwd === cwd)).toHaveLength(2);
    }
    expect(startedReads.filter((cwd) => cwd === fifthCwd)).toHaveLength(1);

    service.dispose();
  });

  test("bounds workspace observation setup pipelines", async () => {
    const cwds = Array.from(
      { length: WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY + 2 },
      (_, index) => `/tmp/observation-repo-${index}`,
    );
    const setupGate = createDeferred<void>();
    let activeSetups = 0;
    let maxActiveSetups = 0;
    const subscribe = vi.fn(async () => {
      activeSetups += 1;
      maxActiveSetups = Math.max(maxActiveSetups, activeSetups);
      await setupGate.promise;
      activeSetups -= 1;
      return createAsyncSubscription();
    });
    const runGitCommand = vi.fn(async (_args: string[], options: { cwd: string }) => ({
      stdout: `${options.cwd}\n`,
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    }));
    const service = createService({ subscribe, runGitCommand });

    await Promise.all(cwds.map((cwd) => service.getSnapshot(cwd, { includeForge: false })));
    const subscriptions = cwds.map((cwd) => service.registerWorkspace({ cwd }, vi.fn()));

    await vi.waitFor(() => {
      expect(subscribe).toHaveBeenCalledTimes(WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY);
    });
    expect(maxActiveSetups).toBe(WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY);
    expect(service.getMetrics()).toMatchObject({
      workspaceObservationSetupAdmissionActiveCount: WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY,
      workspaceObservationSetupAdmissionPendingCount: 2,
    });

    setupGate.resolve();
    await vi.waitFor(() => {
      expect(service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    });
    expect(maxActiveSetups).toBe(WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY);

    for (const subscription of subscriptions) {
      subscription.unsubscribe();
    }
    service.dispose();
  });

  test("watcher subscription deadlines release observation admission slots", async () => {
    const cwds = Array.from(
      { length: WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY + 2 },
      (_, index) => path.resolve(`/tmp/deadline-repo-${index}`),
    );
    const stalledSubscriptions = Array.from(
      { length: WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY },
      () => createDeferred<ReturnType<typeof createAsyncSubscription>>(),
    );
    const subscribedPaths: string[] = [];
    const subscribe = vi.fn((watchPath: string) => {
      subscribedPaths.push(watchPath);
      const stalled = stalledSubscriptions.shift();
      return stalled?.promise ?? Promise.resolve(createAsyncSubscription());
    });
    const runGitCommand = vi.fn(async (_args: string[], options: { cwd: string }) => ({
      stdout: `${options.cwd}\n`,
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    }));
    const service = createService({ subscribe, runGitCommand });

    await Promise.all(cwds.map((cwd) => service.getSnapshot(cwd, { includeForge: false })));
    const subscriptions = cwds.map((cwd) => service.registerWorkspace({ cwd }, vi.fn()));

    await vi.waitFor(() => {
      expect(subscribe).toHaveBeenCalledTimes(WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY);
    });

    await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
    await vi.waitFor(() => {
      expect(subscribedPaths).toEqual(expect.arrayContaining(cwds));
      expect(service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    });

    for (const subscription of subscriptions) {
      subscription.unsubscribe();
    }
    service.dispose();
  });

  test("dispose settles queued refresh and observation work and cleans late watchers", async () => {
    const cwds = Array.from({ length: WORKSPACE_GIT_REFRESH_CONCURRENCY + 1 }, (_, index) =>
      path.resolve(`/tmp/dispose-repo-${index}`),
    );
    const refreshGates = new Map(cwds.map((cwd) => [cwd, createDeferred<CheckoutStatusGit>()]));
    const getCheckoutStatus = vi.fn((cwd: string) => {
      const gate = refreshGates.get(cwd);
      if (!gate) {
        throw new Error(`Unexpected cwd: ${cwd}`);
      }
      return gate.promise;
    });
    const watcherGates = Array.from({ length: WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY }, () =>
      createDeferred<ReturnType<typeof createAsyncSubscription>>(),
    );
    const lateSubscriptions = watcherGates.map(() => createAsyncSubscription());
    const lateUnsubscribes = lateSubscriptions.map(({ unsubscribe }) => unsubscribe);
    const subscribe = vi.fn(
      () => watcherGates[subscribe.mock.calls.length - 1]?.promise ?? Promise.reject(),
    );
    const runGitCommand = vi.fn(async (_args: string[], options: { cwd: string }) => ({
      stdout: `${options.cwd}\n`,
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    }));
    const service = createService({ getCheckoutStatus, subscribe, runGitCommand });

    cwds.forEach((cwd) => service.registerWorkspace({ cwd }, vi.fn()));
    await vi.waitFor(
      () => {
        expect(service.getMetrics()).toMatchObject({
          workspaceRefreshAdmissionActiveCount: WORKSPACE_GIT_REFRESH_CONCURRENCY,
          workspaceRefreshAdmissionPendingCount: 1,
          workspaceObservationSetupAdmissionActiveCount:
            WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY,
          workspaceObservationSetupAdmissionPendingCount:
            cwds.length - WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY,
        });
        // Admission precedes asynchronous path setup; dispose only once watchers are pending.
        expect(subscribe).toHaveBeenCalledTimes(WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY);
      },
      { timeout: 10_000 },
    );
    const queuedRefreshSettlement = service.getSnapshot(cwds.at(-1)!, { includeForge: true }).then(
      () => ({ status: "fulfilled" as const, error: null }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );

    service.dispose();

    await expect(queuedRefreshSettlement).resolves.toMatchObject({
      status: "rejected",
      error: { name: "AbortError" },
    });
    await vi.waitFor(() => {
      expect(service.getMetrics()).toMatchObject({
        workspaceRefreshAdmissionPendingCount: 0,
        workspaceObservationSetupAdmissionActiveCount: 0,
        workspaceObservationSetupAdmissionPendingCount: 0,
      });
    });
    expect(subscribe).toHaveBeenCalledTimes(WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY);

    watcherGates.forEach((gate, index) => gate.resolve(lateSubscriptions[index]!));
    refreshGates.forEach((gate, cwd) => gate.resolve(createCheckoutStatus(cwd)));
    await vi.waitFor(() => {
      for (const unsubscribe of lateUnsubscribes) {
        expect(unsubscribe).toHaveBeenCalledTimes(1);
      }
      expect(service.getMetrics().workspaceRefreshAdmissionActiveCount).toBe(0);
    });
  });

  test("cleans a watcher subscription that resolves after its deadline", async () => {
    const lateWatcher = createDeferred<ReturnType<typeof createAsyncSubscription>>();
    const lateSubscription = createAsyncSubscription();
    const subscribe = vi
      .fn()
      .mockImplementationOnce(() => lateWatcher.promise)
      .mockResolvedValue(createAsyncSubscription());
    const service = createService({ subscribe });

    await service.getSnapshot(REPO_CWD, { includeForge: false });
    const workspaceSubscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await vi.waitFor(() => {
      expect(subscribe).toHaveBeenCalledTimes(1);
    });

    await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
    await vi.waitFor(() => {
      expect(service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    });
    lateWatcher.resolve(lateSubscription);

    await vi.waitFor(() => {
      expect(lateSubscription.unsubscribe).toHaveBeenCalledTimes(1);
    });
    workspaceSubscription.unsubscribe();
    service.dispose();
    expect(lateSubscription.unsubscribe).toHaveBeenCalledTimes(1);
  });

  test("rejects new work after disposal", async () => {
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => createCheckoutSnapshotFacts(cwd));
    const runGitCommand = vi.fn();
    const service = createService({ getCheckoutSnapshotFacts, runGitCommand });

    service.dispose();

    expect(() => service.registerWorkspace({ cwd: REPO_CWD }, vi.fn())).toThrow(
      "WorkspaceGitService is disposed",
    );
    await expect(service.getSnapshot(REPO_CWD, { includeForge: true })).rejects.toThrow(
      "WorkspaceGitService is disposed",
    );
    await expect(service.refresh(REPO_CWD)).rejects.toThrow("WorkspaceGitService is disposed");
    await expect(service.requestWorkingTreeWatch(REPO_CWD, vi.fn())).rejects.toThrow(
      "WorkspaceGitService is disposed",
    );
    expect(() => service.scheduleRefreshForCwd(REPO_CWD)).toThrow(
      "WorkspaceGitService is disposed",
    );
    expect(() => service.onWorkspaceStateMayHaveChanged(REPO_CWD)).toThrow(
      "WorkspaceGitService is disposed",
    );
    expect(() => service.invalidateForge(REPO_CWD)).toThrow("WorkspaceGitService is disposed");
    expect(getCheckoutSnapshotFacts).not.toHaveBeenCalled();
    expect(runGitCommand).not.toHaveBeenCalled();
  });

  test("multiple listeners on the same workspace share one observation setup", async () => {
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => createCheckoutSnapshotFacts(cwd));
    const resolveAbsoluteGitDir = vi.fn(async () => join(REPO_CWD, ".git"));

    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    const service = createService({
      getCheckoutSnapshotFacts,
      getPullRequestStatus,
      resolveAbsoluteGitDir,
      now: () => new Date(nowMs),
    });

    const first = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    const second = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    await flushPromises();

    expect(getPullRequestStatus).toHaveBeenCalledTimes(0);
    expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(1);
    expect(resolveAbsoluteGitDir).toHaveBeenCalledTimes(0);

    first.unsubscribe();
    second.unsubscribe();
    service.dispose();
  });

  test("equivalent cwd strings share one workspace target across service entry points", async () => {
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    const resolveAbsoluteGitDir = vi.fn(async () => join(REPO_CWD, ".git"));

    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    const service = createService({
      getPullRequestStatus,
      resolveAbsoluteGitDir,
      now: () => new Date(nowMs),
    });
    const workspaceRuntimeStore = createWorkspaceRuntimeStore();
    service.onSnapshotUpdated((snapshot) => workspaceRuntimeStore.set(snapshot));

    const subscription = service.registerWorkspace({ cwd: join(REPO_CWD, ".") }, vi.fn());

    await expect(service.getSnapshot(join(REPO_CWD, "."), { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD),
    );
    expect(workspaceRuntimeStore.get(REPO_CWD)).toEqual(createSnapshot(REPO_CWD));

    nowMs += 3_000;
    await service.refresh(REPO_CWD);
    await expect(service.getSnapshot(join(REPO_CWD, "."), { includeForge: true })).resolves.toEqual(
      createSnapshot(REPO_CWD),
    );

    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);
    expect(resolveAbsoluteGitDir).toHaveBeenCalledTimes(0);

    subscription.unsubscribe();
    service.dispose();
  });

  test("repo-level fetch intervals are shared for workspaces in the same repo", async () => {
    // Keep the second workspace's observation setup behind its initial snapshot.
    const secondCwd = join(REPO_CWD, "packages", "server");
    const runGitCommand = vi.fn(async (_args, options) => {
      if (options.cwd === secondCwd) await delay(250);
      return {
        stdout: `${REPO_CWD}\n`,
        stderr: "",
        truncated: false,
        exitCode: 0,
        signal: null,
      };
    });
    const firstFetch = createDeferred<void>();
    const runGitFetch = vi.fn(async () => {
      await firstFetch.promise;
      return {
        changes: [{ kind: "moved" as const, ref: "origin/main", beforeOid: "a", afterOid: "b" }],
        failures: [],
      };
    });
    const hasOriginRemote = vi.fn(async () => true);
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      gitCommonDir: join(REPO_CWD, ".git"),
      absoluteGitDir: join(REPO_CWD, ".git"),
    }));
    const getCheckoutRefDerivedState = vi.fn(async (_cwd, facts, current) => ({
      ...current,
      upstreamStatus: facts.upstreamStatus,
    }));
    const resolveAbsoluteGitDir = vi.fn(async () => join(REPO_CWD, ".git"));

    const service = createService({
      runGitCommand,
      getCheckoutSnapshotFacts,
      getCheckoutRefDerivedState,
      resolveAbsoluteGitDir,
      hasOriginRemote,
      runGitFetch,
    });

    const first = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    const second = service.registerWorkspace({ cwd: secondCwd }, vi.fn());
    await vi.waitFor(() => {
      expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
      expect(runGitFetch).toHaveBeenCalledTimes(1);
      expect(service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
    });

    expect(resolveAbsoluteGitDir).toHaveBeenCalledTimes(0);
    expect(hasOriginRemote).toHaveBeenCalledTimes(0);
    expect(runGitFetch).toHaveBeenCalledTimes(1);

    await waitForObservationToSettle(service, 2);

    firstFetch.resolve();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
      expect(getCheckoutRefDerivedState).toHaveBeenCalledTimes(2);
    });

    await vi.advanceTimersByTimeAsync(180_000);
    await flushPromises();

    expect(runGitFetch).toHaveBeenCalledTimes(2);

    first.unsubscribe();
    second.unsubscribe();
    service.dispose();
  });

  test("remote ref name drift outside the fetch interval takes the structural fallback", async () => {
    const runGitFetch = vi
      .fn()
      .mockResolvedValueOnce({
        changes: [],
        nonRemoteRefsChanged: false,
        remoteRefs: new Set(["origin/main"]),
        failures: [],
      })
      .mockResolvedValueOnce({
        changes: [],
        nonRemoteRefsChanged: false,
        remoteRefs: new Set(["origin/main", "origin/new"]),
        failures: [],
      });
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      gitCommonDir: join(REPO_CWD, ".git"),
      absoluteGitDir: join(REPO_CWD, ".git"),
    }));
    const service = createService({
      getCheckoutSnapshotFacts,
      resolveAbsoluteGitDir: vi.fn(async () => join(REPO_CWD, ".git")),
      hasOriginRemote: vi.fn(async () => true),
      runGitFetch,
    });
    const first = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    const second = service.registerWorkspace(
      { cwd: join(REPO_CWD, "packages", "server") },
      vi.fn(),
    );
    await vi.waitFor(() => {
      expect(runGitFetch).toHaveBeenCalledTimes(1);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
      expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
    });
    getCheckoutSnapshotFacts.mockClear();

    await vi.advanceTimersByTimeAsync(180_000);
    await vi.waitFor(() => {
      expect(runGitFetch).toHaveBeenCalledTimes(2);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
    });

    first.unsubscribe();
    second.unsubscribe();
    service.dispose();
  });

  test.each([
    {
      name: "a deleted remote ref every workspace uses as its base",
      result: {
        changes: [{ kind: "deleted" as const, ref: "origin/main", beforeOid: "a" }],
        failures: [],
      },
    },
    {
      name: "a concurrent local ref change",
      result: { changes: [], nonRemoteRefsChanged: true, failures: [] },
    },
  ])("$name refreshes every workspace", async ({ result }) => {
    const releaseFetch = createDeferred<void>();
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      gitCommonDir: join(REPO_CWD, ".git"),
      absoluteGitDir: join(REPO_CWD, ".git"),
    }));
    const getCheckoutRefDerivedState = vi.fn();
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutRefDerivedState,
      resolveAbsoluteGitDir: vi.fn(async () => join(REPO_CWD, ".git")),
      hasOriginRemote: vi.fn(async () => true),
      runGitFetch: vi.fn(async () => {
        await releaseFetch.promise;
        return result;
      }),
    });
    const first = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    const second = service.registerWorkspace(
      { cwd: join(REPO_CWD, "packages", "server") },
      vi.fn(),
    );
    await vi.waitFor(
      () => {
        expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
        expect(service.getMetrics()).toMatchObject({
          repositoryWorkspaceLinkCount: 2,
          workspaceObservationSetupInFlightCount: 0,
          workspaceRefreshInFlightCount: 0,
          fetchInFlightCount: 1,
        });
      },
      { timeout: 10_000 },
    );

    releaseFetch.resolve();
    await vi.waitFor(() => {
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(4);
    });
    expect(getCheckoutRefDerivedState).not.toHaveBeenCalled();

    first.unsubscribe();
    second.unsubscribe();
    service.dispose();
  });

  test("an added remote ref no workspace names refreshes no workspace", async () => {
    const releaseFetch = createDeferred<void>();
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      gitCommonDir: join(REPO_CWD, ".git"),
      absoluteGitDir: join(REPO_CWD, ".git"),
    }));
    const getCheckoutRefDerivedState = vi.fn();
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutRefDerivedState,
      resolveAbsoluteGitDir: vi.fn(async () => join(REPO_CWD, ".git")),
      hasOriginRemote: vi.fn(async () => true),
      runGitFetch: vi.fn(async () => {
        await releaseFetch.promise;
        return {
          changes: [{ kind: "added" as const, ref: "origin/new", afterOid: "b" }],
          failures: [],
        };
      }),
    });
    const first = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    const second = service.registerWorkspace(
      { cwd: join(REPO_CWD, "packages", "server") },
      vi.fn(),
    );
    await vi.waitFor(
      () => {
        expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
        expect(service.getMetrics()).toMatchObject({
          repositoryWorkspaceLinkCount: 2,
          workspaceObservationSetupInFlightCount: 0,
          workspaceRefreshInFlightCount: 0,
          fetchInFlightCount: 1,
        });
      },
      { timeout: 10_000 },
    );

    releaseFetch.resolve();
    await vi.waitFor(() => {
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
    expect(service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
    expect(getCheckoutRefDerivedState).not.toHaveBeenCalled();

    first.unsubscribe();
    second.unsubscribe();
    service.dispose();
  });

  test("a failed narrow remote-ref refresh falls back for that workspace", async () => {
    const releaseFetch = createDeferred<void>();
    const getCheckoutShortstat = vi
      .fn()
      .mockResolvedValueOnce({ additions: 1, deletions: 0 })
      .mockResolvedValue({ additions: 2, deletions: 0 });
    const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      gitCommonDir: join(REPO_CWD, ".git"),
      absoluteGitDir: join(REPO_CWD, ".git"),
    }));
    const getCheckoutRefDerivedState = vi.fn(async () => {
      throw new Error("ref moved again");
    });
    const service = createService({
      getCheckoutSnapshotFacts,
      getCheckoutRefDerivedState,
      getCheckoutShortstat,
      resolveAbsoluteGitDir: vi.fn(async () => join(REPO_CWD, ".git")),
      hasOriginRemote: vi.fn(async () => true),
      runGitFetch: vi.fn(async () => {
        await releaseFetch.promise;
        return {
          changes: [{ kind: "moved" as const, ref: "origin/main", beforeOid: "a", afterOid: "b" }],
          failures: [],
        };
      }),
    });
    const listener = vi.fn();
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);
    await vi.waitFor(() => {
      expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(1);
      expect(service.getMetrics().fetchInFlightCount).toBe(1);
    });

    releaseFetch.resolve();
    // The refresh debounce starts when the fetch result is applied, not when it is released.
    await vi.waitFor(() => {
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => {
      expect(getCheckoutRefDerivedState).toHaveBeenCalledTimes(1);
      expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
      // Initial read, then the fallback when the narrow remote-ref refresh fails.
      expect(getCheckoutShortstat).toHaveBeenCalledTimes(2);
    });
    expect(listener.mock.lastCall?.[0].git.diffStat).toEqual({ additions: 2, deletions: 0 });

    subscription.unsubscribe();
    service.dispose();
  });

  test("explicit forced snapshot refresh recomputes github state and notifies listeners", async () => {
    const getPullRequestStatus = vi
      .fn<() => Promise<PullRequestStatusResult>>()
      .mockResolvedValueOnce(
        createPullRequestStatusResult({
          status: {
            url: "https://github.com/acme/repo/pull/123",
            title: "Before refresh",
            state: "open",
            baseRefName: "main",
            headRefName: "feature",
            isMerged: false,
          },
        }),
      )
      .mockResolvedValueOnce(
        createPullRequestStatusResult({
          status: {
            url: "https://github.com/acme/repo/pull/123",
            title: "After refresh",
            state: "merged",
            baseRefName: "main",
            headRefName: "feature",
            isMerged: true,
          },
        }),
      );

    const nowValues = [new Date("2026-04-12T00:00:00.000Z"), new Date("2026-04-12T00:05:00.000Z")];
    const service = createService({
      getPullRequestStatus,
      now: () => nowValues.shift() ?? new Date("2026-04-12T00:05:00.000Z"),
    });

    const listener = vi.fn();
    const initialSnapshot = await service.getSnapshot(REPO_CWD, { includeForge: true });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);

    expect(initialSnapshot.forge.pullRequest?.title).toBe("Before refresh");

    await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "test-force-github-refresh",
    });
    await flushPromises();

    expect(getPullRequestStatus).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      createSnapshot(REPO_CWD, {
        forge: {
          pullRequest: {
            url: "https://github.com/acme/repo/pull/123",
            title: "After refresh",
            state: "merged",
            baseRefName: "main",
            headRefName: "feature",
            isMerged: true,
          },
        },
      }),
    );

    subscription.unsubscribe();
    service.dispose();
  });

  test("unchanged runtime snapshots do not emit duplicate updates", async () => {
    const getCheckoutStatus = vi
      .fn<() => Promise<CheckoutStatusGit>>()
      .mockResolvedValueOnce(createCheckoutStatus(REPO_CWD, { remoteUrl: null }))
      .mockResolvedValueOnce(
        createCheckoutStatus(REPO_CWD, {
          currentBranch: "feature/runtime-payloads",
          remoteUrl: null,
          aheadBehind: { ahead: 2, behind: 0 },
          aheadOfOrigin: 2,
        }),
      )
      .mockResolvedValueOnce(
        createCheckoutStatus(REPO_CWD, {
          currentBranch: "feature/runtime-payloads",
          remoteUrl: null,
          aheadBehind: { ahead: 2, behind: 0 },
          aheadOfOrigin: 2,
        }),
      );
    const getPullRequestStatus = vi.fn<() => Promise<PullRequestStatusResult>>().mockResolvedValue(
      createPullRequestStatusResult({
        status: {
          url: "https://github.com/acme/repo/pull/123",
          title: "Runtime payloads",
          state: "open",
          baseRefName: "main",
          headRefName: "feature/runtime-payloads",
          isMerged: false,
        },
      }),
    );

    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    const service = createService({
      getCheckoutStatus,
      getPullRequestStatus,
      now: () => new Date(nowMs),
    });

    const listener = vi.fn();
    const initialSnapshot = await service.getSnapshot(REPO_CWD, { includeForge: true });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);

    expect(initialSnapshot.git.currentBranch).toBe("main");

    nowMs += 3_000;
    await service.refresh(REPO_CWD);
    await flushPromises();

    nowMs += 3_000;
    await service.refresh(REPO_CWD);
    await flushPromises();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(
      createSnapshot(REPO_CWD, {
        git: {
          currentBranch: "feature/runtime-payloads",
          remoteUrl: null,
          aheadBehind: { ahead: 2, behind: 0 },
          aheadOfOrigin: 2,
        },
        forge: {
          featuresEnabled: false,
          pullRequest: null,
        },
      }),
    );

    subscription.unsubscribe();
    service.dispose();
  });

  test("forced snapshot refresh emits even when the fingerprint matches", async () => {
    const getCheckoutStatus = vi.fn(async () => createCheckoutStatus(REPO_CWD));
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());
    let nowMs = Date.parse("2026-04-12T00:00:00.000Z");
    const service = createService({
      getCheckoutStatus,
      getPullRequestStatus,
      now: () => new Date(nowMs),
    });

    const listener = vi.fn();
    await service.getSnapshot(REPO_CWD, { includeForge: true });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, listener);

    await service.getSnapshot(REPO_CWD, {
      includeForge: true,
      force: true,
      reason: "test-force-emit",
    });
    await flushPromises();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(createSnapshot(REPO_CWD));

    subscription.unsubscribe();
    service.dispose();
  });

  test("watches nested repository changes through one recursive checkout subscription", async () => {
    const unsubscribe = vi.fn(async () => {});
    const updateIgnore = vi.fn(async () => {});
    const subscribe = vi.fn(async () => ({
      updateIgnore,
      unsubscribe,
    }));
    const service = createService({ subscribe });

    const subscription = await service.requestWorkingTreeWatch(
      path.join(REPO_CWD, "packages", "server"),
      vi.fn(),
    );

    expect(subscription.repoRoot).toBe(REPO_CWD);
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledWith(REPO_CWD, expect.any(Function), {
      ignore: [join(REPO_CWD, ".git")],
      precision: "exact",
      signal: expect.any(AbortSignal),
    });

    subscription.unsubscribe();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    service.dispose();
  });

  test("requestWorkingTreeWatch reference-counts watchers by cwd", async () => {
    const unsubscribe = vi.fn(async () => {});
    const updateIgnore = vi.fn(async () => {});
    const subscribe = vi.fn(async () => ({
      updateIgnore,
      unsubscribe,
    }));
    const service = createService({ subscribe });

    const firstListener = vi.fn();
    const secondListener = vi.fn();
    const first = await service.requestWorkingTreeWatch(REPO_CWD, firstListener);
    const second = await service.requestWorkingTreeWatch(join(REPO_CWD, "."), secondListener);

    expect(first.repoRoot).toBe(REPO_CWD);
    expect(second.repoRoot).toBe(REPO_CWD);
    expect(subscribe).toHaveBeenCalledTimes(1);

    first.unsubscribe();
    expect(unsubscribe).not.toHaveBeenCalled();

    second.unsubscribe();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    service.dispose();
  });

  test.each(["repository metadata", "working tree"])(
    "recovers after a %s watcher subscription times out during setup",
    async (kind) => {
      const watchPath = kind === "repository metadata" ? join(REPO_CWD, ".git") : REPO_CWD;
      let attempts = 0;
      const subscribe = vi.fn(async (directory: string) => {
        if (directory === watchPath && ++attempts === 1) {
          return new Promise<ReturnType<typeof createAsyncSubscription>>(() => {});
        }
        return createAsyncSubscription();
      });
      const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
      const service = createService({ subscribe, getCheckoutStatus });
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      try {
        await settle(() => expect(attempts).toBe(1));
        await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
        await waitForObservationToSettle(service, 1);
        const readsBeforePoll = getCheckoutStatus.mock.calls.length;
        await vi.advanceTimersByTimeAsync(5_000);
        await waitForRefreshesToSettle(service);
        expect(getCheckoutStatus.mock.calls.length).toBeGreaterThan(readsBeforePoll);
        await vi.advanceTimersByTimeAsync(24_999);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await settle(() => expect(attempts).toBe(2));
        // Recovery emits a debounced working-tree refresh before observation takes over.
        await vi.advanceTimersByTimeAsync(1_000);
        await waitForRefreshesToSettle(service);
        const readsAfterRecovery = getCheckoutStatus.mock.calls.length;
        await vi.advanceTimersByTimeAsync(20_000);
        await waitForRefreshesToSettle(service);
        expect(getCheckoutStatus.mock.calls.length).toBe(readsAfterRecovery);
      } finally {
        subscription.unsubscribe();
        await service.dispose();
      }
    },
    15_000,
  );

  test.each(["repository metadata", "working tree"])(
    "aborts each timed-out %s watcher setup and backs retries off toward an hour",
    async (kind) => {
      const watchPath = kind === "repository metadata" ? join(REPO_CWD, ".git") : REPO_CWD;
      const setup = createStallingWatchSetup(watchPath);
      const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
      const service = createService({ subscribe: setup.subscribe, getCheckoutStatus });
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      try {
        await settle(() => expect(setup.signals).toHaveLength(1));
        await setup.expectAttemptAbortedAtDeadline();
        await waitForObservationToSettle(service, 1);
        for (const delayMs of [
          30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000,
        ]) {
          await setup.expectNextAttemptAfter(delayMs, service);
          await setup.expectAttemptAbortedAtDeadline();
        }
        // Degraded polling keeps the checkout fresh while the watcher waits out an hour.
        const readsBeforeCappedWait = getCheckoutStatus.mock.calls.length;
        await setup.expectNextAttemptAfter(3_600_000, service);
        expect(getCheckoutStatus.mock.calls.length).toBeGreaterThanOrEqual(
          readsBeforeCappedWait + 59,
        );
      } finally {
        subscription.unsubscribe();
        await service.dispose();
      }
    },
    30_000,
  );

  test("rejects and unsubscribes a watcher subscription that resolves past its deadline before the timeout timer runs", async () => {
    vi.useFakeTimers();
    let monotonicMs = 1_000;
    const lateSubscription = createAsyncSubscription();
    let attempts = 0;
    const subscribe = vi.fn(async (directory: string) => {
      if (directory === REPO_CWD && ++attempts === 1) {
        // Advance the monotonic clock past the deadline without firing timers, matching a
        // synchronous stall whose subscribe() resolves in a microtask before setTimeout runs.
        monotonicMs += WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS + 500;
        return lateSubscription;
      }
      return createAsyncSubscription();
    });
    const service = createService({ subscribe, monotonicNow: () => monotonicMs });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    try {
      await settle(() => expect(attempts).toBe(1));
      await waitForObservationToSettle(service, 1);
      expect(lateSubscription.unsubscribe).toHaveBeenCalledTimes(1);
      // Confirm timeout backoff was recorded (first retry waits 30s).
      await vi.advanceTimersByTimeAsync(29_999);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => expect(attempts).toBe(2));
    } finally {
      subscription.unsubscribe();
      await service.dispose();
    }
  });

  test.each(["repository metadata", "working tree"])(
    "keeps the %s watcher retry delay when the last observer reconnects",
    async (kind) => {
      const watchPath = kind === "repository metadata" ? join(REPO_CWD, ".git") : REPO_CWD;
      const setup = createStallingWatchSetup(watchPath);
      const service = createService({ subscribe: setup.subscribe, now: () => new Date() });
      const first = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      try {
        await settle(() => expect(setup.signals).toHaveLength(1));
        await setup.expectAttemptAbortedAtDeadline();
        await waitForObservationToSettle(service, 1);
        await setup.expectNextAttemptAfter(30_000, service);
        await setup.expectAttemptAbortedAtDeadline();
        first.unsubscribe();

        await vi.advanceTimersByTimeAsync(15_000);
        const second = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
        try {
          await settle(() => {
            const metrics = service.getMetrics();
            const observationReady =
              metrics.repositoryWorkspaceLinkCount === 1 &&
              metrics.workspaceObservationSetupInFlightCount === 0;
            expect(observationReady || setup.signals.length > 2).toBe(true);
          });
          expect(setup.signals).toHaveLength(2);
          await setup.expectNextAttemptAfter(45_000, service);
          await setup.expectAttemptAbortedAtDeadline();
          await setup.expectNextAttemptAfter(120_000, service);
        } finally {
          second.unsubscribe();
        }
      } finally {
        await service.dispose();
      }
    },
  );

  test.each(["repository metadata", "working tree"])(
    "keeps the scheduled %s watcher retry after an error and a setup timeout",
    async (kind) => {
      const watchPath = kind === "repository metadata" ? join(REPO_CWD, ".git") : REPO_CWD;
      const setup = createStallingWatchSetup(watchPath);
      setup.acceptNextAttempt();
      const service = createService({ subscribe: setup.subscribe, now: () => new Date() });
      const first = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      try {
        await waitForObservationToSettle(service, 1);
        expect(setup.signals).toHaveLength(1);
        setup.failAcceptedWatcher();
        await setup.expectNextAttemptAfter(30_000, service);
        await setup.expectAttemptAbortedAtDeadline();
        first.unsubscribe();

        await vi.advanceTimersByTimeAsync(15_000);
        const second = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
        try {
          await waitForObservationToSettle(service, 1);
          await setup.expectNextAttemptAfter(45_000, service);
        } finally {
          second.unsubscribe();
        }
      } finally {
        await service.dispose();
      }
    },
  );

  test.each(["repository metadata", "working tree"])(
    "an accepted %s watcher subscription resets the setup-timeout backoff",
    async (kind) => {
      const watchPath = kind === "repository metadata" ? join(REPO_CWD, ".git") : REPO_CWD;
      const setup = createStallingWatchSetup(watchPath);
      const service = createService({ subscribe: setup.subscribe });
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      try {
        await settle(() => expect(setup.signals).toHaveLength(1));
        await setup.expectAttemptAbortedAtDeadline();
        for (const delayMs of [30_000, 60_000, 120_000, 240_000, 480_000]) {
          await setup.expectNextAttemptAfter(delayMs, service);
          await setup.expectAttemptAbortedAtDeadline();
        }
        setup.acceptNextAttempt();
        await setup.expectNextAttemptAfter(960_000, service);
        setup.failAcceptedWatcher();
        // The ordinary recovery ladder's ceiling applies again, not the 32-minute timeout step.
        await setup.expectNextAttemptAfter(300_000, service);
        await setup.expectAttemptAbortedAtDeadline();
        await setup.expectNextAttemptAfter(300_000, service);
      } finally {
        subscription.unsubscribe();
        await service.dispose();
      }
    },
    30_000,
  );

  test.each(["repository metadata", "working tree"])(
    "ignores expired %s watcher callbacks after recovery",
    async (kind) => {
      const watchPath = kind === "repository metadata" ? join(REPO_CWD, ".git") : REPO_CWD;
      let attempts = 0;
      const callbacks: Array<
        (error: Error | null, events: Array<{ path: string; type: "update" }>) => void
      > = [];
      const recovered = createAsyncSubscription();
      const subscribe = vi.fn(async (directory: string, callback: (typeof callbacks)[number]) => {
        if (directory === watchPath) callbacks.push(callback);
        if (directory === watchPath && ++attempts === 1) {
          return new Promise<ReturnType<typeof createAsyncSubscription>>(() => {});
        }
        return directory === watchPath ? recovered : createAsyncSubscription();
      });
      const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
      const service = createService({ subscribe, getCheckoutStatus });
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      try {
        await settle(() => expect(attempts).toBe(1));
        await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
        await waitForObservationToSettle(service, 1);
        const readsBeforePoll = getCheckoutStatus.mock.calls.length;
        await vi.advanceTimersByTimeAsync(5_000);
        await waitForRefreshesToSettle(service);
        expect(getCheckoutStatus.mock.calls.length).toBeGreaterThan(readsBeforePoll);
        await vi.advanceTimersByTimeAsync(24_999);
        expect(attempts).toBe(1);
        await vi.advanceTimersByTimeAsync(1);
        await settle(() => expect(attempts).toBe(2));
        // Recovery emits a debounced working-tree refresh before observation takes over.
        await vi.advanceTimersByTimeAsync(1_000);
        await waitForRefreshesToSettle(service);
        const readsAfterRecovery = getCheckoutStatus.mock.calls.length;
        callbacks[0]!(new Error("expired watcher stopped"), []);
        callbacks[0]!(null, [{ path: join(watchPath, "stale.ts"), type: "update" }]);
        expect(recovered.unsubscribe).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(20_000);
        await waitForRefreshesToSettle(service);
        expect(getCheckoutStatus.mock.calls.length).toBe(readsAfterRecovery);
        expect(recovered.unsubscribe).not.toHaveBeenCalled();
      } finally {
        subscription.unsubscribe();
        await service.dispose();
      }
    },
    15_000,
  );

  test.each(["repository metadata", "working tree"])(
    "runs simultaneous %s watcher recoveries two at a time, each with its full deadline",
    async (kind) => {
      const outage = createSimultaneousWatcherOutage(kind, 6);
      const service = createService(outage.overrides);
      const release = await outage.failEveryWatcher(service);
      try {
        await vi.advanceTimersByTimeAsync(30_000);
        await settle(() => expect(outage.retries()).toHaveLength(2));
        for (const started of [4, 6]) {
          await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS - 1);
          expect(outage.retries()).toHaveLength(started - 2);
          expect(outage.retries().filter((signal) => !signal.aborted)).toHaveLength(2);
          await vi.advanceTimersByTimeAsync(1);
          await settle(() => expect(outage.retries()).toHaveLength(started));
        }
      } finally {
        release();
        await service.dispose();
      }
    },
    15_000,
  );

  test.each(["repository metadata", "working tree"])(
    "queues %s watcher recovery in the same slots as startup setups",
    async (kind) => {
      const outage = createSimultaneousWatcherOutage(kind, 1);
      const service = createService(outage.overrides);
      const release = await outage.failEveryWatcher(service);
      try {
        // The retry is due at 30s; two startups hold both slots until 32s and 35s.
        await vi.advanceTimersByTimeAsync(22_000);
        await outage.startStalledCheckout(service);
        await vi.advanceTimersByTimeAsync(3_000);
        await outage.startStalledCheckout(service);
        await vi.advanceTimersByTimeAsync(5_000);
        await settle(() =>
          expect(service.getMetrics().workspaceObservationSetupAdmissionPendingCount).toBe(1),
        );
        expect(outage.retries()).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(2_000);
        await settle(() => expect(outage.retries()).toHaveLength(1));
        await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS - 1);
        expect(outage.retries()[0].aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(outage.retries()[0].aborted).toBe(true);
      } finally {
        release();
        await service.dispose();
      }
    },
  );

  test.each([
    { kind: "working tree", stall: "folder check" },
    { kind: "repository metadata", stall: "canary write" },
  ])(
    "$kind watcher recoveries hung in a $stall hold no setup slot",
    async ({ kind, stall }) => {
      const outage = createSimultaneousWatcherOutage(kind, 2);
      const healthyCwd = `${REPO_CWD}-healthy`;
      let mountHung = false;
      const stalled: string[] = [];
      // Never settles for a checkout on the unresponsive mount.
      const reachMount = (operation: string, target: string) => {
        if (!mountHung || operation !== stall || target.startsWith(healthyCwd)) {
          return Promise.resolve();
        }
        stalled.push(target);
        return new Promise<void>(() => {});
      };
      const service = createService({
        ...outage.overrides,
        workspaceFolderExists: async (cwd: string) => {
          await reachMount("folder check", cwd);
          return true;
        },
        createWatcherLivenessCanary: (watchRoot: string) => ({
          path: join(watchRoot, ".paseo-watcher-canary-test"),
          filterEvents: (events) => events,
          verify: () => reachMount("canary write", watchRoot),
        }),
      });
      const release = await outage.failEveryWatcher(service);
      try {
        await vi.advanceTimersByTimeAsync(29_999);
        await waitForRefreshesToSettle(service);
        // Hung 1ms before the retries are due, so only they can reach it.
        mountHung = true;
        outage.acceptNextAttempts();
        await vi.advanceTimersByTimeAsync(1);
        await settle(() => expect(stalled.toSorted()).toEqual(outage.watchPaths()));
        const healthy = service.registerWorkspace({ cwd: healthyCwd }, () => {});
        await settle(() => expect(outage.subscribedPaths()).toContain(healthyCwd));
        healthy.unsubscribe();
      } finally {
        release();
        await service.dispose();
      }
    },
    15_000,
  );

  test("spreads watcher recoveries that failed together", async () => {
    const outage = createSimultaneousWatcherOutage("working tree", 2);
    const draws = [0, 0.5];
    const service = createService({ ...outage.overrides, random: () => draws.shift() ?? 0 });
    const release = await outage.failEveryWatcher(service);
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      await settle(() => expect(outage.retries()).toHaveLength(1));
      // Half of the 20% jitter window on a 30 second delay.
      await vi.advanceTimersByTimeAsync(2_999);
      expect(outage.retries()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => expect(outage.retries()).toHaveLength(2));
    } finally {
      release();
      await service.dispose();
    }
  });

  test.each(["repository metadata", "working tree"])(
    "refreshes changes missed before %s watcher recovery",
    async (kind) => {
      const watchPath = kind === "repository metadata" ? join(REPO_CWD, ".git") : REPO_CWD;
      let attempts = 0;
      let changed = false;
      const subscribe = vi.fn(async (directory: string) => {
        if (directory === watchPath && ++attempts === 1) {
          return new Promise<ReturnType<typeof createAsyncSubscription>>(() => {});
        }
        return createAsyncSubscription();
      });
      const getCheckoutStatus = vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          isDirty: changed,
          currentBranch: changed ? "feature" : "main",
        }),
      );
      const service = createService({
        subscribe,
        getCheckoutStatus,
        getCheckoutSnapshotFacts: async (cwd) => ({
          ...createCheckoutSnapshotFacts(cwd),
          currentBranch: changed ? "feature" : "main",
        }),
      });
      const snapshots: WorkspaceGitRuntimeSnapshot[] = [];
      service.onSnapshotUpdated((snapshot) => snapshots.push(snapshot));
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      try {
        await settle(() => expect(attempts).toBe(1));
        await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
        await waitForObservationToSettle(service, 1);
        await vi.advanceTimersByTimeAsync(29_999);
        await waitForRefreshesToSettle(service);
        expect(snapshots.at(-1)?.git).toMatchObject({ currentBranch: "main", isDirty: false });
        changed = true;
        await vi.advanceTimersByTimeAsync(1);
        await settle(() => expect(attempts).toBe(2));
        await vi.advanceTimersByTimeAsync(1_000);
        await waitForRefreshesToSettle(service);
        expect(snapshots.at(-1)?.git).toMatchObject(
          kind === "repository metadata" ? { currentBranch: "feature" } : { isDirty: true },
        );
        const readsAfterRecovery = getCheckoutStatus.mock.calls.length;
        await vi.advanceTimersByTimeAsync(20_000);
        await waitForRefreshesToSettle(service);
        expect(getCheckoutStatus.mock.calls.length).toBe(readsAfterRecovery);
      } finally {
        subscription.unsubscribe();
        await service.dispose();
      }
    },
  );

  test.each(["repository metadata", "working tree"])(
    "settles a pending %s watcher retry after the final consumer leaves",
    async (kind) => {
      const watchPath = kind === "repository metadata" ? join(REPO_CWD, ".git") : REPO_CWD;
      let attempts = 0;
      const subscribe = vi.fn(async (directory: string) => {
        if (directory === watchPath) {
          attempts += 1;
          return new Promise<ReturnType<typeof createAsyncSubscription>>(() => {});
        }
        return createAsyncSubscription();
      });
      const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
      const service = createService({ subscribe, getCheckoutStatus });
      const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
      try {
        await settle(() => expect(attempts).toBe(1));
        await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
        await waitForObservationToSettle(service, 1);
        await vi.advanceTimersByTimeAsync(30_000);
        await settle(() => expect(attempts).toBe(2));
        subscription.unsubscribe();
        await waitForRefreshesToSettle(service);
        const readsAfterUnsubscribe = getCheckoutStatus.mock.calls.length;
        // Vitest reports any unhandled rejection as a suite failure.
        await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
        await vi.advanceTimersByTimeAsync(300_000);
        expect(attempts).toBe(2);
        expect(vi.getTimerCount()).toBe(0);
        expect(getCheckoutStatus.mock.calls.length).toBe(readsAfterUnsubscribe);
      } finally {
        subscription.unsubscribe();
        await service.dispose();
      }
    },
  );

  test("metadata recovery reconciles exclusions changed during the outage", async () => {
    let ignoredDirectories = "generated/\n";
    let attempts = 0;
    let workingTreeCallback!: (
      error: Error | null,
      events: Array<{ path: string; type: "delete" }>,
    ) => void;
    const workingTreeSubscription = createAsyncSubscription();
    const subscribe = vi.fn(async (directory: string, callback: typeof workingTreeCallback) => {
      if (directory === join(REPO_CWD, ".git") && ++attempts === 1) {
        return new Promise<ReturnType<typeof createAsyncSubscription>>(() => {});
      }
      if (directory === REPO_CWD) {
        workingTreeCallback = callback;
        return workingTreeSubscription;
      }
      return createAsyncSubscription();
    });
    const runGitCommand = vi.fn(async (args: string[]) => ({
      stdout: args[0] === "rev-parse" ? `${REPO_CWD}\n` : ignoredDirectories,
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    }));
    const getCheckoutStatus = vi.fn(async (cwd: string) => createCheckoutStatus(cwd));
    const service = createService({ subscribe, runGitCommand, getCheckoutStatus });
    const subscription = service.registerWorkspace({ cwd: REPO_CWD }, vi.fn());
    try {
      await settle(() => expect(attempts).toBe(1));
      await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
      await waitForObservationToSettle(service, 1);
      expect(subscribe.mock.calls.find(([directory]) => directory === REPO_CWD)).toBeDefined();
      ignoredDirectories = ""; // info/exclude changed while metadata observation was unavailable.
      await vi.advanceTimersByTimeAsync(30_000);
      await settle(() => expect(attempts).toBe(2));
      await vi.advanceTimersByTimeAsync(1_000);
      await waitForRefreshesToSettle(service);
      const readsAfterRecovery = getCheckoutStatus.mock.calls.length;
      workingTreeCallback(null, [
        { path: join(REPO_CWD, "generated", "output.ts"), type: "delete" },
      ]);
      await vi.advanceTimersByTimeAsync(1_000);
      await waitForRefreshesToSettle(service);
      expect(getCheckoutStatus.mock.calls.length).toBeGreaterThan(readsAfterRecovery);
      expect(workingTreeSubscription.updateIgnore).toHaveBeenCalledWith([join(REPO_CWD, ".git")]);
    } finally {
      subscription.unsubscribe();
      await service.dispose();
    }
  });

  test("sets a bounded polling fallback when recursive observation is unavailable", async () => {
    const subscribe = vi.fn(async () => {
      throw new Error("watcher unavailable");
    });
    const service = createService({ subscribe });
    const subscription = await service.requestWorkingTreeWatch(REPO_CWD, vi.fn());

    expect(vi.getTimerCount()).toBe(2);

    subscription.unsubscribe();
    service.dispose();
  });

  test("non-git directories fall back to watching cwd with polling", async () => {
    const subscribe = vi.fn(async () => createAsyncSubscription());
    const runGitCommand = vi.fn(async () => {
      throw new Error("not a git repository");
    });
    const resolveAbsoluteGitDir = vi.fn(async () => null);
    const service = createService({
      subscribe,
      runGitCommand,
      resolveAbsoluteGitDir,
    });

    const plainCwd = path.join(os.tmpdir(), "plain");
    const subscription = await service.requestWorkingTreeWatch(plainCwd, vi.fn());

    expect(subscription.repoRoot).toBeNull();
    expect(subscribe).toHaveBeenCalledWith(plainCwd, expect.any(Function), {
      ignore: [join(plainCwd, ".git")],
      precision: "exact",
      signal: expect.any(AbortSignal),
    });
    expect(vi.getTimerCount()).toBe(1);

    subscription.unsubscribe();
    service.dispose();
  });

  test("a working tree too large for exact observation is watched for changes instead of polled", async () => {
    const subscribe = vi
      .fn()
      .mockRejectedValueOnce(new FileObservationLimitError(REPO_CWD, 250_000))
      .mockImplementation(async () => createAsyncSubscription());
    const service = createService({ subscribe });

    const subscription = await service.requestWorkingTreeWatch(REPO_CWD, vi.fn());

    expect(subscribe.mock.calls.map((call) => call[2].precision)).toEqual(["exact", "changes"]);
    // A watched tree arms no degraded-poll timer
    expect(vi.getTimerCount()).toBe(0);
    subscription.unsubscribe();
    service.dispose();
  });

  test("a live working tree that outgrows exact observation switches without polling", async () => {
    const exact = createAsyncSubscription();
    const changes = createAsyncSubscription();
    const callbacks: WatchCallback[] = [];
    const subscribe = vi.fn(async (_path: string, callback: WatchCallback) => {
      callbacks.push(callback);
      return callbacks.length === 1 ? exact : changes;
    });
    const logger = createLogger();
    const service = createService({ subscribe, logger });
    const listener = vi.fn();
    const subscription = await service.requestWorkingTreeWatch(REPO_CWD, listener);
    try {
      callbacks[0]?.(new FileObservationLimitError(REPO_CWD, 250_000), []);
      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.objectContaining({ reason: "watcher_error" }),
        "Working tree watcher unavailable; using bounded polling fallback",
      );
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => expect(listener).toHaveBeenCalledTimes(1));
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(subscribe).toHaveBeenLastCalledWith(REPO_CWD, expect.any(Function), {
        ignore: [join(REPO_CWD, ".git")],
        precision: "changes",
        signal: expect.any(AbortSignal),
      });
      expect(exact.unsubscribe).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      callbacks[1]?.(null, [{ path: join(REPO_CWD, "file.ts"), type: "update" }]);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      subscription.unsubscribe();
      await service.dispose();
    }
  });

  test("a dropped burst under changes precision refreshes Git and the ignored directories", async () => {
    let ignoredDirectories = "";
    const changes = createAsyncSubscription();
    let changesCallback!: WatchCallback;
    const subscribe = vi
      .fn()
      .mockRejectedValueOnce(new FileObservationLimitError(REPO_CWD, 250_000))
      .mockImplementation(async (_path: string, callback: WatchCallback) => {
        changesCallback = callback;
        return changes;
      });
    const runGitCommand = vi.fn(async (args: string[]) => ({
      stdout: args[0] === "rev-parse" ? `${REPO_CWD}\n` : ignoredDirectories,
      stderr: "",
      truncated: false,
      exitCode: 0,
      signal: null,
    }));
    const service = createService({ subscribe, runGitCommand });
    const listener = vi.fn();
    const subscription = await service.requestWorkingTreeWatch(REPO_CWD, listener);
    try {
      // The burst created an ignored directory; its paths never arrive, only the root.
      ignoredDirectories = "node_modules/\n";
      changesCallback(null, [{ path: REPO_CWD, type: "update" }]);
      expect(listener).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2_000);
      await settle(() =>
        expect(changes.updateIgnore).toHaveBeenCalledWith([
          join(REPO_CWD, ".git"),
          join(REPO_CWD, "node_modules"),
        ]),
      );
    } finally {
      subscription.unsubscribe();
      await service.dispose();
    }
  });

  test("working tree changes notify watch listeners immediately", async () => {
    const watchCallbacks: Array<
      (error: Error | null, events: Array<{ path: string; type: "update" }>) => void
    > = [];
    const subscribe = vi.fn(async (_path: string, callback: (typeof watchCallbacks)[number]) => {
      watchCallbacks.push(callback);
      return createAsyncSubscription();
    });
    const service = createService({ subscribe });
    const listener = vi.fn();

    const subscription = await service.requestWorkingTreeWatch(REPO_CWD, listener);
    expect(watchCallbacks).toHaveLength(1);

    watchCallbacks[0]?.(null, [{ path: join(REPO_CWD, "file.ts"), type: "update" }]);

    expect(listener).toHaveBeenCalledTimes(1);

    subscription.unsubscribe();
    service.dispose();
  });

  test("working tree changes force a fresh diff stat for workspace subscribers", async () => {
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
    const getCheckoutWorktreeState = vi.fn(async () => ({
      isDirty: true,
      conflictedCount: 1,
      diffStat: { additions: 8, deletions: 3 },
    }));
    const backgroundFetch = createDeferred<void>();
    const service = createService({
      getCheckoutWorktreeState,
      runGitFetch: vi.fn(async () => {
        await backgroundFetch.promise;
        return { changes: [], failures: [] };
      }),
      subscribe,
    });
    const workspaceListener = vi.fn();

    const initialSnapshot = await service.getSnapshot(REPO_CWD, { includeForge: true });
    const workspaceSubscription = service.registerWorkspace({ cwd: REPO_CWD }, workspaceListener);
    const diffSubscription = await service.requestWorkingTreeWatch(REPO_CWD, vi.fn());
    await vi.waitFor(() => {
      expect(service.getMetrics().repositoryWorkspaceLinkCount).toBe(1);
    });

    expect(initialSnapshot.git.diffStat).toEqual({ additions: 1, deletions: 0 });
    const repoRootWatch = watchCallbacks.find((entry) => entry.path === REPO_CWD);
    expect(repoRootWatch).toBeDefined();

    repoRootWatch?.callback(null, [{ path: join(REPO_CWD, "file.ts"), type: "update" }]);
    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();

    expect(getCheckoutWorktreeState).toHaveBeenCalledWith(
      REPO_CWD,
      expect.objectContaining({ paseoHome: "/tmp/paseo-test" }),
    );
    expect(workspaceListener).toHaveBeenCalledWith({
      ...createSnapshot(REPO_CWD, {
        git: { isDirty: true, conflictedCount: 1, diffStat: { additions: 8, deletions: 3 } },
      }),
      fetchState: { status: "fetching", lastFetchedAt: null, lastError: null },
    });

    diffSubscription.unsubscribe();
    workspaceSubscription.unsubscribe();
    service.dispose();
  });

  test("checkoutDiffCache evicts least-recently-used entries past its size cap", async () => {
    vi.useRealTimers();
    const getCheckoutDiff = vi.fn(async (cwd: string) => ({
      diff: `diff for ${cwd}`,
    }));
    const service = createService({
      getCheckoutDiff: getCheckoutDiff as unknown as ReturnType<typeof vi.fn>,
    });

    const CACHE_MAX = 64;
    const OVERFLOW = 5;

    for (let i = 0; i < CACHE_MAX + OVERFLOW; i++) {
      await service.getCheckoutDiff(`/tmp/repo-${i}`, { mode: "uncommitted" });
    }
    expect(getCheckoutDiff).toHaveBeenCalledTimes(CACHE_MAX + OVERFLOW);

    await service.getCheckoutDiff(`/tmp/repo-${CACHE_MAX - 1}`, { mode: "uncommitted" });
    expect(getCheckoutDiff).toHaveBeenCalledTimes(CACHE_MAX + OVERFLOW);

    await service.getCheckoutDiff("/tmp/repo-0", { mode: "uncommitted" });
    expect(getCheckoutDiff).toHaveBeenCalledTimes(CACHE_MAX + OVERFLOW + 1);

    service.dispose();
  });
});

describe("WorkspaceGitServiceImpl with workspace folders that no longer exist", () => {
  function createTemporaryFolder(): Promise<string> {
    return createTempDir("paseo-workspace-git-");
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("polling stops for a workspace whose folder no longer exists", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);

    removeTempDirSync(workspace);
    const gitCommandsAtDeletion = git.gitCommandsIn(workspace);
    await advanceThroughDegradedPolls(service);

    expect(git.gitCommandsIn(workspace)).toBe(gitCommandsAtDeletion);
    expect(service.getMetrics()).toMatchObject({
      repositoryTargetCount: 0,
      workingTreeWatchTargetCount: 0,
    });
    expect(vi.getTimerCount()).toBe(1);

    subscription.unsubscribe();
    await service.dispose();
  });

  test.each([0, 250])(
    "a deleted worktree leaves its shared repository polling and fetch to the surviving worktree (watch delay: %ims)",
    async (watchDelayMs) => {
      const gitCommonDir = join(await createTemporaryFolder(), ".git");
      const deletedWorktree = await createTemporaryFolder();
      const survivingWorktree = await createTemporaryFolder();
      const watchReady = createDeferred<void>();
      const git = createFolderBackedGit({
        facts: linkedWorktreeFacts(gitCommonDir),
        heldWatch: { directory: survivingWorktree, release: watchReady.promise },
      });
      let survivingWorktreeEdits = 0;
      git.deps.getCheckoutShortstat.mockImplementation(async (cwd: string) => ({
        additions: cwd === survivingWorktree ? ++survivingWorktreeEdits : 1,
        deletions: 0,
      }));
      const service = createService(git.deps);
      try {
        const deletedSubscription = service.registerWorkspace({ cwd: deletedWorktree }, vi.fn());
        await waitForObservationToSettle(service, 1);
        const survivingSubscription = service.registerWorkspace(
          { cwd: survivingWorktree },
          vi.fn(),
        );
        const pollingTime = Date.now();
        void delay(watchDelayMs).then(() => watchReady.resolve());
        await waitForObservationToSettle(service, 2);
        expect(Date.now()).toBe(pollingTime);

        removeTempDirSync(deletedWorktree);
        await vi.advanceTimersByTimeAsync(60_000);
        await waitForRefreshesToSettle(service);
        const deletedWorktreeCommands = git.gitCommandsIn(deletedWorktree);

        for (let tick = 0; tick < 3; tick += 1) {
          const survivingWorktreePolls = git.pollsOf(survivingWorktree);
          await vi.advanceTimersByTimeAsync(5_000);
          await settle(() => {
            expect(git.pollsOf(survivingWorktree)).toBe(survivingWorktreePolls + 1);
          });
        }
        expect(git.gitCommandsIn(deletedWorktree)).toBe(deletedWorktreeCommands);

        const fetchesBefore = git.deps.runGitFetch.mock.calls.length;
        await vi.advanceTimersByTimeAsync(2 * BACKGROUND_GIT_FETCH_INTERVAL_MS);
        expect(git.deps.runGitFetch.mock.calls.slice(fetchesBefore).map(([cwd]) => cwd)).toEqual([
          survivingWorktree,
          survivingWorktree,
        ]);
        expect(git.gitCommandsIn(deletedWorktree)).toBe(deletedWorktreeCommands);

        deletedSubscription.unsubscribe();
        survivingSubscription.unsubscribe();
      } finally {
        watchReady.resolve();
        await service.dispose();
      }
    },
  );

  test("deleting every worktree of a repository stops its polling and background fetch", async () => {
    const gitCommonDir = join(await createTemporaryFolder(), ".git");
    const firstWorktree = await createTemporaryFolder();
    const secondWorktree = await createTemporaryFolder();
    const git = createFolderBackedGit({ facts: linkedWorktreeFacts(gitCommonDir) });
    const service = createService(git.deps);
    const firstSubscription = service.registerWorkspace({ cwd: firstWorktree }, vi.fn());
    await waitForObservationToSettle(service, 1);
    const secondSubscription = service.registerWorkspace({ cwd: secondWorktree }, vi.fn());
    await waitForObservationToSettle(service, 2);

    removeTempDirSync(firstWorktree);
    removeTempDirSync(secondWorktree);
    const commandsAtDeletion = [
      git.gitCommandsIn(firstWorktree),
      git.gitCommandsIn(secondWorktree),
    ];
    await advanceThroughDegradedPolls(service);

    expect([git.gitCommandsIn(firstWorktree), git.gitCommandsIn(secondWorktree)]).toEqual(
      commandsAtDeletion,
    );
    expect(service.getMetrics()).toMatchObject({
      repositoryTargetCount: 0,
      workingTreeWatchTargetCount: 0,
    });
    expect(vi.getTimerCount()).toBe(2);

    firstSubscription.unsubscribe();
    secondSubscription.unsubscribe();
    await service.dispose();
  });

  test("working tree fallback polling and watcher recovery stop for a workspace whose folder no longer exists", async () => {
    const workspace = await createTemporaryFolder();
    await mkdir(join(workspace, ".git"));
    const git = createFolderBackedGit();
    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);

    removeTempDirSync(workspace);
    git.watchCallbackFor(workspace)(new Error("watched directory was deleted"), []);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForRefreshesToSettle(service);
    const commandsAfterWatcherError = git.gitCommandsIn(workspace);
    const watchAttemptsAfterWatcherError = git.watchAttemptsFor(workspace);
    await advanceThroughDegradedPolls(service);

    expect(git.gitCommandsIn(workspace)).toBe(commandsAfterWatcherError);
    expect(git.watchAttemptsFor(workspace)).toBe(watchAttemptsAfterWatcherError);
    expect(vi.getTimerCount()).toBe(1);

    subscription.unsubscribe();
    await service.dispose();
  });

  test("a workspace whose folder comes back resumes polling on its next subscription", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const service = createService(git.deps);
    const firstSubscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    removeTempDirSync(workspace);
    const commandsWhileMissing = git.gitCommandsIn(workspace);
    await advanceThroughDegradedPolls(service);
    expect(git.gitCommandsIn(workspace)).toBe(commandsWhileMissing);

    await mkdir(workspace);
    const secondSubscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    const pollsAfterResume = git.pollsOf(workspace);
    await vi.advanceTimersByTimeAsync(5_000);
    await waitForRefreshesToSettle(service);

    expect(git.pollsOf(workspace)).toBe(pollsAfterResume + 1);

    firstSubscription.unsubscribe();
    secondSubscription.unsubscribe();
    await service.dispose();
  });

  test("a suspended workspace costs no git while its folder is missing, even when a refresh is requested", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    removeTempDirSync(workspace);
    await advanceThroughDegradedPolls(service);
    const commandsWhileMissing = git.gitCommandsIn(workspace);

    for (let probe = 0; probe < 10; probe += 1) {
      await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_OBSERVATION_REENSURE_INTERVAL_MS);
      await waitForRefreshesToSettle(service);
    }
    service.scheduleRefreshForCwd(workspace);
    service.onWorkspaceStateMayHaveChanged(workspace);
    await vi.advanceTimersByTimeAsync(5_000);
    await waitForRefreshesToSettle(service);

    expect(git.gitCommandsIn(workspace)).toBe(commandsWhileMissing);
    expect(vi.getTimerCount()).toBe(1);

    subscription.unsubscribe();
    await service.dispose();
  });

  test("a suspended worktree resumes polling and its repository fetch once its folder is back, without a new subscription", async () => {
    const gitCommonDir = join(await createTemporaryFolder(), ".git");
    const worktree = await createTemporaryFolder();
    const git = createFolderBackedGit({ facts: linkedWorktreeFacts(gitCommonDir) });
    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: worktree }, vi.fn());
    await waitForObservationToSettle(service, 1);
    removeTempDirSync(worktree);
    await advanceThroughDegradedPolls(service);
    await waitForObservationToSettle(service, 0);

    await mkdir(worktree);
    const fetchesBeforeRestore = git.fetchesIn(worktree);
    await vi.advanceTimersByTimeAsync(WORKSPACE_GIT_OBSERVATION_REENSURE_INTERVAL_MS);
    await waitForObservationToSettle(service, 1);
    expect(git.fetchesIn(worktree)).toBe(fetchesBeforeRestore + 1);

    const pollsAfterRestore = git.pollsOf(worktree);
    await vi.advanceTimersByTimeAsync(5_000);
    await waitForRefreshesToSettle(service);
    expect(git.pollsOf(worktree)).toBe(pollsAfterRestore + 1);

    subscription.unsubscribe();
    await service.dispose();
  });

  test("a forced snapshot resumes a suspended workspace whose folder is back", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    removeTempDirSync(workspace);
    await advanceThroughDegradedPolls(service);
    await waitForObservationToSettle(service, 0);

    await mkdir(workspace);
    const snapshot = await service.getSnapshot(workspace, {
      includeForge: true,
      force: true,
      reason: "refresh-button",
    });
    await waitForObservationToSettle(service, 1);

    expect(snapshot.git.isGit).toBe(true);

    subscription.unsubscribe();
    await service.dispose();
  });

  test("a plain snapshot read resumes a suspended workspace whose folder is back, instead of returning the non-git snapshot cached while it was gone", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    removeTempDirSync(workspace);
    service.onWorkspaceStateMayHaveChanged(workspace);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForRefreshesToSettle(service);
    expect((await service.getSnapshot(workspace, { includeForge: true })).git.isGit).toBe(false);
    await advanceThroughDegradedPolls(service);
    await waitForObservationToSettle(service, 0);

    await mkdir(workspace);
    const snapshot = await service.getSnapshot(workspace, { includeForge: true });

    expect(snapshot.git.isGit).toBe(true);

    subscription.unsubscribe();
    await service.dispose();
  });

  test("a snapshot read during restoration waits for fresh checkout facts", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    let holdRestoredRead = false;
    const service = createService({
      ...git.deps,
      getCheckoutSnapshotFacts: async (cwd: string) => {
        if (holdRestoredRead) {
          started.resolve();
          await release.promise;
        }
        return git.deps.getCheckoutSnapshotFacts(cwd);
      },
    });
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    removeTempDirSync(workspace);
    service.onWorkspaceStateMayHaveChanged(workspace);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForRefreshesToSettle(service);
    expect((await service.getSnapshot(workspace, { includeForge: true })).git.isGit).toBe(false);
    await advanceThroughDegradedPolls(service);
    await waitForObservationToSettle(service, 0);

    await mkdir(workspace);
    holdRestoredRead = true;
    const restoringRead = service.getSnapshot(workspace, { includeForge: true });
    await started.promise;
    const concurrentRead = service.getSnapshot(workspace, { includeForge: true });
    release.resolve();

    expect((await restoringRead).git.isGit).toBe(true);
    expect((await concurrentRead).git.isGit).toBe(true);

    subscription.unsubscribe();
    await service.dispose();
  });

  test("a resumed workspace rebuilds observation from fresh facts, not the non-git facts cached while its folder was gone", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const service = createService(git.deps);
    const firstSubscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    removeTempDirSync(workspace);
    service.onWorkspaceStateMayHaveChanged(workspace);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForRefreshesToSettle(service);
    expect((await service.getSnapshot(workspace, { includeForge: true })).git.isGit).toBe(false);
    await advanceThroughDegradedPolls(service);
    await waitForObservationToSettle(service, 0);

    await mkdir(workspace);
    const secondSubscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);

    expect((await service.getSnapshot(workspace, { includeForge: true })).git.isGit).toBe(true);

    firstSubscription.unsubscribe();
    secondSubscription.unsubscribe();
    await service.dispose();
  });

  test("resuming waits for an observation setup that was still running when the folder vanished", async () => {
    const workspace = await createTemporaryFolder();
    const gitDir = join(workspace, ".git");
    await mkdir(gitDir);
    const metadataWatchRelease = createDeferred<void>();
    const git = createFolderBackedGit({
      unwatchableDirectories: [workspace],
      heldWatch: { directory: gitDir, release: metadataWatchRelease.promise },
    });
    const service = createService(git.deps);
    const firstSubscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await settle(() => {
      expect(git.watchAttemptsFor(gitDir)).toBe(1);
    });

    removeTempDirSync(workspace);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle(() => {
      expect(service.getMetrics()).toMatchObject({
        repositoryTargetCount: 0,
        workingTreeWatchTargetCount: 0,
      });
    });
    await mkdir(workspace);
    const secondSubscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    metadataWatchRelease.resolve();
    await waitForObservationToSettle(service, 1);

    expect(service.getMetrics().workingTreeWatchTargetCount).toBe(1);

    firstSubscription.unsubscribe();
    secondSubscription.unsubscribe();
    await service.dispose();
  });

  test("an open working tree watch neither notifies nor recovers while its folder is missing, and picks up once it is back", async () => {
    const workspace = await createTemporaryFolder();
    await mkdir(join(workspace, ".git"));
    const git = createFolderBackedGit();
    const service = createService(git.deps);
    const workspaceSubscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    const diffListener = vi.fn();
    const diffWatch = await service.requestWorkingTreeWatch(workspace, diffListener);

    removeTempDirSync(workspace);
    git.watchCallbackFor(workspace)(new Error("watched directory was deleted"), []);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForRefreshesToSettle(service);
    const commandsAfterWatcherError = git.gitCommandsIn(workspace);
    const notificationsAfterWatcherError = diffListener.mock.calls.length;
    const watchAttemptsAfterWatcherError = git.watchAttemptsFor(workspace);
    await advanceThroughWorkingTreeRecoveryAttempts(service);

    expect(git.gitCommandsIn(workspace)).toBe(commandsAfterWatcherError);
    expect(diffListener.mock.calls.length).toBe(notificationsAfterWatcherError);
    expect(git.watchAttemptsFor(workspace)).toBe(watchAttemptsAfterWatcherError);
    expect(service.getMetrics().workingTreeWatchTargetCount).toBe(1);

    await mkdir(join(workspace, ".git"), { recursive: true });
    await vi.advanceTimersByTimeAsync(60_000);
    await waitForRefreshesToSettle(service);
    expect(diffListener.mock.calls.length).toBe(notificationsAfterWatcherError + 1);

    await vi.advanceTimersByTimeAsync(240_000);
    await waitForRefreshesToSettle(service);
    expect(git.watchAttemptsFor(workspace)).toBe(watchAttemptsAfterWatcherError + 1);
    const notificationsAfterResubscribe = diffListener.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    await waitForRefreshesToSettle(service);
    expect(diffListener.mock.calls.length).toBe(notificationsAfterResubscribe);

    diffWatch.unsubscribe();
    workspaceSubscription.unsubscribe();
    await service.dispose();
  });

  test("a refresh crossing suspension preserves the cached snapshot and drops queued work", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    let holdNextRead = false;
    let factsReads = 0;
    const service = createService({
      ...git.deps,
      getCheckoutSnapshotFacts: async (cwd: string) => {
        factsReads++;
        if (holdNextRead) {
          holdNextRead = false;
          started.resolve();
          await release.promise;
        }
        return git.deps.getCheckoutSnapshotFacts(cwd);
      },
    });
    const updates: WorkspaceGitRuntimeSnapshot[] = [];
    const subscription = service.registerWorkspace({ cwd: workspace }, (snapshot) =>
      updates.push(snapshot),
    );
    await waitForObservationToSettle(service, 1);
    const cached = await service.getSnapshot(workspace, { includeForge: true });
    holdNextRead = true;
    const active = service.getSnapshot(workspace, {
      force: true,
      includeForge: false,
      reason: "overlapping-refresh",
    });
    await started.promise;
    const queued = service.getSnapshot(workspace, {
      force: true,
      includeForge: true,
      reason: "queued-refresh",
    });
    removeTempDirSync(workspace);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle(() => expect(service.getMetrics().repositoryWorkspaceLinkCount).toBe(0));
    const readsAtSuspension = factsReads;
    const updatesAtSuspension = updates.length;
    release.resolve();
    expect(await active).toEqual(cached);
    expect(await queued).toEqual(cached);
    expect(await service.getSnapshot(workspace, { includeForge: true })).toEqual(cached);
    expect(updates).toHaveLength(updatesAtSuspension);
    expect(factsReads).toBe(readsAtSuspension);
    subscription.unsubscribe();
    await service.dispose();
  });

  test("restoration settles a suspended refresh before reloading facts", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const staleFacts = createDeferred<CheckoutSnapshotFacts>();
    const started = createDeferred<void>();
    let holdNextRead = false;
    const service = createService({
      ...git.deps,
      getCheckoutSnapshotFacts: async (cwd: string) => {
        if (holdNextRead) {
          holdNextRead = false;
          started.resolve();
          return staleFacts.promise;
        }
        return git.deps.getCheckoutSnapshotFacts(cwd);
      },
    });
    const updates: WorkspaceGitRuntimeSnapshot[] = [];
    const subscription = service.registerWorkspace({ cwd: workspace }, (snapshot) =>
      updates.push(snapshot),
    );
    await waitForObservationToSettle(service, 1);
    const cached = await service.getSnapshot(workspace, { includeForge: true });
    holdNextRead = true;
    const active = service.getSnapshot(workspace, {
      force: true,
      includeForge: false,
      reason: "overlapping-refresh",
    });
    await started.promise;
    removeTempDirSync(workspace);
    await vi.advanceTimersByTimeAsync(5_000);
    await settle(() => expect(service.getMetrics().repositoryWorkspaceLinkCount).toBe(0));
    const updatesAtSuspension = updates.length;
    await mkdir(workspace);
    const restored = service.getSnapshot(workspace, {
      force: true,
      includeForge: false,
      reason: "folder-returned",
    });
    await vi.advanceTimersByTimeAsync(0);
    staleFacts.resolve({ isGit: false });
    expect(await active).toEqual(cached);
    expect((await restored).git.isGit).toBe(true);
    expect(updates.slice(updatesAtSuspension).every((snapshot) => snapshot.git.isGit)).toBe(true);
    await waitForObservationToSettle(service, 1);
    subscription.unsubscribe();
    await service.dispose();
  });

  test("workspaceFolderExists reports a missing folder and a path under a file as missing", async () => {
    const folder = await createTemporaryFolder();
    const file = join(folder, "file.txt");
    await writeFile(file, "");

    expect(await workspaceFolderExists(folder)).toBe(true);
    expect(await workspaceFolderExists(join(folder, "missing"))).toBe(false);
    expect(await workspaceFolderExists(join(file, "nested"))).toBe(false);
  });
});

describe("WorkspaceGitServiceImpl background fetch backoff", () => {
  function createTemporaryFolder(): Promise<string> {
    return createTempDir("paseo-git-fetch-backoff-");
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function recordFetchedRemotes(
    git: ReturnType<typeof createFolderBackedGit>,
    failing: Record<string, string> = {},
  ): string[][] {
    const fetched: string[][] = [];
    git.deps.runGitFetch.mockImplementation(async (_cwd, _observer, _run, { remotes }) => {
      fetched.push([...remotes]);
      const failures = remotes
        .filter((remote) => failing[remote])
        .map((remote) => ({ remote, error: new Error(failing[remote]) }));
      return { changes: [], failures };
    });
    return fetched;
  }

  test("fetches the remotes of every observed checkout of a repository", async () => {
    const root = await createTemporaryFolder();
    const gitCommonDir = join(root, "repo.git");
    const first = join(root, "first");
    const second = join(root, "second");
    for (const directory of [gitCommonDir, first, second]) {
      await mkdir(directory);
    }
    const git = createFolderBackedGit();
    git.deps.getCheckoutSnapshotFacts.mockImplementation(async (cwd: string) => ({
      ...linkedWorktreeFacts(gitCommonDir)(cwd),
      fetchRemotes: cwd === first ? ["origin"] : ["upstream"],
    }));
    const fetched = recordFetchedRemotes(git);
    const service = createService(git.deps);

    const firstSubscription = service.registerWorkspace({ cwd: first }, vi.fn());
    await settle(() => {
      expect(fetched).toEqual([["origin"]]);
    });
    const secondSubscription = service.registerWorkspace({ cwd: second }, vi.fn());

    await settle(() => {
      expect(fetched.at(-1)).toEqual(["origin", "upstream"]);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });

    firstSubscription.unsubscribe();
    secondSubscription.unsubscribe();
    await service.dispose();
  });

  test("retries a paused remote once its configuration is edited", async () => {
    const workspace = await createTemporaryFolder();
    const gitDir = join(workspace, ".git");
    await mkdir(gitDir);
    let upstreamUrl = "https://example.invalid/old.git";
    const git = createFolderBackedGit();
    git.deps.getCheckoutSnapshotFacts.mockImplementation(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      fetchRemotes: ["origin", "upstream"],
    }));
    const fetched = recordFetchedRemotes(git, { upstream: "fatal: Authentication failed" });
    const service = createService({
      ...git.deps,
      readSharedGitConfig: async () =>
        parseGitConfigSections(`[remote "upstream"]\n\turl = ${upstreamUrl}\n`),
    });
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await settle(() => {
      expect(fetched).toHaveLength(1);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });

    upstreamUrl = "https://example.invalid/new.git";
    git.watchCallbackFor(gitDir)(null, [{ path: join(gitDir, "config"), type: "update" }]);
    await vi.advanceTimersByTimeAsync(1_000);

    await settle(() => {
      expect(fetched.at(-1)).toEqual(["origin", "upstream"]);
      expect(fetched).toHaveLength(2);
    });

    subscription.unsubscribe();
    await service.dispose();
  });

  test("a remote that needs credentials or is unreachable does not hold back the others", async () => {
    const workspace = await createTemporaryFolder();
    const logger = createLogger();
    const git = createFolderBackedGit();
    git.deps.getCheckoutSnapshotFacts.mockImplementation(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      fetchRemotes: ["fork", "origin", "upstream"],
    }));
    const fetched = recordFetchedRemotes(git, {
      fork: "fatal: Authentication failed for 'https://github.com/acme/fork.git/'",
      upstream: "fatal: unable to access upstream: Could not resolve host",
    });
    const service = createService({ ...git.deps, logger: logger as never });
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());

    const fetchCompleted = (count: number) =>
      settle(() => {
        expect(fetched).toHaveLength(count);
        expect(service.getMetrics().fetchInFlightCount).toBe(0);
      });
    await fetchCompleted(1);
    await vi.advanceTimersByTimeAsync(BACKGROUND_GIT_FETCH_INTERVAL_MS);
    await fetchCompleted(2);
    await vi.advanceTimersByTimeAsync(BACKGROUND_GIT_FETCH_INTERVAL_MS);
    await fetchCompleted(3);

    expect(fetched).toEqual([["fork", "origin", "upstream"], ["origin"], ["origin", "upstream"]]);
    expect(
      logger.warn.mock.calls.map(([context, message]) => [
        (context as { remote?: string }).remote,
        message,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["fork", "Background git fetch paused due to authentication failure"],
        ["upstream", "Background git fetch failed; retrying with backoff"],
      ]),
    );

    subscription.unsubscribe();
    await service.dispose();
  });

  test("publishes a failing fetch until it recovers, to every checkout of the repository", async () => {
    const root = await createTemporaryFolder();
    const gitCommonDir = join(root, "repo.git");
    const checkouts = [join(root, "first"), join(root, "second")];
    for (const directory of [gitCommonDir, ...checkouts]) {
      await mkdir(directory);
    }
    const git = createFolderBackedGit({ facts: linkedWorktreeFacts(gitCommonDir) });
    const failing: Record<string, string> = { origin: "fatal: Could not resolve host" };
    recordFetchedRemotes(git, failing);
    const service = createService(git.deps);
    const latest = new Map<string, WorkspaceGitRuntimeSnapshot>();
    const remember = (snapshot: WorkspaceGitRuntimeSnapshot) => {
      latest.set(snapshot.cwd, snapshot);
    };
    const subscriptions = checkouts.map((cwd) => service.registerWorkspace({ cwd }, remember));
    const fetchStates = () => checkouts.map((cwd) => latest.get(cwd)?.fetchState);

    const failed = {
      status: "error",
      lastFetchedAt: null,
      lastError: "fatal: Could not resolve host",
    };
    await settle(() => {
      expect(fetchStates()).toEqual([failed, failed]);
    });

    delete failing.origin;
    await vi.advanceTimersByTimeAsync(2 * BACKGROUND_GIT_FETCH_INTERVAL_MS);
    const recovered = { status: "idle", lastFetchedAt: expect.any(String), lastError: null };
    await settle(() => {
      expect(fetchStates()).toEqual([recovered, recovered]);
    });

    for (const subscription of subscriptions) subscription.unsubscribe();
    await service.dispose();
  });

  test("a manual fetch restarts the paused schedule, and a remote no checkout uses does not count", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const failing: Record<string, string> = { origin: "fatal: Authentication failed" };
    const fetched = recordFetchedRemotes(git, failing);
    const userFetch = createDeferred<RemoteFetchOutcome>();
    const service = createService({
      ...git.deps,
      fetchCheckoutRemotes: async (_cwd, { onFetched } = {}) => {
        onFetched?.(await userFetch.promise);
        return { summary: "Fetched new changes." };
      },
    });
    let latest: WorkspaceGitRuntimeSnapshot | null = null;
    const subscription = service.registerWorkspace({ cwd: workspace }, (snapshot) => {
      latest = snapshot;
    });
    await settle(() => {
      expect(latest?.fetchState?.status).toBe("paused-auth");
    });

    const fetching = service.fetchRemotes(workspace);
    expect(latest?.fetchState?.status).toBe("fetching");
    delete failing.origin;
    userFetch.resolve({
      attempted: ["deleted-fork", "origin"],
      failures: [{ remote: "deleted-fork", error: new Error("fatal: repository not found") }],
    });
    await fetching;

    expect(latest?.fetchState).toEqual({
      status: "idle",
      lastFetchedAt: expect.any(String),
      lastError: null,
    });
    expect(fetched).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(BACKGROUND_GIT_FETCH_INTERVAL_MS);
    await settle(() => {
      expect(fetched).toEqual([["origin"], ["origin"]]);
    });

    subscription.unsubscribe();
    await service.dispose();
  });

  test.each([
    { answered: true, failed: ["fork"], refreshes: true },
    { answered: false, failed: ["origin", "fork"], refreshes: false },
  ])(
    "a user operation that stops partway refreshes every checkout only if a remote answered ($answered)",
    async ({ failed, refreshes }) => {
      const root = await createTemporaryFolder();
      const gitCommonDir = join(root, "repo.git");
      const checkouts = [join(root, "first"), join(root, "second")];
      for (const directory of [gitCommonDir, ...checkouts]) {
        await mkdir(directory);
      }
      const git = createFolderBackedGit({ facts: linkedWorktreeFacts(gitCommonDir) });
      const service = createService({
        ...git.deps,
        fetchCheckoutRemotes: async (_cwd, { onFetched } = {}) => {
          const failures = failed.map((remote) => ({ remote, error: new Error("unreachable") }));
          onFetched?.({ attempted: ["origin", "fork"], failures });
          throw new Error("Could not fetch 'fork'.");
        },
      });
      const latest = new Map<string, WorkspaceGitRuntimeSnapshot>();
      const remember = (snapshot: WorkspaceGitRuntimeSnapshot) => {
        latest.set(snapshot.cwd, snapshot);
      };
      const subscriptions = checkouts.map((cwd) => service.registerWorkspace({ cwd }, remember));
      const fetchStatuses = () => checkouts.map((cwd) => latest.get(cwd)?.fetchState?.status);
      await settle(() => {
        expect(fetchStatuses()).toEqual(["idle", "idle"]);
      });
      await waitForRefreshesToSettle(service);
      const readsBefore = checkouts.map((cwd) => git.gitCommandsIn(cwd));

      await expect(service.fetchRemotes(checkouts[0])).rejects.toThrow("Could not fetch 'fork'.");
      await vi.advanceTimersByTimeAsync(5_000);
      await waitForRefreshesToSettle(service);

      const wasRead = checkouts.map((cwd, index) => git.gitCommandsIn(cwd) > readsBefore[index]);
      expect(wasRead).toEqual([refreshes, refreshes]);
      for (const subscription of subscriptions) subscription.unsubscribe();
      await service.dispose();
    },
  );

  test("a sync that fails before it fetches stops showing a fetch", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const service = createService({
      ...git.deps,
      syncCurrentBranch: async () => {
        throw new Error("The repository is busy.");
      },
    });
    let latest: WorkspaceGitRuntimeSnapshot | null = null;
    const subscription = service.registerWorkspace({ cwd: workspace }, (snapshot) => {
      latest = snapshot;
    });
    await settle(() => {
      expect(latest?.fetchState?.status).toBe("idle");
    });
    const before = latest;

    await expect(service.syncCurrentBranch(workspace)).rejects.toThrow("The repository is busy.");

    expect(latest).toEqual(before);
    subscription.unsubscribe();
    await service.dispose();
  });

  test("pauses periodic background fetches on auth failure and resumes on forced refresh, state change, or remoteUrl change", async () => {
    const workspace = await createTemporaryFolder();
    const logger = createLogger();
    const git = createFolderBackedGit();
    let currentRemoteUrl = "https://github.com/acme/repo.git";
    git.deps.getCheckoutSnapshotFacts.mockImplementation(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      remoteUrl: currentRemoteUrl,
    }));
    git.deps.getCheckoutStatus.mockImplementation(async (cwd: string) =>
      createCheckoutStatus(cwd, { remoteUrl: currentRemoteUrl }),
    );
    git.deps.runGitFetch.mockResolvedValue({
      changes: [],
      failures: [
        {
          remote: "origin",
          error: new Error(
            "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
          ),
        },
      ],
    });

    const service = createService({ ...git.deps, logger });
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(1);
    });

    // Advancing through many intervals must not repeat failing auth fetches.
    await vi.advanceTimersByTimeAsync(10 * BACKGROUND_GIT_FETCH_INTERVAL_MS);
    await settle(() => {
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });
    expect(git.fetchesIn(workspace)).toBe(1);
    expect(
      logger.warn.mock.calls.filter(([, message]) =>
        String(message).includes("paused due to authentication failure"),
      ),
    ).toHaveLength(1);

    // 1. Forced getSnapshot resumes fetching.
    await service.getSnapshot(workspace, {
      includeForge: true,
      force: true,
      reason: "user-refresh",
    });
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(2);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });
    await vi.advanceTimersByTimeAsync(5 * BACKGROUND_GIT_FETCH_INTERVAL_MS);
    expect(git.fetchesIn(workspace)).toBe(2);

    // 2. onWorkspaceStateMayHaveChanged resumes fetching.
    service.onWorkspaceStateMayHaveChanged(workspace);
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(3);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });
    await vi.advanceTimersByTimeAsync(5 * BACKGROUND_GIT_FETCH_INTERVAL_MS);
    expect(git.fetchesIn(workspace)).toBe(3);

    // 3. Changing remoteUrl and refreshing resumes fetching and restores periodic cadence on success.
    git.deps.runGitFetch.mockResolvedValue({ changes: [], failures: [] });
    currentRemoteUrl = "git@github.com:acme/repo.git";
    await service.refresh(workspace);
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(4);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });

    await vi.advanceTimersByTimeAsync(BACKGROUND_GIT_FETCH_INTERVAL_MS);
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(5);
    });

    subscription.unsubscribe();
    await service.dispose();
  });

  test("pauses when runGitFetch rejects with an auth error and honors resume signals received in flight", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const firstFetchStarted = createDeferred<void>();
    const releaseFirstFetch = createDeferred<void>();
    let attempt = 0;
    git.deps.runGitFetch.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        firstFetchStarted.resolve();
        await releaseFirstFetch.promise;
        throw new Error("git@github.com: Permission denied (publickey).");
      }
      return { changes: [], failures: [] };
    });

    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await firstFetchStarted.promise;

    // A resume signal during the in-flight failing attempt must schedule a follow-up fetch
    // rather than letting the stale error leave background fetch paused.
    service.onWorkspaceStateMayHaveChanged(workspace);
    releaseFirstFetch.resolve();
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(2);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });

    // After the retry succeeds, normal periodic cadence is active.
    await vi.advanceTimersByTimeAsync(BACKGROUND_GIT_FETCH_INTERVAL_MS);
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(3);
    });

    subscription.unsubscribe();
    await service.dispose();
  });

  test("backs off transient background fetch failures exponentially and resets on success", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    git.deps.runGitFetch.mockResolvedValue({
      changes: [],
      failures: [
        {
          remote: "origin",
          error: new Error(
            "fatal: unable to access 'https://github.com/acme/repo.git/': The requested URL returned error: 503",
          ),
        },
      ],
    });

    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await waitForObservationToSettle(service, 1);
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(1);
    });

    const expectedDelays = [
      computeBackgroundGitFetchDelayMs(1),
      computeBackgroundGitFetchDelayMs(2),
      computeBackgroundGitFetchDelayMs(3),
      computeBackgroundGitFetchDelayMs(4),
      computeBackgroundGitFetchDelayMs(5),
      computeBackgroundGitFetchDelayMs(6),
    ];
    expect(expectedDelays).toEqual([
      360_000,
      720_000,
      1_440_000,
      2_880_000,
      BACKGROUND_GIT_FETCH_MAX_BACKOFF_MS,
      BACKGROUND_GIT_FETCH_MAX_BACKOFF_MS,
    ]);

    for (let index = 0; index < expectedDelays.length; index += 1) {
      const delayMs = expectedDelays[index]!;
      const countBefore = git.fetchesIn(workspace);
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(git.fetchesIn(workspace)).toBe(countBefore);

      if (index === expectedDelays.length - 1) {
        git.deps.runGitFetch.mockResolvedValue({ changes: [], failures: [] });
      }
      await vi.advanceTimersByTimeAsync(1);
      await settle(() => {
        expect(git.fetchesIn(workspace)).toBe(countBefore + 1);
        expect(service.getMetrics().fetchInFlightCount).toBe(0);
      });
    }

    // Success resets the next fetch delay back to BACKGROUND_GIT_FETCH_INTERVAL_MS.
    const countAfterSuccess = git.fetchesIn(workspace);
    await vi.advanceTimersByTimeAsync(BACKGROUND_GIT_FETCH_INTERVAL_MS - 1);
    expect(git.fetchesIn(workspace)).toBe(countAfterSuccess);
    await vi.advanceTimersByTimeAsync(1);
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(countAfterSuccess + 1);
    });

    subscription.unsubscribe();
    await service.dispose();
  });

  test("does not trigger a redundant follow-up fetch when force refresh or state change overlaps a healthy in-flight fetch", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    const firstFetchStarted = createDeferred<void>();
    const releaseFirstFetch = createDeferred<void>();
    let attempt = 0;
    git.deps.runGitFetch.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        firstFetchStarted.resolve();
        await releaseFirstFetch.promise;
      }
      return { changes: [], failures: [] };
    });

    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await firstFetchStarted.promise;

    await service.getSnapshot(workspace, {
      includeForge: true,
      force: true,
      reason: "open-project",
    });
    service.onWorkspaceStateMayHaveChanged(workspace);
    releaseFirstFetch.resolve();

    await settle(() => {
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });
    await vi.advanceTimersByTimeAsync(1_000);
    await waitForRefreshesToSettle(service);
    expect(git.fetchesIn(workspace)).toBe(1);

    // Normal 3-minute schedule remains active.
    await vi.advanceTimersByTimeAsync(BACKGROUND_GIT_FETCH_INTERVAL_MS);
    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(2);
    });

    subscription.unsubscribe();
    await service.dispose();
  });

  test("triggers a follow-up fetch when remoteUrl changes during a healthy in-flight fetch", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    let currentRemoteUrl = "https://github.com/acme/repo.git";
    git.deps.getCheckoutSnapshotFacts.mockImplementation(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      remoteUrl: currentRemoteUrl,
    }));
    git.deps.getCheckoutStatus.mockImplementation(async (cwd: string) =>
      createCheckoutStatus(cwd, { remoteUrl: currentRemoteUrl }),
    );
    const firstFetchStarted = createDeferred<void>();
    const releaseFirstFetch = createDeferred<void>();
    let attempt = 0;
    git.deps.runGitFetch.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        firstFetchStarted.resolve();
        await releaseFirstFetch.promise;
      }
      return { changes: [], failures: [] };
    });

    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await firstFetchStarted.promise;

    currentRemoteUrl = "git@github.com:acme/repo.git";
    await service.getSnapshot(workspace, {
      includeForge: true,
      force: true,
      reason: "remote-changed",
    });
    releaseFirstFetch.resolve();

    await settle(() => {
      expect(git.fetchesIn(workspace)).toBe(2);
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });

    subscription.unsubscribe();
    await service.dispose();
  });

  test("preserves in-flight state when origin is removed mid-fetch and avoids concurrent fetch if re-added", async () => {
    const workspace = await createTemporaryFolder();
    const git = createFolderBackedGit();
    let currentRemoteUrl: string | null = "https://github.com/acme/repo.git";
    git.deps.getCheckoutSnapshotFacts.mockImplementation(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      remoteUrl: currentRemoteUrl,
      fetchRemotes: currentRemoteUrl ? ["origin"] : [],
    }));
    git.deps.getCheckoutStatus.mockImplementation(async (cwd: string) =>
      createCheckoutStatus(cwd, { remoteUrl: currentRemoteUrl }),
    );
    const firstFetchStarted = createDeferred<void>();
    const releaseFirstFetch = createDeferred<void>();
    const secondFetchStarted = createDeferred<void>();
    const releaseSecondFetch = createDeferred<void>();
    let attempt = 0;
    git.deps.runGitFetch.mockImplementation(async () => {
      attempt += 1;
      if (attempt === 1) {
        firstFetchStarted.resolve();
        await releaseFirstFetch.promise;
      } else if (attempt === 2) {
        secondFetchStarted.resolve();
        await releaseSecondFetch.promise;
      }
      return { changes: [], failures: [] };
    });

    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await firstFetchStarted.promise;
    await waitForRefreshesToSettle(service);
    expect(service.getMetrics().fetchInFlightCount).toBe(1);

    // Removing origin while fetch 1 is in flight must keep fetchInFlightCount at 1.
    currentRemoteUrl = null;
    await service.refresh(workspace);
    expect(service.getMetrics().fetchInFlightCount).toBe(1);

    // Re-adding origin while fetch 1 is still in flight must NOT launch a concurrent fetch 2.
    currentRemoteUrl = "https://github.com/acme/other.git";
    await service.getSnapshot(workspace, {
      includeForge: true,
      force: true,
      reason: "re-added-origin",
    });
    expect(git.fetchesIn(workspace)).toBe(1);
    expect(service.getMetrics().fetchInFlightCount).toBe(1);

    // Releasing fetch 1 starts fetch 2 sequentially.
    releaseFirstFetch.resolve();
    await secondFetchStarted.promise;
    expect(git.fetchesIn(workspace)).toBe(2);
    expect(service.getMetrics().fetchInFlightCount).toBe(1);

    // Removing origin while fetch 2 is in flight and letting it settle leaves fetchInFlightCount at 0
    // with no follow-up fetch scheduled.
    currentRemoteUrl = null;
    await service.getSnapshot(workspace, {
      includeForge: true,
      force: true,
      reason: "removed-origin-again",
    });
    expect(service.getMetrics().fetchInFlightCount).toBe(1);
    releaseSecondFetch.resolve();
    await settle(() => {
      expect(service.getMetrics().fetchInFlightCount).toBe(0);
    });
    await vi.advanceTimersByTimeAsync(2 * BACKGROUND_GIT_FETCH_INTERVAL_MS);
    expect(git.fetchesIn(workspace)).toBe(2);

    subscription.unsubscribe();
    await service.dispose();
  });

  test("ensureRepoTarget preserves fetchState resolved during async observation setup", async () => {
    const workspace = await createTemporaryFolder();
    const gitDir = join(workspace, ".git");
    await mkdir(gitDir);
    const metadataWatchRelease = createDeferred<void>();
    let currentRemoteUrl: string | null = "https://github.com/acme/repo.git";
    const git = createFolderBackedGit({
      heldWatch: { directory: gitDir, release: metadataWatchRelease.promise },
    });
    git.deps.getCheckoutSnapshotFacts.mockImplementation(async (cwd: string) => ({
      ...createCheckoutSnapshotFacts(cwd),
      remoteUrl: currentRemoteUrl,
      fetchRemotes: currentRemoteUrl ? ["origin"] : [],
    }));
    git.deps.getCheckoutStatus.mockImplementation(async (cwd: string) =>
      createCheckoutStatus(cwd, { remoteUrl: currentRemoteUrl }),
    );

    const service = createService(git.deps);
    const subscription = service.registerWorkspace({ cwd: workspace }, vi.fn());
    await settle(() => {
      expect(git.watchAttemptsFor(gitDir)).toBe(1);
    });

    // While ensureRepoTarget is awaiting startRepoMetadataObservation, remove origin and refresh.
    currentRemoteUrl = null;
    await service.getSnapshot(workspace, {
      includeForge: true,
      force: true,
      reason: "origin-removed-during-setup",
    });

    metadataWatchRelease.resolve();
    await waitForObservationToSettle(service, 1);
    expect(git.fetchesIn(workspace)).toBe(0);

    subscription.unsubscribe();
    await service.dispose();
  });

  test("demand and initial refreshes preempt queued degraded fallback polls in the refresh gate", async () => {
    const root = await createTemporaryFolder();
    const activeSlots = Array.from({ length: WORKSPACE_GIT_REFRESH_CONCURRENCY }, (_, index) =>
      join(root, `slot-${index}`),
    );
    const fallbackCwds = [join(root, "fallback-1"), join(root, "fallback-2")];
    const initialCwd = join(root, "initial-cold");
    const demandCwd = join(root, "demand-click");
    const promotedInitialCwd = join(root, "promoted-initial");
    const allCwds = [...activeSlots, ...fallbackCwds, initialCwd, demandCwd, promotedInitialCwd];
    for (const cwd of allCwds) {
      await mkdir(join(cwd, ".git"), { recursive: true });
    }

    const gates = new Map<string, ReturnType<typeof createDeferred<CheckoutStatusGit>>>();
    const admittedOrder: string[] = [];
    let holdNewRefreshes = false;
    let recordAdmitted = false;

    const getCheckoutStatus = vi.fn(async (cwd: string) => {
      if (recordAdmitted) {
        admittedOrder.push(cwd);
      }
      if (!holdNewRefreshes) {
        return createCheckoutStatus(cwd);
      }
      let gate = gates.get(cwd);
      if (!gate) {
        gate = createDeferred<CheckoutStatusGit>();
        gates.set(cwd, gate);
      }
      return gate.promise;
    });
    const subscribe = vi.fn(async () => {
      throw new Error("watcher unavailable");
    });

    const service = createService({
      getCheckoutStatus,
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => createCheckoutSnapshotFacts(cwd)),
      subscribe,
      runGitCommand: vi.fn(async (_args, options) => ({
        stdout: `${options.cwd}\n`,
        stderr: "",
        truncated: false,
        exitCode: 0,
        signal: null,
      })),
    });

    // Warm the fallback workspaces so their watchers fail into degraded fallback polling.
    const fallbackSubs = fallbackCwds.map((cwd) => service.registerWorkspace({ cwd }, vi.fn()));
    await settle(() => {
      expect(subscribe).toHaveBeenCalledTimes(4);
      expect(service.getMetrics().workspaceRefreshAdmissionActiveCount).toBe(0);
      expect(service.getMetrics().workspaceObservationSetupAdmissionActiveCount).toBe(0);
    });

    // Now hold all refresh slots with 4 busy demand refreshes.
    holdNewRefreshes = true;
    const slotPromises = activeSlots.map((cwd) =>
      service.getSnapshot(cwd, { force: true, includeForge: false, reason: "occupy-slot" }),
    );
    await settle(() => {
      expect(gates.size).toBe(WORKSPACE_GIT_REFRESH_CONCURRENCY);
      expect(service.getMetrics().workspaceRefreshAdmissionActiveCount).toBe(
        WORKSPACE_GIT_REFRESH_CONCURRENCY,
      );
    });
    admittedOrder.length = 0;
    recordAdmitted = true;

    // Advance past degraded poll interval so fallback-1 and fallback-2 queue background refreshes.
    await vi.advanceTimersByTimeAsync(6_000);
    await settle(() => {
      expect(service.getMetrics().workspaceRefreshAdmissionPendingCount).toBe(2);
    });

    // Queue two cold initial refreshes, then click the second one (promoting it to demand) and click demandCwd.
    const initialSub = service.registerWorkspace({ cwd: initialCwd }, vi.fn());
    const promotedSub = service.registerWorkspace({ cwd: promotedInitialCwd }, vi.fn());
    await flushPromises();
    const promotedPromise = service.getSnapshot(promotedInitialCwd, { includeForge: false });
    const demandPromise = service.getSnapshot(demandCwd, { includeForge: false });
    await settle(() => {
      expect(service.getMetrics().workspaceRefreshAdmissionPendingCount).toBe(5);
    });

    // Release 2 slots: only the two demand refreshes (promoted + clicked) may enter.
    gates.get(activeSlots[0]!)?.resolve(createCheckoutStatus(activeSlots[0]!));
    gates.get(activeSlots[1]!)?.resolve(createCheckoutStatus(activeSlots[1]!));
    await settle(() => {
      expect(service.getMetrics().workspaceRefreshAdmissionPendingCount).toBe(3);
      expect(admittedOrder).toHaveLength(2);
    });
    expect(new Set(admittedOrder)).toEqual(new Set([promotedInitialCwd, demandCwd]));

    // Release 1 more slot: the cold initial refresh enters ahead of both degraded fallback polls.
    gates.get(activeSlots[2]!)?.resolve(createCheckoutStatus(activeSlots[2]!));
    await settle(() => {
      expect(service.getMetrics().workspaceRefreshAdmissionPendingCount).toBe(2);
      expect(admittedOrder).toHaveLength(3);
    });
    expect(admittedOrder[2]).toBe(initialCwd);

    // Release everything else so degraded fallback polls drain cleanly.
    holdNewRefreshes = false;
    for (const gate of gates.values()) {
      gate.resolve(createCheckoutStatus(root));
    }
    await Promise.all([...slotPromises, promotedPromise, demandPromise]);
    await settle(() => {
      expect(service.getMetrics().workspaceRefreshAdmissionPendingCount).toBe(0);
      expect(service.getMetrics().workspaceRefreshAdmissionActiveCount).toBe(0);
    });
    expect(new Set(admittedOrder.slice(3))).toEqual(new Set(fallbackCwds));

    for (const sub of [...fallbackSubs, initialSub, promotedSub]) {
      sub.unsubscribe();
    }
    await service.dispose();
  });

  test("initial workspace registration publishes local Git snapshots immediately without blocking on Forge and hydrates PR badges via batched polling", async () => {
    const root = await createTemporaryFolder();
    const cwds = Array.from({ length: 10 }, (_, i) => join(root, `wt-${i}`));
    for (const cwd of cwds) {
      await mkdir(join(cwd, ".git"), { recursive: true });
    }

    const retainedPolls: Array<{
      cwd: string;
      headRef: string;
      pollRemoteUrl?: string;
      onStatus?: (status: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]) => void;
      onError?: (error: unknown) => void;
    }> = [];
    const githubStub: ForgeService = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll: vi.fn((options) => {
        retainedPolls.push(options);
        return { unsubscribe: vi.fn() };
      }),
    };
    const getPullRequestStatus = vi.fn(async () => {
      throw new Error("initial registration must not run unbatched getPullRequestStatus");
    });

    const service = createService({
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          currentBranch: `feat-${path.basename(cwd)}`,
          remoteUrl: "https://github.com/acme/repo.git",
        }),
      ),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => ({
        ...createCheckoutSnapshotFacts(cwd),
        currentBranch: `feat-${path.basename(cwd)}`,
        pullRequestLookupTarget: { headRef: `feat-${path.basename(cwd)}` },
      })),
      getPullRequestStatus,
      forgeOverrides: { github: githubStub },
    });

    const snapshotsByCwd = new Map<string, WorkspaceGitRuntimeSnapshot[]>();
    const subs: Array<{ unsubscribe: () => void }> = [];
    for (const cwd of cwds) {
      subs.push(
        service.registerWorkspace({ cwd }, (snapshot) => {
          const list = snapshotsByCwd.get(cwd) ?? [];
          list.push(snapshot);
          snapshotsByCwd.set(cwd, list);
        }),
      );
    }

    // Every workspace publishes its local Git snapshot immediately and attaches batched polling,
    // with ZERO unbatched per-workspace getPullRequestStatus calls.
    await settle(() => {
      expect(snapshotsByCwd.size).toBe(cwds.length);
      expect(retainedPolls).toHaveLength(cwds.length);
    });
    expect(getPullRequestStatus).not.toHaveBeenCalled();
    for (const cwd of cwds) {
      const first = snapshotsByCwd.get(cwd)?.[0];
      expect(first?.git.currentBranch).toBe(`feat-${path.basename(cwd)}`);
      expect(first?.git.diffStat).toEqual({ additions: 1, deletions: 0 });
    }
    expect(
      retainedPolls.every((poll) => poll.pollRemoteUrl === "https://github.com/acme/repo.git"),
    ).toBe(true);

    // Batched poller delivers PR status for wt-0 and auth error for wt-1.
    const pr0 = {
      number: 42,
      url: "https://github.com/acme/repo/pull/42",
      title: "Fast hydration",
      state: "open",
      baseRefName: "main",
      headRefName: "feat-wt-0",
      isMerged: false,
      mergeable: "MERGEABLE" as const,
      checks: [],
      checksStatus: "none" as const,
      reviewDecision: null,
    };
    retainedPolls.find((poll) => poll.cwd === cwds[0])?.onStatus?.(pr0);
    retainedPolls
      .find((poll) => poll.cwd === cwds[1])
      ?.onError?.(new ForgeCliMissingError("gh CLI is not installed"));

    // wt-0 now serves cached PR snapshot from getSnapshot without another git or forge call.
    const snap0 = await service.getSnapshot(cwds[0]!, { includeForge: true });
    expect(snap0.forge.authState).toBe("authenticated");
    expect(snap0.forge.pullRequest?.title).toBe("Fast hydration");
    expect(snap0.forgeWeb?.host).toBe("github.com");
    expect(getPullRequestStatus).not.toHaveBeenCalled();

    // wt-1 surfaced cli_missing from the batched poll error.
    const latest1 = snapshotsByCwd.get(cwds[1]!)?.at(-1);
    expect(latest1?.forge.authState).toBe("cli_missing");
    expect(latest1?.forge.forge).toBe("github");

    // wt-2 has NOT received a batched poll result yet: explicit getSnapshot loads forge on demand.
    getPullRequestStatus.mockResolvedValueOnce(
      createPullRequestStatusResult({
        status: { ...pr0, number: 99, title: "On-demand PR", headRefName: "feat-wt-2" },
      }),
    );
    const snap2 = await service.getSnapshot(cwds[2]!, { includeForge: true });
    expect(snap2.forge.pullRequest?.title).toBe("On-demand PR");
    expect(getPullRequestStatus).toHaveBeenCalledTimes(1);

    for (const sub of subs) sub.unsubscribe();
    await service.dispose();
  });

  test("generic non-batching forge polls immediately after cold local Git snapshot and surfaces auth errors", async () => {
    const root = await createTemporaryFolder();
    const okCwd = join(root, "gitlab-ok");
    const authFailCwd = join(root, "gitlab-unauth");
    await mkdir(join(okCwd, ".git"), { recursive: true });
    await mkdir(join(authFailCwd, ".git"), { recursive: true });

    const gitlabStub: ForgeService = {
      ...createGitHubServiceStub(),
      authProbeCanThrow: undefined,
      getCurrentPullRequestStatus: vi.fn(async ({ cwd }) => {
        if (cwd === authFailCwd) {
          throw new ForgeAuthenticationError("not authenticated", { stderr: "glab auth login" });
        }
        return {
          number: 7,
          url: "https://gitlab.com/acme/repo/-/merge_requests/7",
          title: "GitLab MR",
          state: "open",
          baseRefName: "main",
          headRefName: "feat-gitlab",
          isMerged: false,
          mergeable: "MERGEABLE" as const,
          checks: [],
          checksStatus: "none" as const,
          reviewDecision: null,
        };
      }),
    };
    const getPullRequestStatus = vi.fn(async () => createPullRequestStatusResult());

    const service = createService({
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          currentBranch: "feat-gitlab",
          remoteUrl: "https://gitlab.com/acme/repo.git",
        }),
      ),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => ({
        ...createCheckoutSnapshotFacts(cwd),
        currentBranch: "feat-gitlab",
        remoteUrl: "https://gitlab.com/acme/repo.git",
        pullRequestLookupTarget: { headRef: "feat-gitlab" },
      })),
      getPullRequestStatus,
      forgeOverrides: { gitlab: gitlabStub },
    });

    const okSnapshots: WorkspaceGitRuntimeSnapshot[] = [];
    const failSnapshots: WorkspaceGitRuntimeSnapshot[] = [];
    const okSub = service.registerWorkspace({ cwd: okCwd }, (snap) => okSnapshots.push(snap));
    const failSub = service.registerWorkspace({ cwd: authFailCwd }, (snap) =>
      failSnapshots.push(snap),
    );

    // Local Git snapshots publish without unbatched getPullRequestStatus; generic poller fires immediately at t=0.
    await settle(() => {
      expect(okSnapshots.at(-1)?.forge.pullRequest?.title).toBe("GitLab MR");
      expect(failSnapshots.at(-1)?.forge.authState).toBe("unauthenticated");
    });
    expect(getPullRequestStatus).not.toHaveBeenCalled();
    expect(okSnapshots.at(-1)?.forge.forge).toBe("gitlab");
    expect(failSnapshots.at(-1)?.forge.forge).toBe("gitlab");

    okSub.unsubscribe();
    failSub.unsubscribe();
    await service.dispose();
  });

  test("cold-start SSH alias hydration uses the resolved forge host for web links", async () => {
    const root = await createTemporaryFolder();
    const ws1 = join(root, "ws-1");
    const ws2 = join(root, "ws-2");
    await mkdir(join(ws1, ".git"), { recursive: true });
    await mkdir(join(ws2, ".git"), { recursive: true });

    const retainedPollsByCwd = new Map<
      string,
      {
        cwd: string;
        onStatus?: (status: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]) => void;
      }
    >();
    const githubStub: ForgeService = {
      ...createGitHubServiceStub(),
      retainCurrentPullRequestStatusPoll: vi.fn((input) => {
        retainedPollsByCwd.set(input.cwd, input);
        return { unsubscribe: vi.fn() };
      }),
    };

    const service = createService({
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          currentBranch: "feat-ssh",
          remoteUrl: "git@github-work:acme/repo.git",
        }),
      ),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => ({
        ...createCheckoutSnapshotFacts(cwd),
        currentBranch: "feat-ssh",
        remoteUrl: "git@github-work:acme/repo.git",
        pullRequestLookupTarget: { headRef: "feat-ssh" },
      })),
      resolveSshHostname: async (host) => (host === "github-work" ? "github.com" : null),
      forgeOverrides: { github: githubStub },
    });

    const snapshots1: WorkspaceGitRuntimeSnapshot[] = [];
    const sub1 = service.registerWorkspace({ cwd: ws1 }, (snap) => snapshots1.push(snap));
    await settle(() => {
      expect(retainedPollsByCwd.has(ws1)).toBe(true);
    });
    retainedPollsByCwd.get(ws1)?.onStatus?.(null);

    await settle(() => {
      expect(snapshots1.at(-1)?.forgeWeb?.host).toBe("github.com");
    });

    // A second workspace using the same SSH alias also gets github.com on sync resolution.
    const snapshots2: WorkspaceGitRuntimeSnapshot[] = [];
    const sub2 = service.registerWorkspace({ cwd: ws2 }, (snap) => snapshots2.push(snap));
    await settle(() => {
      expect(retainedPollsByCwd.has(ws2)).toBe(true);
    });
    retainedPollsByCwd.get(ws2)?.onStatus?.(null);

    await settle(() => {
      expect(snapshots2.at(-1)?.forgeWeb?.host).toBe("github.com");
    });

    sub1.unsubscribe();
    sub2.unsubscribe();
    await service.dispose();
  });

  test("reconnect past release grace preserves unresolved fork parent retries", async () => {
    vi.useFakeTimers();
    try {
      const workspace = await createTemporaryFolder();
      await mkdir(join(workspace, ".git"), { recursive: true });
      let nowMs = 10_000;
      let refAttempt = 0;
      const getReferenceRepository = vi.fn(async () => {
        refAttempt += 1;
        if (refAttempt === 1) {
          throw new Error("transient network error");
        }
        return "upstream/repo";
      });
      const retainedPolls: Array<{
        cwd: string;
        onStatus?: (status: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]) => void;
      }> = [];
      const githubStub: ForgeService = {
        ...createGitHubServiceStub(),
        getReferenceRepository,
        retainCurrentPullRequestStatusPoll: vi.fn((input) => {
          retainedPolls.push(input);
          return { unsubscribe: vi.fn() };
        }),
      };

      const service = createService(
        {
          now: () => new Date(nowMs),
          getCheckoutStatus: vi.fn(async (cwd: string) =>
            createCheckoutStatus(cwd, {
              currentBranch: "feat-fork",
              headSha: "abc123",
              remoteUrl: "https://github.com/alice/repo.git",
            }),
          ),
          getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => ({
            ...createCheckoutSnapshotFacts(cwd),
            currentBranch: "feat-fork",
            headSha: "abc123",
            remoteUrl: "https://github.com/alice/repo.git",
            pullRequestLookupTarget: { headRef: "feat-fork" },
          })),
          forgeOverrides: { github: githubStub },
        },
        { releaseGraceMs: 90_000 },
      );

      // First connection: PR poll succeeds, but fork parent lookup fails (retry scheduled at +60s).
      const snapshots1: WorkspaceGitRuntimeSnapshot[] = [];
      const sub1 = service.registerWorkspace({ cwd: workspace }, (snap) => snapshots1.push(snap));
      await vi.waitFor(() => {
        expect(retainedPolls).toHaveLength(1);
      });
      retainedPolls[0]?.onStatus?.(null);
      await vi.waitFor(() => {
        expect(getReferenceRepository).toHaveBeenCalledTimes(1);
        expect(snapshots1.at(-1)?.forgeWeb).toEqual({ host: "github.com" });
      });

      // Disconnect and wait past 90s release grace (which also passes the 60s retry backoff).
      sub1.unsubscribe();
      nowMs += 95_000;
      await vi.advanceTimersByTimeAsync(95_000);

      // Reconnect with unchanged Git: restored forgeWeb must retry and resolve upstream/repo.
      const snapshots2: WorkspaceGitRuntimeSnapshot[] = [];
      const sub2 = service.registerWorkspace({ cwd: workspace }, (snap) => snapshots2.push(snap));
      await vi.waitFor(() => {
        expect(getReferenceRepository).toHaveBeenCalledTimes(2);
        expect(snapshots2.at(-1)?.forgeWeb).toEqual({
          host: "github.com",
          referenceRepository: "upstream/repo",
        });
      });

      sub2.unsubscribe();
      await service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  test("cold registerWorkspace hydrates real GitHub PR badges automatically via batched GraphQL polling", async () => {
    const root = await createTemporaryFolder();
    const ws1 = join(root, "ws-pr-1");
    const ws2 = join(root, "ws-pr-2");
    await mkdir(join(ws1, ".git"), { recursive: true });
    await mkdir(join(ws2, ".git"), { recursive: true });

    const graphqlQueries: string[] = [];
    const realGitHubService = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      runner: async (args) => {
        if (args[0] === "api" && args[1] === "graphql") {
          const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
          graphqlQueries.push(queryArg);
          const data: Record<string, unknown> = {
            rateLimit: { remaining: 4999, limit: 5000, resetAt: "2026-12-07T09:00:00Z" },
          };
          if (queryArg.includes("statusCheckRollup")) {
            for (const match of queryArg.matchAll(/\b(t\d+): repository\(/g)) {
              data[match[1]!] = {
                pullRequest: {
                  commits: {
                    nodes: [
                      {
                        commit: {
                          statusCheckRollup: {
                            contexts: {
                              nodes: [
                                { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              };
            }
            return { stdout: JSON.stringify({ data }), stderr: "" };
          }
          for (const match of queryArg.matchAll(
            /\b(t\d+): repository\(owner: "acme", name: "widgets"\) \{[\s\S]*?headRefName: "([^"]+)"/g,
          )) {
            const alias = match[1]!;
            const headRef = match[2]!;
            const num = headRef === "feat-pr-1" ? 101 : 102;
            data[alias] = {
              isFork: false,
              autoMergeAllowed: true,
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod: "SQUASH",
              pullRequests: {
                nodes: [
                  {
                    number: num,
                    url: `https://github.com/acme/widgets/pull/${num}`,
                    title: `PR for ${headRef}`,
                    state: "OPEN",
                    isDraft: false,
                    mergedAt: null,
                    baseRefName: "main",
                    headRefName: headRef,
                    headRefOid: "abc123",
                    headRepositoryOwner: { login: "acme" },
                    mergeable: "MERGEABLE",
                    mergeStateStatus: "CLEAN",
                    reviewDecision: "APPROVED",
                    autoMergeRequest: null,
                    viewerCanEnableAutoMerge: false,
                    viewerCanDisableAutoMerge: false,
                    viewerCanMergeAsAdmin: false,
                    viewerCanUpdateBranch: false,
                    isMergeQueueEnabled: false,
                    isInMergeQueue: false,
                  },
                ],
              },
            };
          }
          return { stdout: JSON.stringify({ data }), stderr: "" };
        }
        if (args[0] === "repo" && args[1] === "view") {
          return {
            stdout: JSON.stringify({ name: "widgets", owner: { login: "acme" }, parent: null }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const service = createService({
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          currentBranch: cwd === ws1 ? "feat-pr-1" : "feat-pr-2",
          headSha: "abc123",
          remoteUrl: "https://github.com/acme/widgets.git",
        }),
      ),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => ({
        ...createCheckoutSnapshotFacts(cwd),
        currentBranch: cwd === ws1 ? "feat-pr-1" : "feat-pr-2",
        headSha: "abc123",
        remoteUrl: "https://github.com/acme/widgets.git",
        pullRequestLookupTarget: { headRef: cwd === ws1 ? "feat-pr-1" : "feat-pr-2" },
      })),
      forgeOverrides: { github: realGitHubService },
    });

    const snapshots1: WorkspaceGitRuntimeSnapshot[] = [];
    const snapshots2: WorkspaceGitRuntimeSnapshot[] = [];
    const sub1 = service.registerWorkspace({ cwd: ws1 }, (snap) => snapshots1.push(snap));
    const sub2 = service.registerWorkspace({ cwd: ws2 }, (snap) => snapshots2.push(snap));

    // First emissions are local Git snapshots (before PR badge), then real batched GraphQL poller emits PR badges.
    await settle(() => {
      expect(snapshots1.at(-1)?.forge.pullRequest?.number).toBe(101);
      expect(snapshots2.at(-1)?.forge.pullRequest?.number).toBe(102);
    });
    expect(snapshots1[0]?.git.currentBranch).toBe("feat-pr-1");
    expect(snapshots1[0]?.forge.pullRequest).toBeNull();
    expect(snapshots1.at(-1)?.forge.authState).toBe("authenticated");
    expect(snapshots1.at(-1)?.forge.pullRequest?.title).toBe("PR for feat-pr-1");
    expect(snapshots1.at(-1)?.forgeWeb?.host).toBe("github.com");
    expect(snapshots2.at(-1)?.forge.pullRequest?.title).toBe("PR for feat-pr-2");
    expect(graphqlQueries.length).toBeGreaterThanOrEqual(1);

    sub1.unsubscribe();
    sub2.unsubscribe();
    await service.dispose();
  });

  test("changing origin before the first poll returns queries the new GitHub repository", async () => {
    const workspace = await createTemporaryFolder();
    await mkdir(join(workspace, ".git"), { recursive: true });

    let currentRemoteUrl = "https://github.com/acme/repo-a.git";
    const releaseFirstQuery = createDeferred<void>();
    const queriedRepos: string[] = [];

    const realGitHubService = createGitHubService({
      resolveGhPath: async () => "/usr/bin/gh",
      runner: async (args) => {
        if (args[0] === "api" && args[1] === "graphql") {
          const queryArg = args.find((arg) => arg.startsWith("query=")) ?? "";
          const repoMatch = queryArg.match(/repository\(owner: "([^"]+)", name: "([^"]+)"\)/);
          const repoSlug = repoMatch ? `${repoMatch[1]}/${repoMatch[2]}` : "unknown";
          if (!queryArg.includes("statusCheckRollup")) {
            queriedRepos.push(repoSlug);
            if (queriedRepos.length === 1) {
              await releaseFirstQuery.promise;
            }
          }
          const data: Record<string, unknown> = {
            rateLimit: { remaining: 4999, limit: 5000, resetAt: "2026-12-07T09:00:00Z" },
          };
          if (queryArg.includes("statusCheckRollup")) {
            data.t0 = {
              pullRequest: {
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: [
                              { __typename: "StatusContext", context: "ci", state: "SUCCESS" },
                            ],
                          },
                        },
                      },
                    },
                  ],
                },
              },
            };
            return { stdout: JSON.stringify({ data }), stderr: "" };
          }
          const num = repoSlug === "acme/repo-b" ? 202 : 101;
          data.t0 = {
            isFork: false,
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: true,
            viewerDefaultMergeMethod: "SQUASH",
            pullRequests: {
              nodes: [
                {
                  number: num,
                  url: `https://github.com/${repoSlug}/pull/${num}`,
                  title: `PR in ${repoSlug}`,
                  state: "OPEN",
                  isDraft: false,
                  mergedAt: null,
                  baseRefName: "main",
                  headRefName: "feat-shared",
                  headRefOid: "abc123",
                  headRepositoryOwner: { login: "acme" },
                  mergeable: "MERGEABLE",
                  mergeStateStatus: "CLEAN",
                  reviewDecision: null,
                  autoMergeRequest: null,
                  viewerCanEnableAutoMerge: false,
                  viewerCanDisableAutoMerge: false,
                  viewerCanMergeAsAdmin: false,
                  viewerCanUpdateBranch: false,
                  isMergeQueueEnabled: false,
                  isInMergeQueue: false,
                },
              ],
            },
          };
          return { stdout: JSON.stringify({ data }), stderr: "" };
        }
        if (args[0] === "repo" && args[1] === "view") {
          return {
            stdout: JSON.stringify({ name: "repo-b", owner: { login: "acme" }, parent: null }),
            stderr: "",
          };
        }
        return { stdout: "{}", stderr: "" };
      },
    });

    const service = createService({
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          currentBranch: "feat-shared",
          headSha: "abc123",
          remoteUrl: currentRemoteUrl,
        }),
      ),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => ({
        ...createCheckoutSnapshotFacts(cwd),
        currentBranch: "feat-shared",
        headSha: "abc123",
        remoteUrl: currentRemoteUrl,
        pullRequestLookupTarget: { headRef: "feat-shared" },
      })),
      forgeOverrides: { github: realGitHubService },
    });

    const snapshots: WorkspaceGitRuntimeSnapshot[] = [];
    const sub = service.registerWorkspace({ cwd: workspace }, (snap) => snapshots.push(snap));

    // Wait until the first batched poll for repo-a is in flight (no forge result yet).
    await settle(() => {
      expect(queriedRepos).toEqual(["acme/repo-a"]);
    });

    // Change origin to repo-b before the first poll returns, then run a git-only config refresh.
    currentRemoteUrl = "https://github.com/acme/repo-b.git";
    await service.getSnapshot(workspace, {
      force: true,
      includeForge: false,
      reason: "git-config-changed",
    });

    // Release the old repo-a wave; the replacement poll must query repo-b and never publish repo-a's PR.
    releaseFirstQuery.resolve();
    await settle(() => {
      expect(queriedRepos).toEqual(["acme/repo-a", "acme/repo-b"]);
      expect(snapshots.at(-1)?.forge.pullRequest?.url).toBe(
        "https://github.com/acme/repo-b/pull/202",
      );
    });
    expect(snapshots.some((snap) => snap.forge.pullRequest?.url?.includes("acme/repo-a"))).toBe(
      false,
    );

    sub.unsubscribe();
    await service.dispose();
  });

  test("cold detached-HEAD workspaces still publish forge identity and fork reference links", async () => {
    const root = await createTemporaryFolder();
    const directWs = join(root, "detached-direct");
    const sshAliasWs = join(root, "detached-ssh-alias");
    await mkdir(join(directWs, ".git"), { recursive: true });
    await mkdir(join(sshAliasWs, ".git"), { recursive: true });

    const getReferenceRepository = vi.fn(async ({ cwd }: { cwd: string }) =>
      cwd === directWs ? "upstream/direct" : "upstream/alias",
    );
    const githubStub: ForgeService = {
      ...createGitHubServiceStub(),
      getReferenceRepository,
    };

    const service = createService({
      getCheckoutStatus: vi.fn(async (cwd: string) =>
        createCheckoutStatus(cwd, {
          currentBranch: null,
          headSha: "deadbeef",
          remoteUrl:
            cwd === directWs
              ? "https://github.com/alice/direct.git"
              : "git@github-work:alice/alias.git",
        }),
      ),
      getCheckoutSnapshotFacts: vi.fn(async (cwd: string) => ({
        ...createCheckoutSnapshotFacts(cwd),
        currentBranch: null,
        headSha: "deadbeef",
        remoteUrl:
          cwd === directWs
            ? "https://github.com/alice/direct.git"
            : "git@github-work:alice/alias.git",
        pullRequestLookupTarget: null,
      })),
      resolveSshHostname: async (host) => (host === "github-work" ? "github.com" : null),
      forgeOverrides: { github: githubStub },
    });

    const directSnapshots: WorkspaceGitRuntimeSnapshot[] = [];
    const aliasSnapshots: WorkspaceGitRuntimeSnapshot[] = [];
    const directSub = service.registerWorkspace({ cwd: directWs }, (snap) =>
      directSnapshots.push(snap),
    );
    const aliasSub = service.registerWorkspace({ cwd: sshAliasWs }, (snap) =>
      aliasSnapshots.push(snap),
    );

    await settle(() => {
      expect(directSnapshots.at(-1)?.forge.forge).toBe("github");
      expect(directSnapshots.at(-1)?.forgeWeb).toEqual({
        host: "github.com",
        referenceRepository: "upstream/direct",
      });
      expect(aliasSnapshots.at(-1)?.forge.forge).toBe("github");
      expect(aliasSnapshots.at(-1)?.forgeWeb).toEqual({
        host: "github.com",
        referenceRepository: "upstream/alias",
      });
    });

    directSub.unsubscribe();
    aliasSub.unsubscribe();
    await service.dispose();
  });

  test("evicts orphan workspaceTargets created by getSnapshot after releaseGraceMs and resets grace on fresh access", async () => {
    vi.useFakeTimers();
    const getCheckoutStatus = vi.fn(buildDefaultTestServiceDeps().getCheckoutStatus);
    const service = createService({ getCheckoutStatus });
    try {
      const cwdA = "/tmp/orphan-repo-a";
      const cwdB = "/tmp/orphan-repo-b";
      const snapA = await service.getSnapshot(cwdA, { includeForge: true });
      await service.getSnapshot(cwdB, { includeForge: true });
      expect(service.getMetrics().workspaceTargetCount).toBe(2);
      expect(service.getMetrics().workspaceListenerCount).toBe(0);

      // Fresh access at +45s reuses cached snapshot and resets cwdA's grace timer.
      await vi.advanceTimersByTimeAsync(45_000);
      const readsBefore = getCheckoutStatus.mock.calls.length;
      await expect(service.getSnapshot(cwdA, { includeForge: true })).resolves.toEqual(snapA);
      expect(getCheckoutStatus).toHaveBeenCalledTimes(readsBefore);

      // At +90s, cwdB has been idle for 90s and evicts, while cwdA stays warm until +135s.
      await vi.advanceTimersByTimeAsync(45_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(1);

      await vi.advanceTimersByTimeAsync(45_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(0);
    } finally {
      await service.dispose();
      vi.useRealTimers();
    }
  });

  test("cancels orphan release timer when a workspace listener attaches before grace expires", async () => {
    vi.useFakeTimers();
    const service = createService();
    try {
      await service.getSnapshot(REPO_CWD, { includeForge: true });
      expect(service.getMetrics().workspaceTargetCount).toBe(1);
      expect(service.getMetrics().workspaceListenerCount).toBe(0);

      await vi.advanceTimersByTimeAsync(60_000);
      const sub = service.registerWorkspace({ cwd: REPO_CWD }, () => {});
      await waitForObservationToSettle(service, 1);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(1);
      expect(service.getMetrics().workspaceListenerCount).toBe(1);

      sub.unsubscribe();
      await vi.advanceTimersByTimeAsync(90_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(0);
    } finally {
      await service.dispose();
      vi.useRealTimers();
    }
  });

  test("does not evict an orphan target while its getSnapshot refresh is still in flight", async () => {
    vi.useFakeTimers();
    const pendingStatus = createDeferred<CheckoutStatusGit>();
    const started = createDeferred<void>();
    const getCheckoutStatus = vi.fn(async () => {
      started.resolve();
      return pendingStatus.promise;
    });
    const service = createService({ getCheckoutStatus });
    try {
      const snapshotPromise = service.getSnapshot(REPO_CWD, { includeForge: true });
      await started.promise;

      await vi.advanceTimersByTimeAsync(90_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(1);

      pendingStatus.resolve(createCheckoutStatus(REPO_CWD));
      await snapshotPromise;
      expect(service.getMetrics().workspaceTargetCount).toBe(1);

      await vi.advanceTimersByTimeAsync(90_000);
      expect(service.getMetrics().workspaceTargetCount).toBe(0);
    } finally {
      pendingStatus.resolve(createCheckoutStatus(REPO_CWD));
      await service.dispose();
      vi.useRealTimers();
    }
  });
});

describe("PriorityConcurrencyLimit", () => {
  class BaselinePriorityConcurrencyLimit<K> {
    private readonly queues: Array<
      Array<{ key: K; priority: number; run: () => void; reject: (error: Error) => void }>
    > = [[], [], []];
    private readonly queuedByKey = new Map<
      K,
      { key: K; priority: number; run: () => void; reject: (error: Error) => void }
    >();
    private active = 0;

    constructor(private readonly concurrency: number) {}

    get activeCount(): number {
      return this.active;
    }

    get pendingCount(): number {
      return this.queuedByKey.size;
    }

    run<T>(key: K, priority: number, fn: () => Promise<T> | T): Promise<T> {
      return new Promise<T>((resolveTask, reject) => {
        const execute = () => {
          this.active += 1;
          Promise.resolve()
            .then(fn)
            .then(resolveTask, reject)
            .finally(() => {
              this.active -= 1;
              this.drain();
            });
        };

        if (this.active < this.concurrency) {
          execute();
          return;
        }

        const task = { key, priority, run: execute, reject };
        this.queues[priority]!.push(task);
        this.queuedByKey.set(key, task);
      });
    }

    promote(key: K, nextPriority: number): void {
      const task = this.queuedByKey.get(key);
      if (!task || task.priority <= nextPriority) {
        return;
      }
      const previousQueue = this.queues[task.priority]!;
      const index = previousQueue.indexOf(task);
      if (index >= 0) {
        previousQueue.splice(index, 1);
      }
      task.priority = nextPriority;
      this.queues[nextPriority]!.push(task);
    }

    clearQueue(): void {
      for (const queue of this.queues) {
        while (queue.length > 0) {
          const task = queue.shift()!;
          this.queuedByKey.delete(task.key);
          const error = new Error("The queue was cleared");
          error.name = "AbortError";
          task.reject(error);
        }
      }
      this.queuedByKey.clear();
    }

    private drain(): void {
      while (this.active < this.concurrency) {
        const next = this.shiftHighestPriority();
        if (!next) return;
        this.queuedByKey.delete(next.key);
        next.run();
      }
    }

    private shiftHighestPriority() {
      for (const queue of this.queues) {
        if (queue.length > 0) {
          return queue.shift();
        }
      }
      return undefined;
    }
  }

  test("drains queued tasks in priority order with FIFO order within each lane", async () => {
    const limiter = new PriorityConcurrencyLimit<string>(2);
    const gate0 = createDeferred<void>();
    const gate1 = createDeferred<void>();
    const order: string[] = [];

    const active0 = limiter.run("active-0", 2, async () => {
      order.push("active-0");
      await gate0.promise;
      return "active-0";
    });
    const active1 = limiter.run("active-1", 2, async () => {
      order.push("active-1");
      await gate1.promise;
      return "active-1";
    });

    expect(limiter.activeCount).toBe(2);
    expect(limiter.pendingCount).toBe(0);

    const queued = [
      limiter.run("obs-1", 2, () => {
        order.push("obs-1");
      }),
      limiter.run("init-1", 1, () => {
        order.push("init-1");
      }),
      limiter.run("obs-2", 2, () => {
        order.push("obs-2");
      }),
      limiter.run("demand-1", 0, () => {
        order.push("demand-1");
      }),
      limiter.run("init-2", 1, () => {
        order.push("init-2");
      }),
      limiter.run("demand-2", 0, () => {
        order.push("demand-2");
      }),
    ];

    expect(limiter.activeCount).toBe(2);
    expect(limiter.pendingCount).toBe(6);

    gate0.resolve();
    gate1.resolve();
    await Promise.all([active0, active1, ...queued]);

    expect(order).toEqual([
      "active-0",
      "active-1",
      "demand-1",
      "demand-2",
      "init-1",
      "init-2",
      "obs-1",
      "obs-2",
    ]);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });

  test("promote moves queued tasks to higher priority lanes while preserving FIFO order and ignoring no-ops", async () => {
    const limiter = new PriorityConcurrencyLimit<string>(1);
    const gate = createDeferred<void>();
    const order: string[] = [];

    const active = limiter.run("active", 1, async () => {
      order.push("active");
      await gate.promise;
    });

    const pObs1 = limiter.run("obs-1", 2, () => {
      order.push("obs-1");
    });
    const pObs2 = limiter.run("obs-2", 2, () => {
      order.push("obs-2");
    });
    const pObs3 = limiter.run("obs-3", 2, () => {
      order.push("obs-3");
    });
    const pInit1 = limiter.run("init-1", 1, () => {
      order.push("init-1");
    });
    const pDemand1 = limiter.run("demand-1", 0, () => {
      order.push("demand-1");
    });

    // Multi-step promotion: obs-2 moves 2 -> 1 (after init-1), then 1 -> 0 (after demand-1).
    limiter.promote("obs-2", 1);
    limiter.promote("obs-2", 0);
    // Single-step promotion: obs-3 moves 2 -> 1 (after init-1).
    limiter.promote("obs-3", 1);
    // No-op promotions: missing key, already active, same priority, lower priority.
    limiter.promote("missing", 0);
    limiter.promote("active", 0);
    limiter.promote("obs-2", 0);
    limiter.promote("obs-2", 2);
    limiter.promote("init-1", 2);

    expect(limiter.pendingCount).toBe(5);

    gate.resolve();
    await Promise.all([active, pObs1, pObs2, pObs3, pInit1, pDemand1]);

    expect(order).toEqual(["active", "demand-1", "obs-2", "init-1", "obs-3", "obs-1"]);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });

  test("clearQueue aborts only queued tasks, leaves active tasks running, and allows subsequent work", async () => {
    const limiter = new PriorityConcurrencyLimit<string>(1);
    const gate = createDeferred<string>();
    const started: string[] = [];
    const rejectedOrder: string[] = [];

    const active = limiter.run("active", 0, async () => {
      started.push("active");
      return gate.promise;
    });

    const q1 = limiter
      .run("obs-1", 2, () => {
        started.push("obs-1");
      })
      .catch((error: Error) => {
        rejectedOrder.push(`obs-1:${error.name}:${error.message}`);
      });
    const q2 = limiter
      .run("demand-1", 0, () => {
        started.push("demand-1");
      })
      .catch((error: Error) => {
        rejectedOrder.push(`demand-1:${error.name}:${error.message}`);
      });
    const q3 = limiter
      .run("init-1", 1, () => {
        started.push("init-1");
      })
      .catch((error: Error) => {
        rejectedOrder.push(`init-1:${error.name}:${error.message}`);
      });

    expect(limiter.activeCount).toBe(1);
    expect(limiter.pendingCount).toBe(3);

    limiter.clearQueue();
    expect(limiter.activeCount).toBe(1);
    expect(limiter.pendingCount).toBe(0);

    await Promise.all([q1, q2, q3]);
    expect(rejectedOrder).toEqual([
      "demand-1:AbortError:The queue was cleared",
      "init-1:AbortError:The queue was cleared",
      "obs-1:AbortError:The queue was cleared",
    ]);

    const afterClear = limiter.run("after-clear", 1, () => {
      started.push("after-clear");
      return "ok";
    });
    expect(limiter.pendingCount).toBe(1);

    gate.resolve("active-done");
    await expect(active).resolves.toBe("active-done");
    await expect(afterClear).resolves.toBe("ok");
    expect(started).toEqual(["active", "after-clear"]);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });

  test("continues draining queued tasks when an active task throws", async () => {
    const limiter = new PriorityConcurrencyLimit<string>(1);
    const gate = createDeferred<void>();
    const order: string[] = [];

    const failing = limiter.run("fail", 0, async () => {
      order.push("fail");
      await gate.promise;
      throw new Error("boom");
    });
    const next = limiter.run("next", 2, () => {
      order.push("next");
      return 42;
    });

    gate.resolve();
    await expect(failing).rejects.toThrow("boom");
    await expect(next).resolves.toBe(42);
    expect(order).toEqual(["fail", "next"]);
    expect(limiter.activeCount).toBe(0);
    expect(limiter.pendingCount).toBe(0);
  });

  test("matches baseline array implementation across mixed enqueue, promote, drain, and clearQueue workload", async () => {
    const runWorkload = async (
      limiter: PriorityConcurrencyLimit<string> | BaselinePriorityConcurrencyLimit<string>,
    ) => {
      const gates = Array.from({ length: 4 }, () => createDeferred<void>());
      const executed: string[] = [];
      const aborted: string[] = [];

      const activePromises: Array<Promise<void>> = [];
      for (let i = 0; i < gates.length; i += 1) {
        const gate = gates[i]!;
        activePromises.push(
          limiter.run(`gate-${i}`, 0, async () => {
            executed.push(`gate-${i}`);
            await gate.promise;
          }),
        );
      }

      // Enqueue 600 tasks across priorities 0, 1, 2
      const queuedPromises: Array<Promise<void>> = [];
      for (let i = 0; i < 600; i += 1) {
        const key = `ws-${i}`;
        const priority = i % 3;
        queuedPromises.push(
          limiter
            .run(key, priority, () => {
              executed.push(key);
            })
            .catch((error: Error) => {
              aborted.push(`${key}:${error.name}`);
            }),
        );
      }

      // Promote a deterministic subset in multiple waves (2 -> 1, 2 -> 0, 1 -> 0, plus no-ops)
      for (let i = 599; i >= 0; i -= 5) {
        limiter.promote(`ws-${i}`, 1);
      }
      for (let i = 0; i < 600; i += 7) {
        limiter.promote(`ws-${i}`, 0);
      }
      for (let i = 0; i < 600; i += 11) {
        limiter.promote(`ws-${i}`, 2);
      }

      const pendingBeforeDrain = limiter.pendingCount;
      for (const gate of gates) gate.resolve();
      await Promise.all([...activePromises, ...queuedPromises]);

      // Second phase: enqueue 150 tasks behind a gate, promote some, then clearQueue
      const phase2Gate = createDeferred<void>();
      const phase2Active = limiter.run("phase2-gate", 0, async () => {
        executed.push("phase2-gate");
        await phase2Gate.promise;
      });
      const phase2Extra: Array<Promise<void>> = [];
      for (let i = 0; i < 3; i += 1) {
        phase2Extra.push(
          limiter.run(`phase2-gate-${i}`, 0, async () => {
            executed.push(`phase2-gate-${i}`);
            await phase2Gate.promise;
          }),
        );
      }

      const phase2Queued: Array<Promise<void>> = [];
      for (let i = 0; i < 150; i += 1) {
        const key = `p2-${i}`;
        phase2Queued.push(
          limiter
            .run(key, i % 3, () => {
              executed.push(key);
            })
            .catch((error: Error) => {
              aborted.push(`${key}:${error.name}`);
            }),
        );
      }
      for (let i = 0; i < 150; i += 4) {
        limiter.promote(`p2-${i}`, 0);
      }
      const pendingBeforeClear = limiter.pendingCount;
      limiter.clearQueue();
      const pendingAfterClear = limiter.pendingCount;

      phase2Gate.resolve();
      await Promise.all([phase2Active, ...phase2Extra, ...phase2Queued]);

      return {
        pendingBeforeDrain,
        pendingBeforeClear,
        pendingAfterClear,
        activeAtEnd: limiter.activeCount,
        pendingAtEnd: limiter.pendingCount,
        executed,
        aborted,
      };
    };

    const baselineResult = await runWorkload(new BaselinePriorityConcurrencyLimit<string>(4));
    const optimizedResult = await runWorkload(new PriorityConcurrencyLimit<string>(4));
    expect(optimizedResult).toEqual(baselineResult);
  });
});

describe("sameWorkspaceGitRuntimeSnapshot", () => {
  function createRichSnapshot(): WorkspaceGitRuntimeSnapshot {
    return {
      cwd: REPO_CWD,
      git: {
        isGit: true,
        repoRoot: REPO_CWD,
        mainRepoRoot: REPO_CWD,
        currentBranch: "feat/perf",
        headSha: "abc1234567890",
        remoteUrl: "git@github.com:org/repo.git",
        isPaseoOwnedWorktree: true,
        isDirty: true,
        baseRef: "origin/main",
        baseRefExact: "refs/remotes/origin/main",
        comparisonBaseRef: "origin/main",
        defaultBaseRef: "origin/main",
        baseRefBranch: {
          remote: "origin",
          branch: "main",
          isCurrent: false,
        },
        aheadBehind: { ahead: 3, behind: 1 },
        upstreamRef: "origin/feat/perf",
        aheadOfOrigin: 2,
        behindOfOrigin: 0,
        upstreamState: "tracked",
        hasRemote: true,
        pullRemote: "origin",
        pushRemote: "origin",
        firstPushRemote: "origin",
        diffStat: { additions: 42, deletions: 7 },
      },
      forge: {
        featuresEnabled: true,
        authState: "authenticated",
        forge: "github",
        pullRequest: {
          number: 123,
          repoOwner: "org",
          repoName: "repo",
          projectPath: "org/repo",
          url: "https://github.com/org/repo/pull/123",
          title: "Improve snapshot dedup",
          state: "OPEN",
          baseRefName: "main",
          headRefName: "feat/perf",
          headSha: "abc1234567890",
          isMerged: false,
          isDraft: false,
          mergeable: "MERGEABLE",
          checks: [
            {
              name: "unit-tests",
              status: "success",
              url: "https://github.com/org/repo/runs/1",
              workflow: "CI",
              duration: "1m 12s",
              checkRunId: 1001,
              workflowRunId: 2001,
              traits: ["required", "linux"],
            },
            {
              name: "lint",
              status: "pending",
              url: null,
            },
          ],
          checksStatus: "pending",
          reviewDecision: "approved",
          forgeSpecific: {
            forge: "github",
            mergeStateStatus: "CLEAN",
            autoMergeRequest: {
              enabledAt: "2026-01-01T00:00:00Z",
              mergeMethod: "SQUASH",
              enabledBy: "alice",
            },
            labels: ["perf", "server"],
          },
        },
        error: { message: "transient warning" },
      },
      forgeWeb: {
        host: "github.com",
        referenceRepository: "upstream/repo",
      },
    };
  }

  function expectMatchesJsonStringify(
    a: WorkspaceGitRuntimeSnapshot,
    b: WorkspaceGitRuntimeSnapshot,
    label: string,
  ): void {
    const expected = JSON.stringify(a) === JSON.stringify(b);
    expect(sameWorkspaceGitRuntimeSnapshot(a, b), `forward: ${label}`).toBe(expected);
    expect(sameWorkspaceGitRuntimeSnapshot(b, a), `reverse: ${label}`).toBe(expected);
  }

  test("returns true for same reference and deep clones", () => {
    const a = createRichSnapshot();
    const b = createRichSnapshot();
    expect(sameWorkspaceGitRuntimeSnapshot(a, a)).toBe(true);
    expect(sameWorkspaceGitRuntimeSnapshot(a, b)).toBe(true);
    expectMatchesJsonStringify(a, b, "deep clone");
  });

  test("matches JSON.stringify for undefined vs omitted keys and null distinctions", () => {
    const omitted: WorkspaceGitRuntimeSnapshot = {
      cwd: REPO_CWD,
      git: {
        isGit: true,
        repoRoot: REPO_CWD,
        mainRepoRoot: REPO_CWD,
        currentBranch: "main",
        remoteUrl: null,
        isPaseoOwnedWorktree: false,
        isDirty: false,
        baseRef: null,
        defaultBaseRef: null,
        baseRefBranch: null,
        aheadBehind: null,
        upstreamRef: null,
        aheadOfOrigin: null,
        behindOfOrigin: null,
        upstreamState: "none",
        hasRemote: false,
        pullRemote: null,
        pushRemote: null,
        firstPushRemote: null,
        diffStat: null,
      },
      forge: {
        featuresEnabled: false,
        authState: "no_remote",
        pullRequest: {
          url: "https://github.com/org/repo/pull/1",
          title: "PR",
          state: "OPEN",
          baseRefName: "main",
          headRefName: "feat",
          isMerged: false,
          forgeSpecific: { forge: "github" },
        },
        error: null,
      },
    };

    const explicitUndefined: WorkspaceGitRuntimeSnapshot = {
      cwd: REPO_CWD,
      git: {
        ...omitted.git,
        headSha: undefined,
        baseRefExact: undefined,
        comparisonBaseRef: undefined,
      },
      forge: {
        ...omitted.forge,
        forge: undefined,
        pullRequest: {
          ...omitted.forge.pullRequest!,
          number: undefined,
          repoOwner: undefined,
          repoName: undefined,
          projectPath: undefined,
          headSha: undefined,
          isDraft: undefined,
          mergeable: undefined,
          checks: undefined,
          checksStatus: undefined,
          reviewDecision: undefined,
          forgeSpecific: { forge: "github", extra: undefined },
        },
      },
      forgeWeb: undefined,
    };

    expectMatchesJsonStringify(omitted, explicitUndefined, "omitted vs explicit undefined");
    expect(sameWorkspaceGitRuntimeSnapshot(omitted, explicitUndefined)).toBe(true);

    const nullVsUndefinedCases: Array<[string, WorkspaceGitRuntimeSnapshot]> = [
      [
        "git.baseRefExact null vs undefined",
        { ...omitted, git: { ...omitted.git, baseRefExact: null } },
      ],
      [
        "git.comparisonBaseRef null vs undefined",
        { ...omitted, git: { ...omitted.git, comparisonBaseRef: null } },
      ],
      [
        "forge.forge empty string vs undefined",
        { ...omitted, forge: { ...omitted.forge, forge: "" } },
      ],
      [
        "pr.checks empty array vs undefined",
        {
          ...omitted,
          forge: {
            ...omitted.forge,
            pullRequest: { ...omitted.forge.pullRequest!, checks: [] },
          },
        },
      ],
      [
        "pr.reviewDecision null vs undefined",
        {
          ...omitted,
          forge: {
            ...omitted.forge,
            pullRequest: { ...omitted.forge.pullRequest!, reviewDecision: null },
          },
        },
      ],
      [
        "pr.isDraft false vs undefined",
        {
          ...omitted,
          forge: {
            ...omitted.forge,
            pullRequest: { ...omitted.forge.pullRequest!, isDraft: false },
          },
        },
      ],
      [
        "pr.forgeSpecific extra null vs omitted",
        {
          ...omitted,
          forge: {
            ...omitted.forge,
            pullRequest: {
              ...omitted.forge.pullRequest!,
              forgeSpecific: { forge: "github", extra: null },
            },
          },
        },
      ],
      [
        "forgeWeb.referenceRepository omitted vs explicit undefined",
        {
          ...omitted,
          forgeWeb: { host: "github.com" },
        },
      ],
    ];

    for (const [label, variant] of nullVsUndefinedCases) {
      expectMatchesJsonStringify(omitted, variant, label);
    }

    const webOmitted: WorkspaceGitRuntimeSnapshot = {
      ...omitted,
      forgeWeb: { host: "github.com" },
    };
    const webExplicitUndef: WorkspaceGitRuntimeSnapshot = {
      ...omitted,
      forgeWeb: { host: "github.com", referenceRepository: undefined },
    };
    expectMatchesJsonStringify(
      webOmitted,
      webExplicitUndef,
      "forgeWeb.referenceRepository omitted vs undefined",
    );
    expect(sameWorkspaceGitRuntimeSnapshot(webOmitted, webExplicitUndef)).toBe(true);

    const checkTraitsOmitted = createRichSnapshot();
    delete checkTraitsOmitted.forge.pullRequest!.checks![0]!.traits;
    const checkTraitsUndef = createRichSnapshot();
    checkTraitsUndef.forge.pullRequest!.checks![0]!.traits = undefined;
    const checkTraitsEmpty = createRichSnapshot();
    checkTraitsEmpty.forge.pullRequest!.checks![0]!.traits = [];
    expectMatchesJsonStringify(checkTraitsOmitted, checkTraitsUndef, "traits omitted vs undefined");
    expectMatchesJsonStringify(checkTraitsOmitted, checkTraitsEmpty, "traits omitted vs empty");
  });

  test("matches JSON.stringify for non-finite numbers and forgeSpecific edge values", () => {
    const base = createRichSnapshot();
    const withNaN = createRichSnapshot();
    withNaN.git.aheadOfOrigin = Number.NaN;
    const withNull = createRichSnapshot();
    withNull.git.aheadOfOrigin = null;
    expectMatchesJsonStringify(withNaN, withNull, "aheadOfOrigin NaN vs null");
    expect(sameWorkspaceGitRuntimeSnapshot(withNaN, withNull)).toBe(true);

    const prNumNaN = createRichSnapshot();
    prNumNaN.forge.pullRequest!.number = Number.NaN;
    const prNumInf = createRichSnapshot();
    prNumInf.forge.pullRequest!.number = Number.POSITIVE_INFINITY;
    const prNumUndef = createRichSnapshot();
    prNumUndef.forge.pullRequest!.number = undefined;
    expectMatchesJsonStringify(prNumNaN, prNumInf, "pr.number NaN vs Infinity");
    expectMatchesJsonStringify(prNumNaN, prNumUndef, "pr.number NaN vs undefined");

    const fsArrNull = createRichSnapshot();
    fsArrNull.forge.pullRequest!.forgeSpecific = { forge: "github", arr: [null, 1] };
    const fsArrUndef = createRichSnapshot();
    fsArrUndef.forge.pullRequest!.forgeSpecific = {
      forge: "github",
      arr: [undefined, 1],
    };
    expectMatchesJsonStringify(fsArrNull, fsArrUndef, "forgeSpecific array null vs undefined");
    expect(sameWorkspaceGitRuntimeSnapshot(fsArrNull, fsArrUndef)).toBe(true);
    expectMatchesJsonStringify(base, fsArrNull, "forgeSpecific different shape");
  });

  test("detects every single-field mutation across all nested branches", () => {
    const base = createRichSnapshot();

    const mutators: Array<[string, (s: WorkspaceGitRuntimeSnapshot) => void]> = [
      ["cwd", (s) => (s.cwd = "/other/repo")],
      ["git.isGit", (s) => (s.git.isGit = false)],
      ["git.repoRoot", (s) => (s.git.repoRoot = "/other")],
      ["git.mainRepoRoot", (s) => (s.git.mainRepoRoot = "/other")],
      ["git.currentBranch", (s) => (s.git.currentBranch = "main")],
      ["git.headSha", (s) => (s.git.headSha = "def9876543210")],
      ["git.headSha removed", (s) => delete s.git.headSha],
      ["git.remoteUrl", (s) => (s.git.remoteUrl = "git@github.com:org/other.git")],
      ["git.isPaseoOwnedWorktree", (s) => (s.git.isPaseoOwnedWorktree = false)],
      ["git.isDirty", (s) => (s.git.isDirty = false)],
      ["git.baseRef", (s) => (s.git.baseRef = "origin/develop")],
      ["git.baseRefExact", (s) => (s.git.baseRefExact = "refs/heads/main")],
      ["git.comparisonBaseRef", (s) => (s.git.comparisonBaseRef = "origin/develop")],
      ["git.defaultBaseRef", (s) => (s.git.defaultBaseRef = "origin/master")],
      ["git.baseRefBranch null", (s) => (s.git.baseRefBranch = null)],
      ["git.baseRefBranch.remote", (s) => (s.git.baseRefBranch!.remote = "upstream")],
      ["git.baseRefBranch.branch", (s) => (s.git.baseRefBranch!.branch = "develop")],
      ["git.baseRefBranch.isCurrent", (s) => (s.git.baseRefBranch!.isCurrent = true)],
      ["git.aheadBehind null", (s) => (s.git.aheadBehind = null)],
      ["git.aheadBehind.ahead", (s) => (s.git.aheadBehind!.ahead = 4)],
      ["git.aheadBehind.behind", (s) => (s.git.aheadBehind!.behind = 2)],
      ["git.upstreamRef", (s) => (s.git.upstreamRef = "origin/other")],
      ["git.aheadOfOrigin", (s) => (s.git.aheadOfOrigin = 3)],
      ["git.behindOfOrigin", (s) => (s.git.behindOfOrigin = 1)],
      ["git.upstreamState", (s) => (s.git.upstreamState = "gone")],
      ["git.hasRemote", (s) => (s.git.hasRemote = false)],
      ["git.pullRemote", (s) => (s.git.pullRemote = "upstream")],
      ["git.pushRemote", (s) => (s.git.pushRemote = "upstream")],
      ["git.firstPushRemote", (s) => (s.git.firstPushRemote = "upstream")],
      ["git.diffStat null", (s) => (s.git.diffStat = null)],
      ["git.diffStat.additions", (s) => (s.git.diffStat!.additions = 43)],
      ["git.diffStat.deletions", (s) => (s.git.diffStat!.deletions = 8)],
      ["forge.featuresEnabled", (s) => (s.forge.featuresEnabled = false)],
      ["forge.authState", (s) => (s.forge.authState = "unauthenticated")],
      ["forge.forge", (s) => (s.forge.forge = "gitlab")],
      ["forge.error null", (s) => (s.forge.error = null)],
      ["forge.error.message", (s) => (s.forge.error!.message = "other error")],
      ["forge.pullRequest null", (s) => (s.forge.pullRequest = null)],
      ["pr.number", (s) => (s.forge.pullRequest!.number = 124)],
      ["pr.repoOwner", (s) => (s.forge.pullRequest!.repoOwner = "other")],
      ["pr.repoName", (s) => (s.forge.pullRequest!.repoName = "other")],
      ["pr.projectPath", (s) => (s.forge.pullRequest!.projectPath = "other/repo")],
      ["pr.url", (s) => (s.forge.pullRequest!.url = "https://github.com/org/repo/pull/124")],
      ["pr.title", (s) => (s.forge.pullRequest!.title = "Updated title")],
      ["pr.state", (s) => (s.forge.pullRequest!.state = "MERGED")],
      ["pr.baseRefName", (s) => (s.forge.pullRequest!.baseRefName = "develop")],
      ["pr.headRefName", (s) => (s.forge.pullRequest!.headRefName = "feat/other")],
      ["pr.headSha", (s) => (s.forge.pullRequest!.headSha = "fff000")],
      ["pr.isMerged", (s) => (s.forge.pullRequest!.isMerged = true)],
      ["pr.isDraft", (s) => (s.forge.pullRequest!.isDraft = true)],
      ["pr.mergeable", (s) => (s.forge.pullRequest!.mergeable = "CONFLICTING")],
      ["pr.checksStatus", (s) => (s.forge.pullRequest!.checksStatus = "success")],
      ["pr.reviewDecision", (s) => (s.forge.pullRequest!.reviewDecision = "changes_requested")],
      ["pr.checks length", (s) => s.forge.pullRequest!.checks!.pop()],
      ["pr.checks[0].name", (s) => (s.forge.pullRequest!.checks![0]!.name = "other")],
      ["pr.checks[0].status", (s) => (s.forge.pullRequest!.checks![0]!.status = "failure")],
      [
        "pr.checks[0].url",
        (s) => (s.forge.pullRequest!.checks![0]!.url = "https://github.com/org/repo/runs/2"),
      ],
      ["pr.checks[0].workflow", (s) => (s.forge.pullRequest!.checks![0]!.workflow = "Release")],
      ["pr.checks[0].duration", (s) => (s.forge.pullRequest!.checks![0]!.duration = "2m 00s")],
      ["pr.checks[0].checkRunId", (s) => (s.forge.pullRequest!.checks![0]!.checkRunId = 1002)],
      [
        "pr.checks[0].workflowRunId",
        (s) => (s.forge.pullRequest!.checks![0]!.workflowRunId = 2002),
      ],
      ["pr.checks[0].traits element", (s) => (s.forge.pullRequest!.checks![0]!.traits![1] = "mac")],
      ["pr.checks[0].traits length", (s) => s.forge.pullRequest!.checks![0]!.traits!.push("fast")],
      ["pr.forgeSpecific removed", (s) => delete s.forge.pullRequest!.forgeSpecific],
      [
        "pr.forgeSpecific top-level field",
        (s) => (s.forge.pullRequest!.forgeSpecific!.mergeStateStatus = "BLOCKED"),
      ],
      [
        "pr.forgeSpecific nested object field",
        (s) =>
          ((
            s.forge.pullRequest!.forgeSpecific!.autoMergeRequest as Record<string, unknown>
          ).mergeMethod = "REBASE"),
      ],
      [
        "pr.forgeSpecific array element",
        (s) => ((s.forge.pullRequest!.forgeSpecific!.labels as string[])[0] = "bug"),
      ],
      ["pr.forgeSpecific extra key", (s) => (s.forge.pullRequest!.forgeSpecific!.extraFlag = true)],
      ["forgeWeb removed", (s) => delete s.forgeWeb],
      ["forgeWeb.host", (s) => (s.forgeWeb!.host = "gitlab.com")],
      ["forgeWeb.referenceRepository", (s) => (s.forgeWeb!.referenceRepository = "other/repo")],
    ];

    for (const [label, mutate] of mutators) {
      const mutated = createRichSnapshot();
      mutate(mutated);
      expect(sameWorkspaceGitRuntimeSnapshot(base, mutated), `should detect ${label}`).toBe(false);
      expectMatchesJsonStringify(base, mutated, label);
    }
  });
});
