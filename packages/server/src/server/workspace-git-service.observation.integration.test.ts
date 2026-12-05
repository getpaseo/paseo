import { FileObserverService } from "./file-observer/internal/service.js";
import { createLinuxBackend } from "./file-observer/internal/linux.js";
import { createObserverPaths } from "./file-observer/internal/paths.js";
import { writePaseoWorktreeMetadata } from "../utils/worktree-metadata.js";
import { flushGitCommandTrace } from "../utils/git-command-trace.js";
import {
  runGitCommand as runRealGitCommand,
  runWithGitCommandPriority,
  startGitCommandMetrics,
  stopGitCommandMetrics,
  waitForGitCommandMetricsIdle,
} from "../utils/run-git-command.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import {
  getCheckoutStatus as readCheckoutStatus,
  getPullRequestStatus as readPullRequestStatus,
  type CheckoutSnapshotFacts,
  type CheckoutStatusGit,
} from "../utils/checkout-git.js";
import { createGitHubService, GitHubCommandError } from "../services/github-service.js";
import { createFileObserver } from "./file-observer/index.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import { fetchWorkspaceGitRemote, type WorkspaceGitFetchResult } from "./workspace-git-fetch.js";
import type { FileChange, FileObserver, SubscribeToFileChanges } from "./file-observer/index.js";

function createLogger(): pino.Logger {
  return pino({ level: "warn" });
}

function createFacts(cwd: string): CheckoutSnapshotFacts {
  return {
    isGit: true,
    worktreeRoot: cwd,
    currentBranch: "main",
    remoteUrl: null,
    absoluteGitDir: path.join(cwd, ".git"),
    gitCommonDir: path.join(cwd, ".git"),
    paseoWorktree: { isPaseoOwnedWorktree: false },
    storedBaseRef: null,
    resolvedBaseRef: "main",
    mainRepoRoot: null,
    comparisonBaseRef: null,
    branchRemoteName: null,
    branchMergeRef: null,
    upstreamStatus: { state: "none" },
    pushTarget: null,
    pullRequestLookupTarget: { headRef: "main" },
  };
}

function createStatus(cwd: string): CheckoutStatusGit {
  return {
    isGit: true,
    repoRoot: cwd,
    mainRepoRoot: null,
    currentBranch: "main",
    isDirty: false,
    baseRef: "main",
    aheadBehind: { ahead: 0, behind: 0 },
    aheadOfOrigin: null,
    behindOfOrigin: null,
    hasRemote: false,
    remoteUrl: null,
    isPaseoOwnedWorktree: false,
  };
}

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
});

test.each([false, true])(
  "disposal waits for an admitted Git refresh after observation ends (unsubscribed: %s)",
  async (unsubscribeBeforeDisposal) => {
    const artifacts = path.resolve(".artifacts");
    mkdirSync(artifacts, { recursive: true });
    const root = realpathSync(mkdtempSync(path.join(artifacts, "git-refresh-shutdown-")));
    execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: path.join(root, "home"),
      deps: {
        getCheckoutStatus: async (...args) => {
          entered.resolve();
          await release.promise;
          return readCheckoutStatus(...args);
        },
      },
    });
    const subscription = service.registerWorkspace({ cwd: root }, () => {});
    try {
      await entered.promise;
      if (unsubscribeBeforeDisposal) subscription.unsubscribe();
      let disposed = false;
      const closing = service.dispose().then(() => {
        disposed = true;
        return undefined;
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(disposed).toBe(false);
      release.resolve();
      await closing;
      expect(disposed).toBe(true);
    } finally {
      release.resolve();
      subscription.unsubscribe();
      await service.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a fresh checkout read makes a newly initialized repository available to cached readers", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-checkout-init-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
  });
  cleanup.push(async () => {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  expect((await service.getSnapshot(repo, { includeForge: false })).git.isGit).toBe(false);
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });

  expect((await service.getCheckout(repo)).isGit).toBe(true);
  const repoRoot = await service.resolveRepoRoot(repo);
  expect(realpathSync.native(repoRoot)).toBe(realpathSync.native(repo));
}, 30_000);

test("a checkout read for reconciliation never scans the working tree", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-checkout-read-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
  });
  cleanup.push(async () => {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  startGitCommandMetrics();
  const checkout = await service.getCheckout(repo, { priority: "background" });
  const verbs = stopGitCommandMetrics().commands.map((command) => command.args[0]);

  expect(checkout).toMatchObject({ isGit: true, currentBranch: "main" });
  expect(verbs.length).toBeGreaterThan(0);
  expect(verbs.filter((verb) => ["status", "ls-files", "rev-list"].includes(verb))).toEqual([]);
}, 30_000);

test("recursive observation updates tracked state and prunes ignored storms", async () => {
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-git-observation-")));
  const repoDir = path.join(tempDir, "repo");
  const trackedPath = path.join(repoDir, "src", "tracked.txt");
  const ignoredDir = path.join(repoDir, "build");
  const remainingIgnoredDir = path.join(repoDir, "cache");
  const newlyTrackedPath = path.join(ignoredDir, "tracked.txt");
  mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  mkdirSync(path.dirname(trackedPath), { recursive: true });
  mkdirSync(ignoredDir, { recursive: true });
  mkdirSync(remainingIgnoredDir, { recursive: true });
  writeFileSync(trackedPath, "base\n");
  writeFileSync(newlyTrackedPath, "base\n");

  let activeWatcherCount = 0;
  const observer = createFileObserver();
  let watcherStartCount = 0;
  let onWorkingTreeIgnoreUpdated: (() => void) | null = null;
  const deliveredEvents: Array<{
    directory: string;
    events: FileChange[];
  }> = [];
  const subscribe: SubscribeToFileChanges = async (directory, callback, options) => {
    const subscription = await observer.subscribe(
      directory,
      (error, events) => {
        deliveredEvents.push({ directory, events });
        callback(error, events);
      },
      options,
    );
    activeWatcherCount += 1;
    watcherStartCount += 1;
    return {
      updateIgnore: async (paths) => {
        await subscription.updateIgnore(paths);
        if (directory === repoDir) {
          const onUpdated = onWorkingTreeIgnoreUpdated;
          onWorkingTreeIgnoreUpdated = null;
          onUpdated?.();
        }
      },
      unsubscribe: async () => {
        await subscription.unsubscribe();
        activeWatcherCount -= 1;
      },
    };
  };
  const fileObserver = {
    subscribe,
    getDiagnostics: () => observer.getDiagnostics(),
    close: () => observer.close(),
  };
  let observedPath = trackedPath;
  let observedRelativePath = "src/tracked.txt";
  const readObservedState = () => {
    const contents = readFileSync(observedPath, "utf8");
    const isDirty = contents !== "base\n";
    return {
      isDirty,
      additions: isDirty ? contents.trim().split("\n").length : 0,
    };
  };
  const getCheckoutSnapshotFacts = vi.fn(async (cwd: string) => createFacts(cwd));
  const getCheckoutStatus = vi.fn(async (cwd: string) => ({
    ...createStatus(cwd),
    isDirty: readObservedState().isDirty,
  }));
  const getCheckoutShortstat = vi.fn(async () => ({
    additions: readObservedState().additions,
    deletions: 0,
  }));
  const getCheckoutWorktreeState = vi.fn(async () => {
    const additions = readObservedState().additions;
    return { isDirty: true, diffStat: { additions, deletions: 0 } };
  });
  const getCheckoutDiff = vi.fn(async () => {
    const additions = readObservedState().additions;
    return {
      diff: "",
      structured: [
        { path: observedRelativePath, additions, deletions: 0, status: "modified" as const },
      ],
    };
  });
  let buildIgnored = true;
  const runGitCommand = vi.fn(async (args: string[]) => {
    if (args[0] === "rev-parse") {
      return {
        stdout: `${repoDir}\n`,
        stderr: "",
        truncated: false,
        exitCode: 0,
        signal: null,
      };
    }
    if (args[0] === "ls-files") {
      return {
        stdout: `${buildIgnored ? "build/\n" : ""}cache/\n`,
        stderr: "",
        truncated: false,
        exitCode: 0,
        signal: null,
      };
    }
    throw new Error(`Unexpected Git command: ${args.join(" ")}`);
  });
  const service = new WorkspaceGitServiceImpl({
    logger: createLogger(),
    paseoHome: path.join(tempDir, "paseo-home"),
    fileObserver,
    deps: {
      getCheckoutSnapshotFacts,
      getCheckoutStatus,
      getCheckoutShortstat,
      getCheckoutWorktreeState,
      getCheckoutDiff,
      runGitCommand,
    } as never,
  });
  const workspaceRuntimeStore = createWorkspaceRuntimeStore();
  service.onSnapshotUpdated((snapshot) => workspaceRuntimeStore.set(snapshot));

  const summaryListener = vi.fn();
  const diffListener = vi.fn();
  const summarySubscription = service.registerWorkspace({ cwd: repoDir }, summaryListener);
  const diffSubscription = await service.requestWorkingTreeWatch(repoDir, diffListener);

  cleanup.push(async () => {
    diffSubscription.unsubscribe();
    summarySubscription.unsubscribe();
    await service.dispose();
    expect(activeWatcherCount).toBe(0);
    rmSync(tempDir, { recursive: true, force: true });
  });

  await vi.waitFor(
    () => {
      expect(
        activeWatcherCount,
        JSON.stringify({
          observer: observer.getDiagnostics(),
          service: service.getMetrics(),
          deliveredEvents,
        }),
      ).toBe(2);
      expect(workspaceRuntimeStore.get(repoDir)).not.toBeNull();
      // The initial read, then the checkout read that follows watcher coverage.
      expect(getCheckoutSnapshotFacts).toHaveBeenCalledTimes(2);
      expect(service.getMetrics()).toMatchObject({
        workspaceObservationSetupInFlightCount: 0,
        workspaceRefreshInFlightCount: 0,
        workspaceRefreshQueuedCount: 0,
      });
    },
    { timeout: 5_000 },
  );

  writeFileSync(trackedPath, "base\n");
  await vi.waitFor(
    () => {
      const events = deliveredEvents.flatMap((batch) => batch.events);
      expect(events.map((event) => event.path)).toContain(trackedPath);
      expect(getCheckoutWorktreeState).toHaveBeenCalled();
      expect(service.getMetrics()).toMatchObject({
        workspaceRefreshInFlightCount: 0,
        workspaceRefreshQueuedCount: 0,
      });
    },
    { timeout: 5_000 },
  );

  getCheckoutSnapshotFacts.mockClear();
  getCheckoutStatus.mockClear();
  getCheckoutShortstat.mockClear();
  getCheckoutWorktreeState.mockClear();
  getCheckoutDiff.mockClear();
  diffListener.mockClear();
  runGitCommand.mockClear();
  deliveredEvents.length = 0;

  expect(runGitCommand).not.toHaveBeenCalled();
  expect(getCheckoutWorktreeState).not.toHaveBeenCalled();
  expect(getCheckoutDiff, JSON.stringify(deliveredEvents)).not.toHaveBeenCalled();
  expect(service.getMetrics().workspaceRefreshQueuedCount).toBe(0);

  for (let index = 0; index < 100; index += 1) {
    writeFileSync(path.join(ignoredDir, `artifact-${index}.txt`), `${index}\n`);
  }
  await new Promise((resolve) => setTimeout(resolve, 750));

  expect(runGitCommand).not.toHaveBeenCalled();
  expect(getCheckoutSnapshotFacts).not.toHaveBeenCalled();
  expect(getCheckoutStatus).not.toHaveBeenCalled();
  expect(getCheckoutShortstat).not.toHaveBeenCalled();
  expect(getCheckoutWorktreeState).not.toHaveBeenCalled();
  expect(getCheckoutDiff).not.toHaveBeenCalled();
  expect(service.getMetrics().workspaceRefreshQueuedCount).toBe(0);

  writeFileSync(trackedPath, "first\nsecond\n");
  await vi.waitFor(
    () => {
      expect(summaryListener).toHaveBeenLastCalledWith(
        expect.objectContaining({
          git: expect.objectContaining({
            isDirty: true,
            diffStat: { additions: 2, deletions: 0 },
          }),
        }),
      );
      expect(diffListener).toHaveBeenCalled();
      expect(service.getMetrics().workspaceRefreshQueuedCount).toBe(0);
    },
    { timeout: 5_000 },
  );

  writeFileSync(trackedPath, "first\nsecond\nthird\n");
  await vi.waitFor(
    () => {
      expect(summaryListener).toHaveBeenLastCalledWith(
        expect.objectContaining({
          git: expect.objectContaining({
            diffStat: { additions: 3, deletions: 0 },
          }),
        }),
      );
      expect(diffListener).toHaveBeenCalled();
      expect(service.getMetrics()).toMatchObject({
        workspaceRefreshInFlightCount: 0,
        workspaceRefreshQueuedCount: 0,
      });
    },
    { timeout: 5_000 },
  );

  expect(getCheckoutSnapshotFacts).not.toHaveBeenCalled();
  expect(getCheckoutStatus).not.toHaveBeenCalled();

  buildIgnored = false;
  observedPath = newlyTrackedPath;
  observedRelativePath = "build/tracked.txt";
  let editedDuringIgnoreUpdate = false;
  onWorkingTreeIgnoreUpdated = () => {
    editedDuringIgnoreUpdate = true;
    writeFileSync(newlyTrackedPath, "first\nsecond\n");
  };
  writeFileSync(path.join(repoDir, ".gitignore"), "cache/\n");
  await vi.waitFor(
    () => {
      expect(editedDuringIgnoreUpdate).toBe(true);
      expect(watcherStartCount).toBe(2);
      expect(activeWatcherCount).toBe(2);
      expect(summaryListener).toHaveBeenLastCalledWith(
        expect.objectContaining({
          git: expect.objectContaining({
            isDirty: true,
            diffStat: { additions: 2, deletions: 0 },
          }),
        }),
      );
      expect(diffListener).toHaveBeenCalled();
      expect(service.getMetrics()).toMatchObject({
        workspaceRefreshInFlightCount: 0,
        workspaceRefreshQueuedCount: 0,
      });
    },
    { timeout: 8_000 },
  );

  getCheckoutSnapshotFacts.mockClear();
  getCheckoutStatus.mockClear();
  getCheckoutShortstat.mockClear();
  getCheckoutWorktreeState.mockClear();
  getCheckoutDiff.mockClear();
  diffListener.mockClear();
  runGitCommand.mockClear();
  summaryListener.mockClear();
  diffListener.mockClear();

  writeFileSync(newlyTrackedPath, "first\nsecond\nthird\nfourth\n");
  await vi.waitFor(
    () => {
      expect(summaryListener).toHaveBeenLastCalledWith(
        expect.objectContaining({
          git: expect.objectContaining({
            isDirty: true,
            diffStat: { additions: 4, deletions: 0 },
          }),
        }),
      );
      expect(diffListener).toHaveBeenCalled();
      expect(service.getMetrics()).toMatchObject({
        workspaceRefreshInFlightCount: 0,
        workspaceRefreshQueuedCount: 0,
      });
    },
    { timeout: 5_000 },
  );

  getCheckoutSnapshotFacts.mockClear();
  getCheckoutStatus.mockClear();
  getCheckoutShortstat.mockClear();
  getCheckoutWorktreeState.mockClear();
  getCheckoutDiff.mockClear();
  diffListener.mockClear();
  runGitCommand.mockClear();

  for (let index = 0; index < 100; index += 1) {
    writeFileSync(path.join(remainingIgnoredDir, `artifact-${index}.txt`), `${index}\n`);
  }
  await new Promise((resolve) => setTimeout(resolve, 750));

  expect(runGitCommand).not.toHaveBeenCalled();
  expect(getCheckoutSnapshotFacts).not.toHaveBeenCalled();
  expect(getCheckoutStatus).not.toHaveBeenCalled();
  expect(getCheckoutShortstat).not.toHaveBeenCalled();
  expect(getCheckoutWorktreeState).not.toHaveBeenCalled();
  expect(getCheckoutDiff).not.toHaveBeenCalled();
  expect(service.getMetrics().workspaceRefreshQueuedCount).toBe(0);
}, 30_000);

test("a late Git-ignored tree is pruned while tracked changes still notify consumers", async () => {
  const tempDir = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-real-ignore-")));
  const repoDir = path.join(tempDir, "repo");
  mkdirSync(repoDir);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n");
  const trackedPath = path.join(repoDir, "tracked.txt");
  writeFileSync(trackedPath, "before\n");
  git("add", ".gitignore", "tracked.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "fixture");

  const observer = createFileObserver();
  const ignoredDir = path.join(repoDir, "node_modules");
  const completedIgnoreUpdates: string[][] = [];
  let notifications = 0;
  let expectTrackedEdit = false;
  let trackedBatchReachedConsumer = false;
  // Observe the real subscription without replacing Git, filesystem, or watcher behavior.
  const fileObserver: FileObserver = {
    subscribe: async (directory, callback, options) => {
      const realSubscription = await observer.subscribe(
        directory,
        (error, events) => {
          const includesTrackedEdit =
            expectTrackedEdit && events.some((e) => e.path === trackedPath);
          const before = notifications;
          callback(error, events);
          if (includesTrackedEdit && notifications > before) trackedBatchReachedConsumer = true;
        },
        options,
      );
      return {
        updateIgnore: async (paths) => {
          await realSubscription.updateIgnore(paths);
          completedIgnoreUpdates.push([...paths]);
        },
        unsubscribe: () => realSubscription.unsubscribe(),
      };
    },
    getDiagnostics: () => observer.getDiagnostics(),
    close: () => observer.close(),
  };
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(tempDir, "home"),
    fileObserver,
  });
  let subscription: Awaited<ReturnType<typeof service.requestWorkingTreeWatch>> | undefined;
  try {
    subscription = await service.requestWorkingTreeWatch(repoDir, () => {
      notifications += 1;
    });
    for (let index = 0; index < 20; index += 1) {
      const directory = path.join(ignoredDir, `dependency-${index}`);
      mkdirSync(directory, { recursive: true });
      writeFileSync(path.join(directory, "index.js"), "first");
    }
    expect(git("ls-files", "-o", "-i", "--directory", "--exclude-standard")).toBe("node_modules/");
    await expect
      .poll(() => completedIgnoreUpdates.some((paths) => paths.includes(ignoredDir)), {
        timeout: 5_000,
      })
      .toBe(true);

    const atIgnoreBoundary = observer.getDiagnostics();
    for (let index = 0; index < 20; index += 1) {
      writeFileSync(path.join(ignoredDir, `dependency-${index}`, "second.js"), "second");
    }
    expectTrackedEdit = true;
    writeFileSync(trackedPath, "after\n");
    await expect.poll(() => trackedBatchReachedConsumer, { timeout: 5_000 }).toBe(true);
    const afterTrackedEdit = observer.getDiagnostics();
    expect(afterTrackedEdit.nativeHandleCount).toBe(atIgnoreBoundary.nativeHandleCount);
    expect(afterTrackedEdit.nativeTrackedFileCount).toBe(atIgnoreBoundary.nativeTrackedFileCount);
    expect(
      afterTrackedEdit.nativeClassificationCount - atIgnoreBoundary.nativeClassificationCount,
    ).toBeLessThanOrEqual(1);
  } finally {
    subscription?.unsubscribe();
    await service.dispose();
    await observer.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}, 15_000);

test("Git refresh, command tracing and 10,000 ignored alias events do no synchronous IO", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { fileURLToPath } = await import("node:url");
  const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const source = `
    import assert from 'node:assert/strict';
    import { write } from 'node:fs';
    import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { setImmediate as tick } from 'node:timers/promises';
    import { createHook } from 'node:async_hooks';
    import pino from 'pino';
    import { WorkspaceGitServiceImpl } from './packages/server/src/server/workspace-git-service.ts';
    import { runGitCommand } from './packages/server/src/utils/run-git-command.ts';
    import { writePaseoWorktreeMetadata } from './packages/server/src/utils/worktree-metadata.ts';
    const root = await mkdtemp(join(tmpdir(), 'git-async-contract-'));
    const home = join(root, 'home');
    const repo = join(root, 'repo');
    const worktree = join(home, 'worktrees', 'project', 'topic');
    const alias = join(root, 'alias');
    const logger = pino({ level: 'trace' }, { write() {} });
    // Async descriptor writes avoid Windows stderr's synchronous stream API.
    const marker = (label) => new Promise((resolve, reject) => {
      write(2, label + '\\n', (error) => error ? reject(error) : resolve());
    });
    let callback;
    let notifications = 0;
    const service = new WorkspaceGitServiceImpl({ logger, paseoHome: home, deps: {
      subscribe: async (_root, onChange) => {
        callback = onChange;
        return { updateIgnore: async () => {}, unsubscribe: async () => {} };
      }
    } });
    try {
      await mkdir(repo);
      await runGitCommand(['init', '-b', 'main'], { cwd: repo });
      await runGitCommand(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'base'], { cwd: repo });
      await mkdir(join(home, 'worktrees', 'project'), { recursive: true });
      await runGitCommand(['worktree', 'add', '-b', 'topic', worktree], { cwd: repo });
      await writePaseoWorktreeMetadata(worktree, { baseRefName: 'main' });
      await writeFile(join(worktree, '.gitignore'), 'ignored/\\n');
      await mkdir(join(worktree, 'ignored'));
      await writeFile(join(worktree, 'ignored', 'noise'), 'noise');
      await symlink(worktree, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const subscription = await service.requestWorkingTreeWatch(alias, () => { notifications++; });
      // The observer hashes and coalesces paths in a Map before delivery. Reuse
      // two prepared strings instead of constructing 10,000 equal-valued strings.
      const noisePaths = [join(worktree, 'ignored', 'noise'), join(alias, 'ignored', 'noise')];
      const events = Array.from({ length: process.env.GIT_IO_TRACE ? 2 : 10000 }, (_, i) => ({ type: 'update', path: noisePaths[i % 2] }));
      let fsCalls = 0;
      const hook = createHook({ init(_id, type) { if (type.startsWith('FSREQ')) fsCalls++; } });
      // Collect repository setup and event-fixture garbage before measuring
      // the cold filter. Allocations made by the filter still count.
      global.gc();
      await tick();
      await marker('FILTER_START');
      // Schedule the control only after marker IO settles, so it cannot run
      // and allocate garbage before the cold filter starts. No await may
      // separate this scheduling from the synchronous measurement.
      const threadCpuUsage = Reflect.get(process, 'threadCpuUsage');
      let unrelatedWorkStarted = false;
      const unrelatedWork = tick().then(() => {
        unrelatedWorkStarted = true;
        const started = threadCpuUsage();
        while (true) {
          const cpu = threadCpuUsage(started);
          if (cpu.user + cpu.system >= 80000) break;
        }
      });
      assert.equal(unrelatedWorkStarted, false, 'control work must not contaminate the cold filter');
      hook.enable();
      let blockingMs;
      let elapsedMs;
      let cpu;
      try {
        // This callback is synchronous: measure its own span, without waiting
        // for marker IO, loader messages or other event-loop callbacks.
        const startedAt = performance.now();
        const startedCpu = threadCpuUsage();
        callback(null, events);
        cpu = threadCpuUsage(startedCpu);
        // Cap coarse Windows CPU accounting by elapsed time; exclude descheduling.
        elapsedMs = performance.now() - startedAt;
        blockingMs = Math.min(elapsedMs, (cpu.user + cpu.system) / 1000);
      } finally {
        hook.disable();
        await marker('FILTER_END');
      }
      await unrelatedWork;
      assert.equal(unrelatedWorkStarted, true, 'control work must run outside the filter span');
      assert.equal(fsCalls, 0, "filesystem calls");
      assert.equal(notifications, 0, "ignored event notification");
      assert.ok(blockingMs < 20, 'blocking filter work: ' + JSON.stringify({ blockingMs, elapsedMs, cpu }));
      console.log(JSON.stringify({ blockingMs, fsCalls }));
      // Alias identity remains useful after deletion: no per-event realpath can recover this file.
      callback(null, [{ type: 'delete', path: join(worktree, 'tracked.txt') }]);
      assert.equal(notifications, 1);
      await marker('REFRESH_START');
      const snapshot = await service.getSnapshot(worktree);
      assert.equal(snapshot.git.isGit, true);
      assert.equal(snapshot.git.isPaseoOwnedWorktree, true);
      await runGitCommand(['status', '--porcelain'], { cwd: alias, logger });
      await marker('REFRESH_END');
      subscription.unsubscribe();
    } finally {
      await service.dispose();
      await rm(root, { recursive: true, force: true });
    }
  `;
  for (const tracing of [false, true]) {
    const { stdout, stderr } = await promisify(execFile)(
      process.execPath,
      [
        "--expose-gc",
        "--import",
        "tsx",
        ...(tracing ? ["--trace-sync-io"] : []),
        "--input-type=module",
        "--eval",
        source,
      ],
      {
        cwd: repositoryRoot,
        env: { ...process.env, GIT_IO_TRACE: tracing ? "1" : "" },
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
      },
    ).catch((error) => {
      throw new Error(String(error.stderr).replaceAll(/at .*/g, "[child stack omitted]"));
    });
    for (const phase of ["FILTER", "REFRESH"]) {
      const output = stderr.split(`${phase}_START\n`)[1]?.split(`${phase}_END\n`)[0];
      expect(output, `${phase}: synchronous filesystem IO`).toBe("");
    }
    const measurement = JSON.parse(stdout.trim().split("\n")[0]);
    console.info("Git filter budget", { tracing, ...measurement });
    expect(measurement).toMatchObject({ fsCalls: 0 });
  }
}, 60_000);

test("Git event identity preserves Windows namespace, case and subtree boundaries", async () => {
  const { GitObservationPaths } = await import("./git-observation-paths.js");
  const paths = await GitObservationPaths.create("C:\\paseo-observation-contract");
  const accept = paths.createEventFilter(["C:\\paseo-observation-contract\\Build"]);
  expect(paths.relative("\\\\?\\C:\\PASEO-OBSERVATION-CONTRACT\\refs\\heads\\MixedCase")).toBe(
    "refs/heads/MixedCase",
  );
  expect(accept("\\\\?\\C:\\paseo-observation-contract\\build\\noise")).toBe(false);
  expect(accept("C:\\paseo-observation-contract\\BuildSibling\\file")).toBe(true);
});

test("concurrent alias requests establish one working-tree subscription", async () => {
  const { symlink } = await import("node:fs/promises");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "git-observation-concurrent-")));
  const repo = path.join(root, "repo");
  const alias = path.join(root, "alias");
  execFileSync("git", ["init", "-b", "main", repo], { stdio: "pipe" });
  await symlink(repo, alias, process.platform === "win32" ? "junction" : "dir");
  let subscriptions = 0;
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: {
      subscribe: async () => {
        subscriptions++;
        return { updateIgnore: async () => {}, unsubscribe: async () => {} };
      },
    },
  });
  try {
    const watches = await Promise.all([
      service.requestWorkingTreeWatch(repo, () => {}),
      service.requestWorkingTreeWatch(alias, () => {}),
    ]);
    expect(subscriptions).toBe(1);
    for (const watch of watches) watch.unsubscribe();
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Git event identity retains a symlink's literal target before canonicalizing its parent", async () => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const { GitObservationPaths } = await import("./git-observation-paths.js");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "git-observation-literal-target-")));
  const repository = path.join(root, "repository");
  const parentAlias = path.join(root, "parent-alias");
  const workspaceAlias = path.join(root, "workspace-alias");
  const literalTarget = path.join(parentAlias, "repository");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  try {
    await mkdir(repository);
    await symlink(root, parentAlias, linkType);
    await symlink(literalTarget, workspaceAlias, linkType);
    const paths = await GitObservationPaths.create(workspaceAlias);
    const accept = paths.createEventFilter([path.join(workspaceAlias, "ignored")]);
    for (const spelling of [workspaceAlias, literalTarget, repository]) {
      expect(paths.relative(path.join(spelling, "deleted.txt"))).toBe("deleted.txt");
      expect(accept(path.join(spelling, "ignored", "deleted.txt"))).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "missing folders stop degraded Git polling and explicit refreshes, then recover",
  async () => {
    const artifacts = path.resolve(".artifacts");
    mkdirSync(artifacts, { recursive: true });
    const root = mkdtempSync(path.join(artifacts, "workspace-git-missing-"));
    const cwd = path.join(root, "repo");
    const initializeRepo = (branch: string) => {
      mkdirSync(cwd);
      execFileSync("git", ["init", "-b", branch], { cwd, stdio: "pipe" });
      writeFileSync(path.join(cwd, "README.md"), "fixture\n");
      execFileSync("git", ["add", "."], { cwd, stdio: "pipe" });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-m",
          "fixture",
        ],
        { cwd, stdio: "pipe" },
      );
    };
    initializeRepo("main");
    // Exceed the real Linux observer's directory limit to enter degraded polling.
    // No watcher errors or Git responses are injected.
    for (let index = 0; index < 5100; index++) {
      mkdirSync(path.join(cwd, `generated-${index}`));
    }
    const trace = path.join(root, "git.jsonl");
    writeFileSync(trace, "");
    const previousTrace = process.env.PASEO_GIT_TRACE_FILE;
    process.env.PASEO_GIT_TRACE_FILE = trace;
    let degraded = false;
    let suspended = false;
    const logger = pino(
      { level: "warn" },
      {
        write(line) {
          const message = JSON.parse(line).msg;
          if (message === "Failed to start working tree watcher; using degraded polling")
            degraded = true;
          if (
            message ===
            "Workspace folder no longer exists; suspended git observation until it is back"
          )
            suspended = true;
        },
      },
    );
    const service = new WorkspaceGitServiceImpl({ logger, paseoHome: path.join(root, "home") });
    const subscription = service.registerWorkspace({ cwd }, () => {});
    const commandCount = async () => {
      await flushGitCommandTrace();
      return readFileSync(trace, "utf8").trim().split("\n").filter(Boolean).length;
    };
    try {
      await expect
        .poll(
          () => {
            const metrics = service.getMetrics();
            // Metadata observation writes a canary after the working tree degrades.
            return (
              degraded &&
              metrics.workspaceRefreshInFlightCount === 0 &&
              metrics.workspaceObservationSetupInFlightCount === 0
            );
          },
          { timeout: 15_000 },
        )
        .toBe(true);
      rmSync(cwd, { recursive: true, force: true });
      await expect.poll(() => suspended, { timeout: 15_000 }).toBe(true);
      await expect.poll(() => service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
      const commandsWhileMissing = await commandCount();
      await service.getSnapshot(cwd, {
        force: true,
        includeForge: false,
        reason: "refresh-button",
      });
      await service.refresh(cwd);
      expect(await commandCount()).toBe(commandsWhileMissing);
      await new Promise((resolve) => setTimeout(resolve, 16_000));
      expect(await commandCount()).toBe(commandsWhileMissing);

      initializeRepo("restored");
      const snapshot = await service.getSnapshot(cwd, {
        force: true,
        includeForge: false,
        reason: "refresh-button",
      });
      expect(snapshot.git).toMatchObject({ isGit: true, currentBranch: "restored" });
      await expect
        .poll(() => service.getMetrics(), { timeout: 15_000 })
        .toMatchObject({
          repositoryWorkspaceLinkCount: 1,
          workspaceObservationSetupInFlightCount: 0,
        });
    } finally {
      subscription.unsubscribe();
      await service.dispose();
      // The diagnostic sink outlives Git commands and owns writes into this fixture.
      await flushGitCommandTrace();
      if (previousTrace === undefined) delete process.env.PASEO_GIT_TRACE_FILE;
      else process.env.PASEO_GIT_TRACE_FILE = previousTrace;
      rmSync(root, { recursive: true, force: true });
    }
  },
  60_000,
);

test("observation-driven refreshes run their Git work in the background lane", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-git-priority-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
  });
  const heads: Array<string | null> = [];
  const subscription = service.registerWorkspace({ cwd: repo }, (snapshot) => {
    heads.push(snapshot.git.currentBranch);
  });
  cleanup.push(async () => {
    subscription.unsubscribe();
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  // Registration, observation setup and the first refresh settle before the
  // measured change.
  startGitCommandMetrics();
  await service.getSnapshot(repo, { includeForge: false });
  await waitForGitCommandMetricsIdle({ quietMs: 500, timeoutMs: 10_000 });
  stopGitCommandMetrics();

  startGitCommandMetrics();
  const deliveredBefore = heads.length;
  git("switch", "-c", "feature");
  await expect.poll(() => heads.slice(deliveredBefore), { timeout: 10_000 }).toContain("feature");
  await waitForGitCommandMetricsIdle({ quietMs: 300, timeoutMs: 10_000 });
  const observed = stopGitCommandMetrics().submissions;
  expect(observed.length).toBeGreaterThan(0);
  expect(new Set(observed.map((command) => command.priority))).toEqual(new Set(["background"]));

  startGitCommandMetrics();
  await service.getSnapshot(repo, { force: true, reason: "test-demand", includeForge: false });
  await service.getCheckout(repo, { priority: "background" });
  await waitForGitCommandMetricsIdle({ quietMs: 0, timeoutMs: 10_000 });
  const demand = stopGitCommandMetrics().submissions;
  const checkoutStart = demand.findIndex((command) => command.priority === "background");
  expect(checkoutStart).toBeGreaterThan(0);
  expect(new Set(demand.slice(0, checkoutStart).map((command) => command.priority))).toEqual(
    new Set(["normal"]),
  );
  expect(new Set(demand.slice(checkoutStart).map((command) => command.priority))).toEqual(
    new Set(["background"]),
  );

  startGitCommandMetrics();
  await runWithGitCommandPriority("high", () =>
    service.getSnapshot(repo, { force: true, reason: "test-user-action", includeForge: false }),
  );
  await waitForGitCommandMetricsIdle({ quietMs: 0, timeoutMs: 10_000 });
  const userAction = stopGitCommandMetrics().submissions;
  expect(userAction.length).toBeGreaterThan(0);
  expect(new Set(userAction.map((command) => command.priority))).toEqual(new Set(["high"]));
}, 30_000);

test("an edit made before the working-tree watcher starts still reaches the cached snapshot", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-git-coverage-gap-")));
  const repo = path.join(root, "repo");
  const trackedPath = path.join(repo, "src", "tracked.txt");
  mkdirSync(path.dirname(trackedPath), { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(trackedPath, "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const observer = createFileObserver();
  const workingTreeWatchGate = Promise.withResolvers<void>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: {
      subscribe: async (directory, callback, options) => {
        if (directory === repo) await workingTreeWatchGate.promise;
        return observer.subscribe(directory, callback, options);
      },
    },
  });
  const subscription = service.registerWorkspace({ cwd: repo }, () => {});
  cleanup.push(async () => {
    workingTreeWatchGate.resolve();
    subscription.unsubscribe();
    await service.dispose();
    await observer.close();
    rmSync(root, { recursive: true, force: true });
  });

  expect((await service.getSnapshot(repo, { includeForge: false })).git.isDirty).toBe(false);
  writeFileSync(trackedPath, "edited before the watcher started\n");
  workingTreeWatchGate.resolve();

  await expect
    .poll(async () => (await service.getSnapshot(repo, { includeForge: false })).git.isDirty, {
      timeout: 10_000,
    })
    .toBe(true);
}, 30_000);

test("default branch ref follows a rename before the Git metadata watcher starts", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-git-metadata-gap-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      stdio: "pipe",
    });
  }
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const observer = createFileObserver();
  const metadataWatchGate = Promise.withResolvers<void>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: {
      now: () => new Date(0),
      subscribe: async (directory, callback, options) => {
        if (directory !== repo) await metadataWatchGate.promise;
        return observer.subscribe(directory, callback, options);
      },
    },
  });
  const subscription = service.registerWorkspace({ cwd: repo }, () => {});
  cleanup.push(async () => {
    metadataWatchGate.resolve();
    subscription.unsubscribe();
    await service.dispose();
    await observer.close();
    rmSync(root, { recursive: true, force: true });
  });

  expect((await service.getSnapshot(repo, { includeForge: false })).git.currentBranch).toBe("main");
  expect((await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef).toBe(
    "refs/heads/main",
  );
  git("branch", "-m", "trunk");
  expect((await readCheckoutStatus(repo)).defaultBranchRef).toBe("refs/heads/trunk");
  metadataWatchGate.resolve();

  await expect
    .poll(
      async () => (await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef,
      { timeout: 10_000 },
    )
    .toBe("refs/heads/trunk");
}, 30_000);

function createCheckoutWithOrigin(origin: string): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-forge-web-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  git("remote", "add", "origin", origin);
  cleanup.push(async () =>
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }),
  );
  return repo;
}

// The GitHub adapter runs for real; only the `gh` binary it spawns is scripted.
function createGitHubWithRepositoryView(repositoryView: object) {
  return createGitHubService({
    resolveGhPath: async () => "gh",
    resolveRepoHost: async () => null,
    runner: async (args) => {
      if (args[0] === "repo" && args[1] === "view") {
        return { stdout: JSON.stringify(repositoryView), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    },
  });
}

async function snapshotOf(
  repo: string,
  deps: ConstructorParameters<typeof WorkspaceGitServiceImpl>[0]["deps"],
) {
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps,
  });
  cleanup.push(() => service.dispose());
  return {
    service,
    snapshot: await service.getSnapshot(repo, { force: true, reason: "forge-web-test" }),
  };
}

async function expectForgeWebEventually(
  service: WorkspaceGitServiceImpl,
  repo: string,
  expected: { host: string; referenceRepository?: string },
) {
  await expect
    .poll(async () => (await service.getSnapshot(repo, { includeForge: false })).forgeWeb, {
      timeout: 10_000,
    })
    .toEqual(expected);
}

test("an SSH config alias remote publishes the web host the alias resolves to", async () => {
  const repo = createCheckoutWithOrigin("git@github.com-work:acme/repo.git");

  const { snapshot } = await snapshotOf(repo, {
    resolveSshHostname: async (host) => (host === "github.com-work" ? "github.com" : null),
    forgeOverrides: { github: createGitHubWithRepositoryView({}) },
  });

  expect(snapshot.forgeWeb).toEqual({ host: "github.com" });
});

test("a cloud SSH host publishes the forge's web host", async () => {
  const repo = createCheckoutWithOrigin("ssh://git@ssh.github.com/acme/repo.git");

  const { snapshot } = await snapshotOf(repo, {
    forgeOverrides: { github: createGitHubWithRepositoryView({}) },
  });

  expect(snapshot.forgeWeb).toEqual({ host: "github.com" });
});

test("a fork checkout publishes its parent as the repository that owns issue and pull request numbers", async () => {
  const repo = createCheckoutWithOrigin("git@github.com:fork-owner/repo.git");

  const { service, snapshot } = await snapshotOf(repo, {
    forgeOverrides: {
      github: createGitHubWithRepositoryView({
        owner: { login: "fork-owner" },
        name: "repo",
        parent: { owner: { login: "main-owner" }, name: "repo" },
      }),
    },
  });

  // The host is available with the first snapshot; the parent follows in a background update.
  expect(snapshot.forgeWeb).toEqual({ host: "github.com" });
  await expectForgeWebEventually(service, repo, {
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });
});

test("a plain remote publishes no separate reference repository", async () => {
  const repo = createCheckoutWithOrigin("https://github.com/acme/repo.git");

  const { service, snapshot } = await snapshotOf(repo, {
    forgeOverrides: {
      github: createGitHubWithRepositoryView({ owner: { login: "acme" }, name: "repo" }),
    },
  });

  expect(snapshot.forgeWeb).toEqual({ host: "github.com" });
  await expectForgeWebEventually(service, repo, { host: "github.com" });
});

test("a remote on no forge publishes no web location", async () => {
  const repo = createCheckoutWithOrigin("git@bitbucket.org:acme/repo.git");

  const { snapshot } = await snapshotOf(repo, { resolveSshHostname: async () => null });

  expect(snapshot.forgeWeb).toBeUndefined();
});

test("changing the origin remote publishes the new remote's web location, not the previous one", async () => {
  const repo = createCheckoutWithOrigin("git@github.com:fork-owner/repo.git");
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps: {
      resolveSshHostname: async (host) => (host === "github.com-work" ? "github.com" : null),
      forgeOverrides: {
        github: createGitHubService({
          resolveGhPath: async () => "gh",
          resolveRepoHost: async () => null,
          runner: async (args) => {
            if (args[0] === "repo" && args[1] === "view") {
              const isFork = args[2] === "fork-owner/repo";
              return {
                stdout: JSON.stringify(
                  isFork
                    ? {
                        owner: { login: "fork-owner" },
                        name: "repo",
                        parent: { owner: { login: "main-owner" }, name: "repo" },
                      }
                    : { owner: { login: "acme" }, name: "other" },
                ),
                stderr: "",
              };
            }
            return { stdout: "", stderr: "" };
          },
        }),
      },
    },
  });
  cleanup.push(() => service.dispose());
  const before = await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
  await expectForgeWebEventually(service, repo, {
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });

  execFileSync("git", ["remote", "set-url", "origin", "git@github.com-work:acme/other.git"], {
    cwd: repo,
  });
  // The refresh a `.git/config` change schedules does not ask for forge data.
  const after = await service.getSnapshot(repo, {
    force: true,
    includeForge: false,
    reason: "forge-web-test",
  });

  expect(after.git.remoteUrl).toBe("git@github.com-work:acme/other.git");
  expect(after.forgeWeb).toEqual({ host: "github.com" });
  expect(before.forgeWeb).toEqual({ host: "github.com" });
}, 30_000);

test("a failed parent lookup is retried by the pull request status poll, keeping the host an SSH alias resolves to", async () => {
  const repo = createCheckoutWithOrigin("git@github.com-work:fork-owner/repo.git");
  let nowMs = Date.parse("2026-01-01T00:00:00Z");
  let ghAnswers = false;
  let lookups = 0;
  let pollStatus: ((status: null) => void) | undefined;
  const github = createGitHubService({
    resolveGhPath: async () => "gh",
    resolveRepoHost: async () => null,
    runner: async (args) => {
      // The reference lookup names the origin repository; the PR status load asks for the cwd repo.
      if (args[0] === "repo" && args[1] === "view" && args[2] === "fork-owner/repo") {
        lookups += 1;
        if (!ghAnswers) {
          throw new GitHubCommandError({
            args,
            cwd: repo,
            exitCode: 1,
            stderr: "error connecting to api.github.com",
          });
        }
        return {
          stdout: JSON.stringify({
            owner: { login: "fork-owner" },
            name: "repo",
            parent: { owner: { login: "main-owner" }, name: "repo" },
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    },
  });
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps: {
      now: () => new Date(nowMs),
      // Observing the workspace starts a background fetch of origin. A real one would run ssh
      // against the alias host in the checkout, and can outlive disposal and hold the folder.
      runGitFetch: async () => ({ changes: [], error: null }),
      resolveSshHostname: async (host) => (host === "github.com-work" ? "github.com" : null),
      forgeOverrides: {
        // The adapter is real; only the poll is driven by the test instead of a timer.
        github: Object.assign(Object.create(github), {
          retainCurrentPullRequestStatusPoll: (options: { onStatus?: (status: null) => void }) => {
            pollStatus = options.onStatus;
            return { unsubscribe: () => {} };
          },
        }),
      },
    },
  });
  const subscription = service.registerWorkspace({ cwd: repo }, () => {});
  cleanup.push(async () => {
    subscription.unsubscribe();
    await service.dispose();
  });

  const failed = await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
  expect(failed.forgeWeb).toEqual({ host: "github.com" });
  await expect.poll(() => pollStatus, { timeout: 10_000 }).toBeDefined();
  await expect.poll(() => lookups, { timeout: 10_000 }).toBe(1);
  // Let the failed lookup record its retry time before advancing the clock.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  ghAnswers = true;
  nowMs += 61_000;
  pollStatus?.(null);

  await expectForgeWebEventually(service, repo, {
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });
  const forced = await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
  expect(forced.forgeWeb).toEqual({ host: "github.com", referenceRepository: "main-owner/repo" });
}, 30_000);

test("a successful parent lookup is reused across forced refreshes of the same remote", async () => {
  const repo = createCheckoutWithOrigin("git@github.com:fork-owner/repo.git");
  let repositoryViews = 0;
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps: {
      forgeOverrides: {
        github: createGitHubService({
          resolveGhPath: async () => "gh",
          resolveRepoHost: async () => null,
          runner: async (args) => {
            if (args[0] === "repo" && args[1] === "view") {
              // The parent lookup is the one that names the origin repository.
              if (args[2] === "fork-owner/repo") repositoryViews += 1;
              return {
                stdout: JSON.stringify({
                  owner: { login: "fork-owner" },
                  name: "repo",
                  parent: { owner: { login: "main-owner" }, name: "repo" },
                }),
                stderr: "",
              };
            }
            return { stdout: "", stderr: "" };
          },
        }),
      },
    },
  });
  cleanup.push(() => service.dispose());

  await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
  await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });

  await expectForgeWebEventually(service, repo, {
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });
  expect(repositoryViews).toBe(1);
});

test("a fork checked out at a detached HEAD still publishes its parent", async () => {
  const repo = createCheckoutWithOrigin("git@github.com:fork-owner/repo.git");
  execFileSync("git", ["checkout", "--detach"], { cwd: repo, stdio: "pipe" });

  const { service, snapshot } = await snapshotOf(repo, {
    forgeOverrides: {
      github: createGitHubWithRepositoryView({
        owner: { login: "fork-owner" },
        name: "repo",
        parent: { owner: { login: "main-owner" }, name: "repo" },
      }),
    },
  });

  expect(snapshot.forgeWeb).toEqual({ host: "github.com" });
  await expectForgeWebEventually(service, repo, {
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });
});

test("a parent lookup that finishes during a refresh keeps its answer", async () => {
  const repo = createCheckoutWithOrigin("git@github.com:fork-owner/repo.git");
  const lookupStarted = Promise.withResolvers<void>();
  const releaseLookup = Promise.withResolvers<void>();
  const statusLoadStarted = Promise.withResolvers<void>();
  const releaseStatusLoad = Promise.withResolvers<void>();
  let holdNextStatusLoad = false;
  let repositoryViews = 0;
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps: {
      getPullRequestStatus: async (...args) => {
        if (holdNextStatusLoad) {
          holdNextStatusLoad = false;
          statusLoadStarted.resolve();
          await releaseStatusLoad.promise;
        }
        return readPullRequestStatus(...args);
      },
      forgeOverrides: {
        github: createGitHubService({
          resolveGhPath: async () => "gh",
          resolveRepoHost: async () => null,
          runner: async (args) => {
            if (args[0] === "repo" && args[1] === "view" && args[2] === "fork-owner/repo") {
              repositoryViews += 1;
              if (repositoryViews === 1) {
                lookupStarted.resolve();
                await releaseLookup.promise;
              }
              return {
                stdout: JSON.stringify({
                  owner: { login: "fork-owner" },
                  name: "repo",
                  parent: { owner: { login: "main-owner" }, name: "repo" },
                }),
                stderr: "",
              };
            }
            return { stdout: "", stderr: "" };
          },
        }),
      },
    },
  });
  cleanup.push(async () => {
    releaseLookup.resolve();
    releaseStatusLoad.resolve();
    await service.dispose();
  });

  await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
  await lookupStarted.promise;

  holdNextStatusLoad = true;
  const second = service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
  await statusLoadStarted.promise;

  // The first refresh's lookup finishes while the second refresh is still loading the PR status.
  releaseLookup.resolve();
  await expectForgeWebEventually(service, repo, {
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });
  releaseStatusLoad.resolve();

  const snapshot = await second;
  expect(snapshot.forgeWeb).toEqual({
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });
  expect(repositoryViews).toBe(1);
}, 30_000);

test("disposal waits for a background parent lookup", async () => {
  const repo = createCheckoutWithOrigin("git@github.com:fork-owner/repo.git");
  const lookupStarted = Promise.withResolvers<void>();
  const releaseLookup = Promise.withResolvers<void>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps: {
      forgeOverrides: {
        github: createGitHubService({
          resolveGhPath: async () => "gh",
          resolveRepoHost: async () => null,
          runner: async (args) => {
            if (args[0] === "repo" && args[1] === "view" && args[2] === "fork-owner/repo") {
              lookupStarted.resolve();
              await releaseLookup.promise;
              return {
                stdout: JSON.stringify({
                  owner: { login: "fork-owner" },
                  name: "repo",
                  parent: { owner: { login: "main-owner" }, name: "repo" },
                }),
                stderr: "",
              };
            }
            return { stdout: "", stderr: "" };
          },
        }),
      },
    },
  });

  try {
    await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
    await lookupStarted.promise;

    let disposed = false;
    const disposal = service.dispose().then(() => {
      disposed = true;
      return undefined;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(disposed).toBe(false);

    releaseLookup.resolve();
    await disposal;
    expect(disposed).toBe(true);
  } finally {
    releaseLookup.resolve();
    await service.dispose();
  }
}, 30_000);

test("the first snapshot publishes git state and pull request status without waiting for the parent lookup", async () => {
  const repo = createCheckoutWithOrigin("git@github.com:fork-owner/repo.git");
  writeFileSync(path.join(repo, "changed.txt"), "dirty\n");
  const lookupStarted = Promise.withResolvers<void>();
  const releaseLookup = Promise.withResolvers<void>();
  const pullRequestStatusLoaded = Promise.withResolvers<void>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps: {
      forgeOverrides: {
        github: createGitHubService({
          resolveGhPath: async () => "gh",
          resolveRepoHost: async () => null,
          runner: async (args) => {
            if (args[0] === "repo" && args[1] === "view" && args[2] === "fork-owner/repo") {
              lookupStarted.resolve();
              await releaseLookup.promise;
              return {
                stdout: JSON.stringify({
                  owner: { login: "fork-owner" },
                  name: "repo",
                  parent: { owner: { login: "main-owner" }, name: "repo" },
                }),
                stderr: "",
              };
            }
            if (args[0] === "pr" && args[1] === "view") {
              pullRequestStatusLoaded.resolve();
              return {
                stdout: JSON.stringify({
                  number: 42,
                  url: "https://github.com/fork-owner/repo/pull/42",
                  title: "Already known pull request",
                  state: "OPEN",
                  baseRefName: "main",
                  headRefName: "main",
                  mergedAt: null,
                }),
                stderr: "",
              };
            }
            return { stdout: "", stderr: "" };
          },
        }),
      },
    },
  });
  cleanup.push(() => service.dispose());

  let snapshot: Awaited<ReturnType<typeof service.getSnapshot>> | null = null;
  const pending = service
    .getSnapshot(repo, { force: true, reason: "forge-web-test" })
    .then((value) => {
      snapshot = value;
      return value;
    });

  await pullRequestStatusLoaded.promise;
  // The forge lookup is still held here; the snapshot must not wait for it.
  await expect.poll(() => snapshot !== null, { timeout: 5_000 }).toBe(true);
  expect(snapshot).not.toBeNull();
  expect(snapshot!.git.currentBranch).toBe("main");
  expect(snapshot!.git.isDirty).toBe(true);
  expect(snapshot!.forge.pullRequest?.number).toBe(42);
  expect(snapshot!.forgeWeb).toEqual({ host: "github.com" });

  await lookupStarted.promise;
  releaseLookup.resolve();
  await pending;
  await expectForgeWebEventually(service, repo, {
    host: "github.com",
    referenceRepository: "main-owner/repo",
  });
}, 30_000);

test("a failed parent lookup is not repeated by forced refreshes before the retry delay", async () => {
  const repo = createCheckoutWithOrigin("git@github.com:fork-owner/repo.git");
  let lookups = 0;
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps: {
      forgeOverrides: {
        github: createGitHubService({
          resolveGhPath: async () => "gh",
          resolveRepoHost: async () => null,
          runner: async (args) => {
            if (args[0] === "repo" && args[1] === "view" && args[2] === "fork-owner/repo") {
              lookups += 1;
              throw new GitHubCommandError({
                args,
                cwd: repo,
                exitCode: 1,
                stderr: "error connecting to api.github.com",
              });
            }
            return { stdout: "", stderr: "" };
          },
        }),
      },
    },
  });
  cleanup.push(() => service.dispose());

  await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
  await expect.poll(() => lookups, { timeout: 10_000 }).toBe(1);
  // Let the failed lookup record its retry time.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });
  await service.getSnapshot(repo, { force: true, reason: "forge-web-test" });

  expect(lookups).toBe(1);
}, 30_000);

test("atomic branch replacements refresh only their dependent checkout", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-atomic-ref-")));
  const repo = path.join(root, "repo");
  const one = path.join(root, "one");
  const two = path.join(root, "two");
  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      stdio: "pipe",
    });
  }
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  git("worktree", "add", "-b", "feature/one", one);
  git("worktree", "add", "-b", "feature/two", two);
  const observer = createFileObserver();
  const refObserved = Promise.withResolvers<void>();
  const reads = new Map<string, number>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    fileObserver: observer,
    deps: {
      getCheckoutStatus: async (cwd, context) => {
        reads.set(cwd, (reads.get(cwd) ?? 0) + 1);
        return readCheckoutStatus(cwd, context);
      },
      subscribe: async (directory, callback, options) =>
        observer.subscribe(
          directory,
          (error, events) => {
            callback(error, events);
            if (
              events.some((event) =>
                event.path.replaceAll("\\", "/").endsWith("/refs/heads/feature/one"),
              )
            )
              refObserved.resolve();
          },
          options,
        ),
    },
  });
  startGitCommandMetrics();
  const subscriptions = [repo, one, two].map((cwd) => service.registerWorkspace({ cwd }, () => {}));
  cleanup.push(async () => {
    for (const subscription of subscriptions) subscription.unsubscribe();
    await service.dispose();
    await observer.close();
    stopGitCommandMetrics();
    rmSync(root, { recursive: true, force: true });
  });
  for (const cwd of [repo, one, two]) await service.getSnapshot(cwd, { includeForge: false });
  await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
  await expect.poll(() => service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
  await waitForGitCommandMetricsIdle({ quietMs: 2_200, timeoutMs: 10_000 });
  reads.clear();
  git(
    "-C",
    one,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "only one",
  );
  await refObserved.promise;
  await expect.poll(() => Array.from(reads.keys()), { timeout: 10_000 }).toContain(one);
  await waitForGitCommandMetricsIdle({ quietMs: 2_200, timeoutMs: 10_000 });
  expect(reads.get(repo) ?? 0).toBe(0);
  expect(reads.get(two) ?? 0).toBe(0);
});

test.each([false, true])(
  "default branch ref lookup is shared across worktrees and caches null (ambiguous: %s)",
  async (ambiguous) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-default-ref-cache-")));
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    mkdirSync(repo);
    function git(...args: string[]) {
      return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        stdio: "pipe",
      });
    }
    git("init", "-b", ambiguous ? "integration" : "main");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "base",
    );
    git("worktree", "add", "-b", "feature/agent", worktree);
    let nowMs = Date.now();
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: path.join(root, "home"),
      deps: { now: () => new Date(nowMs) },
    });
    cleanup.push(async () => {
      await service.dispose();
      rmSync(root, { recursive: true, force: true });
    });
    startGitCommandMetrics();
    try {
      const snapshots = await Promise.all(
        [repo, worktree].map((cwd) => service.getSnapshot(cwd, { includeForge: false })),
      );
      const expected = ambiguous ? null : "refs/heads/main";
      expect(snapshots.map((snapshot) => snapshot.git.defaultBranchRef)).toEqual([
        expected,
        expected,
      ]);
      await service.getSnapshot(worktree, {
        force: true,
        reason: "cache-proof",
        includeForge: false,
      });
      await service.getCheckout(repo);
      const initial = stopGitCommandMetrics();
      const lookups = initial.commands.filter((command) =>
        command.args.includes(
          "--format=%(refname)%00%(symref)%00%(upstream)%00%(upstream:remotename)",
        ),
      );
      expect(lookups).toHaveLength(1);

      git("update-ref", "refs/remotes/company/trunk", "HEAD");
      git("symbolic-ref", "refs/remotes/company/HEAD", "refs/remotes/company/trunk");
      nowMs += 16_000;
      const updated = await service.getSnapshot(repo, {
        force: true,
        reason: "cache-expired",
        includeForge: false,
      });
      expect(updated.git.defaultBranchRef).toBe("refs/remotes/company/trunk");
    } finally {
      stopGitCommandMetrics();
    }
  },
  30_000,
);

test("default branch ref cache invalidates when observed remote HEAD changes", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-default-ref-watch-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      stdio: "pipe",
    });
  }
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  git("update-ref", "refs/remotes/company/main", "HEAD");
  git("update-ref", "refs/remotes/company/trunk", "HEAD");
  git("symbolic-ref", "refs/remotes/company/HEAD", "refs/remotes/company/main");
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: { now: () => new Date(0) },
  });
  const subscription = service.registerWorkspace({ cwd: repo }, () => {});
  cleanup.push(async () => {
    subscription.unsubscribe();
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  startGitCommandMetrics();
  try {
    expect((await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef).toBe(
      "refs/remotes/company/main",
    );
    await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    await waitForGitCommandMetricsIdle({ quietMs: 300, timeoutMs: 10_000 });
    git("symbolic-ref", "refs/remotes/company/HEAD", "refs/remotes/company/trunk");
    await expect
      .poll(
        async () => (await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef,
        { timeout: 10_000 },
      )
      .toBe("refs/remotes/company/trunk");
    await waitForGitCommandMetricsIdle({ quietMs: 300, timeoutMs: 10_000 });
    git("update-ref", "-d", "refs/remotes/company/trunk");
    await expect
      .poll(
        async () => (await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef,
        { timeout: 10_000 },
      )
      .toBe("refs/heads/main");
  } finally {
    stopGitCommandMetrics();
  }
}, 30_000);

test.skipIf(process.platform !== "linux")(
  "default branch ref refreshes after a coalesced local ref update then deletion",
  async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-coalesced-default-")));
    const repo = path.join(root, "repo");
    const home = path.join(root, "home");
    const checkout = path.join(home, "worktrees", "project", "topic");
    mkdirSync(repo);
    function git(args: string[]) {
      return execFileSync(
        "git",
        [
          "-c",
          "commit.gpgsign=false",
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          ...args,
        ],
        { cwd: repo, encoding: "utf8", stdio: "pipe" },
      ).trim();
    }
    git(["init", "-b", "main"]);
    git(["commit", "--allow-empty", "-m", "base"]);
    git(["branch", "trunk"]);
    git(["switch", "-c", "feature"]);
    mkdirSync(path.dirname(checkout), { recursive: true });
    git(["worktree", "add", "-b", "topic", checkout, "trunk"]);
    await writePaseoWorktreeMetadata(checkout, {
      baseRefName: "trunk",
      baseRef: "refs/heads/trunk",
    });
    const tip = git(["commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "new main tip"]);
    const mainPath = path.join(repo, ".git", "refs", "heads", "main");
    const queueRefNotice = Promise.withResolvers<(type: FileChange["type"]) => void>();
    const paths = createObserverPaths(process.platform);
    // Keep native coverage and batching real, but inject the two ref notices in one JS turn.
    // OS scheduling must not decide whether this regression exercises the coalescing path.
    const observer = new FileObserverService((host) => {
      if (host.root === path.join(repo, ".git")) {
        queueRefNotice.resolve((type) => host.queueEvent(type, mainPath));
      }
      return createLinuxBackend(
        {
          root: host.root,
          metrics: host.metrics,
          isActive: () => host.isActive(),
          isIgnored: (candidate) => host.isIgnored(candidate),
          isIgnoredRoot: (candidate) => host.isIgnoredRoot(candidate),
          isPathInside: (parent, candidate) => host.isPathInside(parent, candidate),
          queueEvent: (type, candidate) => {
            if (candidate !== mainPath) host.queueEvent(type, candidate);
          },
          fail: (error) => host.fail(error),
        },
        paths,
      );
    }, paths);
    const refEvents: FileChange[] = [];
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: home,
      fileObserver: observer,
      deps: {
        now: () => new Date(0),
        subscribe: (directory, callback, options) =>
          observer.subscribe(
            directory,
            (error, events) => {
              refEvents.push(...events.filter((event) => event.path === mainPath));
              callback(error, events);
            },
            options,
          ),
      },
    });
    let publishedDefaultRef: string | null = null;
    const subscription = service.registerWorkspace({ cwd: checkout }, (snapshot) => {
      publishedDefaultRef = snapshot.git.defaultBranchRef;
    });
    cleanup.push(async () => {
      subscription.unsubscribe();
      await service.dispose();
      await observer.close();
      rmSync(root, { recursive: true, force: true });
    });
    startGitCommandMetrics();
    try {
      expect(
        (await service.getSnapshot(checkout, { includeForge: false })).git.defaultBranchRef,
      ).toBe("refs/heads/main");
      await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
      await waitForGitCommandMetricsIdle({ quietMs: 2_200, timeoutMs: 10_000 });
      const queue = await queueRefNotice.promise;
      expect(publishedDefaultRef).toBe("refs/heads/main");
      git(["update-ref", "refs/heads/main", tip]);
      queue("create"); // Git's atomic rename reports an existing ref replacement as create.
      git(["update-ref", "-d", "refs/heads/main"]);
      queue("delete");
      // Observe only published state: no forced read or cache expiry can hide a missed refresh.
      await expect.poll(() => publishedDefaultRef, { timeout: 10_000 }).toBe("refs/heads/trunk");
      expect(refEvents).toEqual([{ path: mainPath, type: "delete" }]);
    } finally {
      stopGitCommandMetrics();
    }
  },
  30_000,
);

test("default branch ref follows recreation after deleting a packed default", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-packed-default-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      stdio: "pipe",
    });
  }
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  git("branch", "trunk");
  git("switch", "-c", "feature");
  git("pack-refs", "--all", "--prune");
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: { now: () => new Date(0) },
  });
  const subscription = service.registerWorkspace({ cwd: repo }, () => {});
  cleanup.push(async () => {
    subscription.unsubscribe();
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  startGitCommandMetrics();
  try {
    expect((await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef).toBe(
      "refs/heads/main",
    );
    await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    await waitForGitCommandMetricsIdle({ quietMs: 2_200, timeoutMs: 10_000 });
    git("update-ref", "-d", "refs/heads/main");
    await expect
      .poll(
        async () => (await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef,
        { timeout: 10_000 },
      )
      .toBe("refs/heads/trunk");
    git("branch", "main", "HEAD");
    await expect
      .poll(
        async () => (await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef,
        { timeout: 10_000 },
      )
      .toBe("refs/heads/main");
  } finally {
    stopGitCommandMetrics();
  }
}, 30_000);

test("default branch ref refreshes when a custom namespace target is deleted", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-custom-ref-watch-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      stdio: "pipe",
    });
  }
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "base",
  );
  git("remote", "add", "company", repo);
  git("config", "remote.company.fetch", "+refs/heads/*:refs/vendor/company/*");
  git("update-ref", "refs/vendor/company/main", "HEAD");
  git("branch", "--set-upstream-to=refs/vendor/company/main", "main");
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: { now: () => new Date(0) },
  });
  const subscription = service.registerWorkspace({ cwd: repo }, () => {});
  cleanup.push(async () => {
    subscription.unsubscribe();
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  startGitCommandMetrics();
  try {
    expect((await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef).toBe(
      "refs/vendor/company/main",
    );
    await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    await waitForGitCommandMetricsIdle({ quietMs: 2_200, timeoutMs: 10_000 });
    git("update-ref", "-d", "refs/vendor/company/main");
    await expect
      .poll(
        async () => (await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef,
        { timeout: 10_000 },
      )
      .toBe("refs/heads/main");
  } finally {
    stopGitCommandMetrics();
  }
}, 30_000);

test.each([true, false])(
  "default branch ref uses shared config regardless of the first checkout (linked first: %s)",
  async (linkedFirst) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-default-ref-config-")));
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    mkdirSync(repo);
    function git(...args: string[]) {
      return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        stdio: "pipe",
      });
    }
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("commit", "--allow-empty", "-m", "base");
    git("worktree", "add", "-b", "feature/agent", worktree);
    for (const remote of ["company", "upstream"]) {
      git("remote", "add", remote, path.join(root, `${remote}.git`));
      git("update-ref", `refs/remotes/${remote}/main`, "main");
    }
    git("config", "branch.main.remote", "company");
    git("config", "branch.main.merge", "refs/heads/main");
    git("config", "extensions.worktreeConfig", "true");
    git("-C", worktree, "config", "--worktree", "branch.main.remote", "upstream");
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: path.join(root, "home"),
      deps: { now: () => new Date(0) },
    });
    cleanup.push(async () => {
      await service.dispose();
      rmSync(root, { recursive: true, force: true });
    });
    const checkouts = linkedFirst ? [worktree, repo] : [repo, worktree];
    for (const cwd of checkouts) {
      const snapshot = await service.getSnapshot(cwd, { includeForge: false });
      expect(snapshot.git.defaultBranchRef).toBe("refs/remotes/company/main");
    }
    for (const cwd of checkouts) service.registerWorkspace({ cwd }, () => {});
    await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    await expect.poll(() => service.getMetrics().fetchInFlightCount).toBe(0);
    await expect.poll(() => service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
    git("config", "--worktree", "branch.main.remote", "upstream");
    await expect
      .poll(
        async () => {
          const snapshots = await Promise.all(
            checkouts.map((cwd) => service.getSnapshot(cwd, { includeForge: false })),
          );
          return snapshots.map((snapshot) => snapshot.git.defaultBranchRef);
        },
        { timeout: 10_000 },
      )
      .toEqual(["refs/remotes/upstream/main", "refs/remotes/upstream/main"]);
  },
  30_000,
);

test("default branch ref refreshes linked checkouts when canonical HEAD changes config includes", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-default-ref-config-")));
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "worktree");
  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      stdio: "pipe",
    });
  }
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("commit", "--allow-empty", "-m", "base");
  git("branch", "release");
  git("worktree", "add", "-b", "feature/agent", worktree);
  for (const remote of ["company", "upstream"]) {
    git("remote", "add", remote, path.join(root, `${remote}.git`));
    git("update-ref", `refs/remotes/${remote}/main`, "main");
  }
  git("config", "branch.main.remote", "company");
  git("config", "branch.main.merge", "refs/heads/main");
  const includedConfig = path.join(root, "release.config");
  git("config", "--file", includedConfig, "branch.main.remote", "upstream");
  git("config", "includeIf.onbranch:release.path", includedConfig);
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: { now: () => new Date(0) },
  });
  cleanup.push(async () => {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  const checkouts = [repo, worktree];
  for (const cwd of checkouts) {
    const snapshot = await service.getSnapshot(cwd, { includeForge: false });
    expect(snapshot.git.defaultBranchRef).toBe("refs/remotes/company/main");
  }
  for (const cwd of checkouts) service.registerWorkspace({ cwd }, () => {});
  await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
  await expect.poll(() => service.getMetrics().fetchInFlightCount).toBe(0);
  await expect.poll(() => service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
  git("switch", "release");
  expect((await readCheckoutStatus(repo)).defaultBranchRef).toBe("refs/remotes/upstream/main");
  await expect
    .poll(
      async () => {
        const snapshots = await Promise.all(
          checkouts.map((cwd) => service.getSnapshot(cwd, { includeForge: false })),
        );
        return snapshots.map((snapshot) => snapshot.git.defaultBranchRef);
      },
      { timeout: 10_000 },
    )
    .toEqual(["refs/remotes/upstream/main", "refs/remotes/upstream/main"]);
}, 30_000);

test("default branch ref cache invalidates when fetch snapshots consume prune events", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-default-ref-fetch-")));
  const repo = path.join(root, "repo");
  const remote = path.join(root, "remote.git");
  mkdirSync(repo);
  function git(...args: string[]) {
    return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      stdio: "pipe",
    });
  }
  git("init", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("commit", "--allow-empty", "-m", "base");
  git("init", "--bare", "-b", "main", remote);
  git("remote", "add", "origin", remote);
  git("push", "-u", "origin", "main");
  git("push", "origin", "main:release");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const observer = createFileObserver();
  const enteredFetch = Promise.withResolvers<void>();
  const releaseFetch = Promise.withResolvers<void>();
  const observedDeletion = Promise.withResolvers<void>();
  const fetched = Promise.withResolvers<WorkspaceGitFetchResult>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    fileObserver: observer,
    deps: {
      now: () => new Date(0),
      subscribe: async (directory, callback, options) =>
        observer.subscribe(
          directory,
          (error, events) => {
            callback(error, events);
            if (
              events.some(
                (event) =>
                  event.type === "delete" &&
                  event.path.replaceAll("\\", "/").endsWith("/refs/remotes/origin/main"),
              )
            )
              observedDeletion.resolve();
          },
          options,
        ),
      runGitFetch: async (cwd, fetchObserver, run) => {
        fetchObserver.onRefSnapshot("before");
        enteredFetch.resolve();
        await releaseFetch.promise;
        const result = await fetchWorkspaceGitRemote(cwd, { onRefSnapshot() {} }, run);
        await observedDeletion.promise;
        fetchObserver.onRefSnapshot("after");
        fetched.resolve(result);
        return result;
      },
    },
  });
  const subscription = service.registerWorkspace({ cwd: repo }, () => {});
  cleanup.push(async () => {
    releaseFetch.resolve();
    observedDeletion.resolve();
    subscription.unsubscribe();
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  });
  expect((await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef).toBe(
    "refs/remotes/origin/main",
  );
  await enteredFetch.promise;
  await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
  git("--git-dir", remote, "update-ref", "-d", "refs/heads/main");
  releaseFetch.resolve();
  expect((await fetched.promise).error).toBeNull();
  expect((await readCheckoutStatus(repo)).defaultBranchRef).toBe("refs/heads/main");
  await expect
    .poll(
      async () => (await service.getSnapshot(repo, { includeForge: false })).git.defaultBranchRef,
      { timeout: 10_000 },
    )
    .toBe("refs/heads/main");
}, 30_000);

test.each([true, false])(
  "default branch ref refreshes when fetch consumes remote HEAD retargets (same tip: %s)",
  async (sameTip) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-default-head-fetch-")));
    const repo = path.join(root, "repo");
    const remote = path.join(root, "remote.git");
    const worktree = path.join(root, "worktree");
    mkdirSync(repo);
    function git(...args: string[]) {
      return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        stdio: "pipe",
      });
    }
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("commit", "--allow-empty", "-m", "base");
    git("checkout", "-b", "develop");
    if (!sameTip) git("commit", "--allow-empty", "-m", "develop");
    git("checkout", "main");
    git("init", "--bare", "-b", "main", remote);
    git("remote", "add", "origin", remote);
    git("push", "-u", "origin", "main", "develop");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git("worktree", "add", "-b", "feature/agent", worktree);
    const observer = createFileObserver();
    const enteredFetch = Promise.withResolvers<void>();
    const releaseFetch = Promise.withResolvers<void>();
    const observedHead = Promise.withResolvers<void>();
    const fetched = Promise.withResolvers<WorkspaceGitFetchResult>();
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: path.join(root, "home"),
      fileObserver: observer,
      deps: {
        now: () => new Date(0),
        subscribe: async (directory, callback, options) =>
          observer.subscribe(
            directory,
            (error, events) => {
              callback(error, events);
              if (
                events.some((event) =>
                  event.path.replaceAll("\\", "/").endsWith("/refs/remotes/origin/HEAD"),
                )
              )
                observedHead.resolve();
            },
            options,
          ),
        runGitFetch: async (cwd, fetchObserver, run) => {
          const result = await fetchWorkspaceGitRemote(
            cwd,
            fetchObserver,
            async (args, options) => {
              if (args[0] === "fetch") {
                enteredFetch.resolve();
                await releaseFetch.promise;
                git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
                await observedHead.promise;
              }
              return run(args, options);
            },
          );
          fetched.resolve(result);
          return result;
        },
      },
    });
    const subscriptions = [repo, worktree].map((cwd) =>
      service.registerWorkspace({ cwd }, () => {}),
    );
    cleanup.push(async () => {
      releaseFetch.resolve();
      observedHead.resolve();
      for (const subscription of subscriptions) subscription.unsubscribe();
      await service.dispose();
      await observer.close();
      rmSync(root, { recursive: true, force: true });
    });
    for (const cwd of [repo, worktree]) {
      expect((await service.getSnapshot(cwd, { includeForge: false })).git.defaultBranchRef).toBe(
        "refs/remotes/origin/main",
      );
    }
    await enteredFetch.promise;
    await expect.poll(() => service.getMetrics().workspaceObservationSetupInFlightCount).toBe(0);
    await expect.poll(() => service.getMetrics().workspaceRefreshInFlightCount).toBe(0);
    releaseFetch.resolve();
    const result = await fetched.promise;
    expect(result.error).toBeNull();
    expect(result.changes?.map((change) => change.kind)).toEqual(sameTip ? [] : ["moved"]);
    expect((await readCheckoutStatus(repo)).defaultBranchRef).toBe("refs/remotes/origin/develop");
    await expect
      .poll(
        async () => {
          const snapshots = await Promise.all(
            [repo, worktree].map((cwd) => service.getSnapshot(cwd, { includeForge: false })),
          );
          return snapshots.map((snapshot) => snapshot.git.defaultBranchRef);
        },
        { timeout: 10_000 },
      )
      .toEqual(["refs/remotes/origin/develop", "refs/remotes/origin/develop"]);
  },
  30_000,
);

test.each([
  { bare: false, differentOwner: false },
  { bare: false, differentOwner: true },
  { bare: true, differentOwner: false },
  { bare: true, differentOwner: true },
])(
  "default branch ref uses explicit Git context under safe repository policies (bare: $bare, different owner: $differentOwner)",
  async ({ bare, differentOwner }) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-default-ref-safe-")));
    let repo = path.join(root, "repo");
    const worktree = path.join(root, "worktree");
    const globalConfig = path.join(root, "global.gitconfig");
    mkdirSync(repo);
    function git(...args: string[]) {
      return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
        cwd: repo,
        stdio: "pipe",
      });
    }
    git("init", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("commit", "--allow-empty", "-m", "base");
    if (bare) {
      const bareRepo = path.join(root, "bare.git");
      const mainCheckout = path.join(root, "main");
      git("clone", "--bare", repo, bareRepo);
      git("--git-dir", bareRepo, "worktree", "add", mainCheckout, "main");
      repo = mainCheckout;
    }
    const nested = path.join(repo, "packages", "nested");
    git("worktree", "add", "-b", "feature/agent", worktree);
    mkdirSync(nested, { recursive: true });
    git("config", "--file", globalConfig, "safe.bareRepository", "explicit");
    for (const checkout of [repo, worktree])
      git("config", "--file", globalConfig, "--add", "safe.directory", checkout);
    cleanup.push(async () => {
      rmSync(root, { recursive: true, force: true });
    });
    for (const checkouts of [
      [nested, worktree],
      [worktree, nested],
    ]) {
      const service = new WorkspaceGitServiceImpl({
        logger: pino({ enabled: false }),
        paseoHome: path.join(root, "home"),
        deps: {
          async getCheckoutStatus(cwd, context) {
            return readCheckoutStatus(cwd, {
              ...context,
              runGitCommand: (args, options) =>
                runRealGitCommand(args, {
                  ...options,
                  envOverlay: {
                    ...options.envOverlay,
                    GIT_CONFIG_GLOBAL: globalConfig,
                    GIT_TEST_ASSUME_DIFFERENT_OWNER: String(Number(differentOwner)),
                  },
                }),
            });
          },
        },
      });
      cleanup.push(() => service.dispose());
      for (const cwd of checkouts) {
        const snapshot = await service.getSnapshot(cwd, { includeForge: false });
        expect(snapshot.git.defaultBranchRef).toBe("refs/heads/main");
      }
    }
  },
  30_000,
);
test("working-tree observation stays responsive with thousands of ignored directories and wide folders", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-large-ignore-")));
  const repo = path.join(root, "repo");
  mkdirSync(repo, { recursive: true });
  cleanup.push(async () => {
    rmSync(root, { recursive: true, force: true });
  });

  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@paseo.local"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: repo, stdio: "pipe" });
  writeFileSync(path.join(repo, ".gitignore"), "ig-*/\n");
  const trackedDir = path.join(repo, "wide");
  mkdirSync(trackedDir, { recursive: true });
  const trackedFile = path.join(trackedDir, "tracked-0.txt");
  writeFileSync(trackedFile, "initial\n");
  execFileSync("git", ["add", ".gitignore", "wide/tracked-0.txt"], { cwd: repo, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repo, stdio: "pipe" });

  // 4,000 ignored directories reported individually by `git ls-files -o -i --directory`
  // plus 3,000 files in one folder (12M pairs under linear matching).
  for (let i = 0; i < 4_000; i++) {
    const ignored = path.join(repo, `ig-${i}`);
    mkdirSync(ignored);
    writeFileSync(path.join(ignored, "out.bin"), "x");
  }
  for (let i = 1; i < 3_000; i++) {
    writeFileSync(path.join(trackedDir, `file-${i}.txt`), "x");
  }

  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
  });
  cleanup.push(() => service.dispose());

  let notifications = 0;
  const eld = monitorEventLoopDelay({ resolution: 10 });
  eld.enable();
  let watch: Awaited<ReturnType<WorkspaceGitServiceImpl["requestWorkingTreeWatch"]>> | null = null;
  try {
    watch = await service.requestWorkingTreeWatch(repo, () => {
      notifications += 1;
    });
    expect(service.getMetrics().fileObserver.activeObservationCount).toBe(1);
    // Allow one timer tick to capture any event-loop stall from setup.
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    eld.disable();

    // Even under CI scheduling jitter, setup must not block the event loop for seconds.
    expect(eld.max / 1e6).toBeLessThan(1_000);

    // Ignored writes stay silent while tracked writes still notify.
    notifications = 0;
    writeFileSync(path.join(repo, "ig-0", "out.bin"), "ignored-change");
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    expect(notifications).toBe(0);

    writeFileSync(trackedFile, "updated\n");
    await expect.poll(() => notifications, { timeout: 5_000 }).toBeGreaterThan(0);
  } finally {
    eld.disable();
    watch?.unsubscribe();
  }
}, 30_000);
