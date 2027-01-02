import { z } from "zod";
import { createIsolatedGitEnv } from "../utils/git-test-env.js";
import { flushGitCommandTrace } from "../utils/git-command-trace.js";
import {
  runWithGitCommandPriority,
  startGitCommandMetrics,
  stopGitCommandMetrics,
  waitForGitCommandMetricsIdle,
} from "../utils/run-git-command.js";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import pino from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createTempDir, createTempDirSync, removeTempDir } from "../test-utils/temp-dir.js";
import {
  getCheckoutStatus as readCheckoutStatus,
  getPullRequestStatus as readPullRequestStatus,
  type CheckoutSnapshotFacts,
  type CheckoutStatusGit,
} from "../utils/checkout-git.js";
import { createGitHubService, GitHubCommandError } from "../services/github-service.js";
import { createForgeResolver } from "../services/forge-resolver.js";
import { createGitLabService } from "../services/gitlab-service.js";
import { createFileObserver } from "./file-observer/index.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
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
    fetchRemotes: [],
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
    const root = createTempDirSync("git-refresh-shutdown-");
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
    }
  },
);

test("a fresh checkout read makes a newly initialized repository available to cached readers", async () => {
  const root = createTempDirSync("paseo-checkout-init-");
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
  });
  cleanup.push(async () => {
    await service.dispose();
  });

  expect((await service.getSnapshot(repo, { includeForge: false })).git.isGit).toBe(false);
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });

  expect((await service.getCheckout(repo)).isGit).toBe(true);
  const repoRoot = await service.resolveRepoRoot(repo);
  expect(realpathSync.native(repoRoot)).toBe(realpathSync.native(repo));
}, 30_000);

test("a checkout read for reconciliation never scans the working tree", async () => {
  const root = createTempDirSync("paseo-checkout-read-");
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
  });

  startGitCommandMetrics();
  const checkout = await service.getCheckout(repo, { priority: "background" });
  const verbs = stopGitCommandMetrics().commands.map((command) => command.args[0]);

  expect(checkout).toMatchObject({ isGit: true, currentBranch: "main" });
  expect(verbs.length).toBeGreaterThan(0);
  expect(verbs.filter((verb) => ["status", "ls-files", "rev-list"].includes(verb))).toEqual([]);
}, 30_000);

test("recursive observation updates tracked state and prunes ignored storms", async () => {
  const tempDir = createTempDirSync("paseo-git-observation-");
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
  const tempDir = createTempDirSync("paseo-real-ignore-");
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
  }
}, 15_000);

test("Git refresh, command tracing and 10,000 ignored alias events do no synchronous IO", async () => {
  const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url));
  const source = `
    import assert from 'node:assert/strict';
    import { write } from 'node:fs';
    import { mkdir, writeFile, symlink } from 'node:fs/promises';
    import { join } from 'node:path';
    import { setImmediate as tick } from 'node:timers/promises';
    import { createHook } from 'node:async_hooks';
    import pino from 'pino';
    import { WorkspaceGitServiceImpl } from './packages/server/src/server/workspace-git-service.ts';
    import { runGitCommand } from './packages/server/src/utils/run-git-command.ts';
    import { writePaseoWorktreeMetadata } from './packages/server/src/utils/worktree-metadata.ts';
    const root = process.env.PASEO_TEST_ROOT;
    if (!root) throw new Error('PASEO_TEST_ROOT is required');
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
      const snapshot = await service.getGitSnapshot(worktree);
      assert.equal(snapshot.git.isGit, true);
      assert.equal(snapshot.git.isPaseoOwnedWorktree, true);
      await runGitCommand(['status', '--porcelain'], { cwd: alias, logger });
      await marker('REFRESH_END');
      subscription.unsubscribe();
    } finally {
      await service.dispose();
    }
  `;
  for (const tracing of [false, true]) {
    const root = await createTempDir("git-async-contract-");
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
        env: { ...process.env, GIT_IO_TRACE: tracing ? "1" : "", PASEO_TEST_ROOT: root },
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
  const root = createTempDirSync("git-observation-concurrent-");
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
  }
});

test("Git event identity retains a symlink's literal target before canonicalizing its parent", async () => {
  const { mkdir, symlink } = await import("node:fs/promises");
  const { GitObservationPaths } = await import("./git-observation-paths.js");
  const root = createTempDirSync("git-observation-literal-target-");
  const repository = path.join(root, "repository");
  const parentAlias = path.join(root, "parent-alias");
  const workspaceAlias = path.join(root, "workspace-alias");
  const literalTarget = path.join(parentAlias, "repository");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await mkdir(repository);
  await symlink(root, parentAlias, linkType);
  await symlink(literalTarget, workspaceAlias, linkType);
  const paths = await GitObservationPaths.create(workspaceAlias);
  const accept = paths.createEventFilter([path.join(workspaceAlias, "ignored")]);
  for (const spelling of [workspaceAlias, literalTarget, repository]) {
    expect(paths.relative(path.join(spelling, "deleted.txt"))).toBe("deleted.txt");
    expect(accept(path.join(spelling, "ignored", "deleted.txt"))).toBe(false);
  }
});

test.skipIf(process.platform !== "linux")(
  "missing folders stop degraded Git polling and explicit refreshes, then recover",
  async () => {
    const root = createTempDirSync("workspace-git-missing-");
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
      await removeTempDir(cwd);
      await expect.poll(() => suspended, { timeout: 15_000 }).toBe(true);
      await expect
        .poll(() => service.getMetrics().workspaceRefreshInFlightCount, { timeout: 15_000 })
        .toBe(0);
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
    }
  },
  60_000,
);

test("observation-driven refreshes run their Git work in the background lane", async () => {
  const root = createTempDirSync("paseo-git-priority-");
  const repo = path.join(root, "repo");
  const coldSubdir = path.join(repo, "nested");
  mkdirSync(coldSubdir, { recursive: true });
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
  await waitForGitCommandMetricsIdle({ quietMs: 0, timeoutMs: 10_000 });
  const demandSnapshot = stopGitCommandMetrics().submissions;
  expect(demandSnapshot.length).toBeGreaterThan(0);
  expect(new Set(demandSnapshot.map((command) => command.priority))).toEqual(new Set(["normal"]));

  // Query a pre-created cold subdirectory so getCheckout runs Git discovery without emitting
  // filesystem events on the live watcher, proving `{ priority: "background" }` routes into
  // the background lane.
  startGitCommandMetrics();
  await service.getCheckout(coldSubdir, { priority: "background" });
  await waitForGitCommandMetricsIdle({ quietMs: 0, timeoutMs: 10_000 });
  const backgroundCheckout = stopGitCommandMetrics().submissions.filter(
    (command) => command.cwd === coldSubdir,
  );
  expect(backgroundCheckout.length).toBeGreaterThan(0);
  expect(new Set(backgroundCheckout.map((command) => command.priority))).toEqual(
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
  const root = createTempDirSync("paseo-git-coverage-gap-");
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

test("a branch switch made before the Git metadata watcher starts still reaches the cached snapshot", async () => {
  const root = createTempDirSync("paseo-git-metadata-gap-");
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
  const observer = createFileObserver();
  const metadataWatchGate = Promise.withResolvers<void>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: {
      runGitFetch: async () => ({ changes: [], failures: [] }),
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
  });

  expect((await service.getSnapshot(repo, { includeForge: false })).git.currentBranch).toBe("main");
  git("switch", "-c", "feature");
  metadataWatchGate.resolve();

  await expect
    .poll(
      async () => (await service.getSnapshot(repo, { includeForge: false })).git.currentBranch,
      { timeout: 10_000 },
    )
    .toBe("feature");
}, 30_000);

test("adding an origin remote before the Git metadata watcher starts still reaches the cached snapshot", async () => {
  const root = createTempDirSync("paseo-git-remote-gap-");
  const repo = path.join(root, "repo");
  const remote = path.join(root, "remote.git");
  mkdirSync(repo);
  mkdirSync(remote);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  git(remote, "init", "--bare", "-b", "main");
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "base");
  const observer = createFileObserver();
  const metadataWatchGate = Promise.withResolvers<void>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: {
      runGitFetch: async () => ({ changes: [], failures: [] }),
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
  });

  expect((await service.getSnapshot(repo, { includeForge: false })).git.remoteUrl).toBeNull();
  git(repo, "remote", "add", "origin", remote);
  metadataWatchGate.resolve();

  await expect
    .poll(async () => (await service.getSnapshot(repo, { includeForge: false })).git.remoteUrl, {
      timeout: 10_000,
    })
    .toBe(remote);
}, 30_000);

test("committing on the same branch before the Git metadata watcher starts updates headSha in the cached snapshot", async () => {
  const root = createTempDirSync("paseo-git-commit-gap-");
  const repo = path.join(root, "repo");
  mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  git("add", ".");
  git("commit", "-m", "base");
  const initialHead = git("rev-parse", "HEAD");
  const observer = createFileObserver();
  const metadataWatchGate = Promise.withResolvers<void>();
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: {
      runGitFetch: async () => ({ changes: [], failures: [] }),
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
  });

  expect((await service.getSnapshot(repo, { includeForge: false })).git.headSha).toBe(initialHead);
  writeFileSync(path.join(repo, "README.md"), "second\n");
  git("add", "README.md");
  git("commit", "-m", "second");
  const nextHead = git("rev-parse", "HEAD");
  metadataWatchGate.resolve();

  await expect
    .poll(async () => (await service.getSnapshot(repo, { includeForge: false })).git.headSha, {
      timeout: 10_000,
    })
    .toBe(nextHead);
}, 30_000);

function createCheckoutWithOrigin(origin: string): string {
  const root = createTempDirSync("paseo-forge-web-");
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
    snapshot: await service.getSnapshot(repo, {
      includeForge: true,
      force: true,
      reason: "forge-web-test",
    }),
  };
}

async function expectForgeWebEventually(
  service: WorkspaceGitServiceImpl,
  repo: string,
  expected: { host: string; referenceRepository?: string; scheme?: string },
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
  const before = await service.getSnapshot(repo, {
    includeForge: true,
    force: true,
    reason: "forge-web-test",
  });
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
      runGitFetch: async () => ({ changes: [], failures: [] }),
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

  const failed = await service.getSnapshot(repo, {
    includeForge: true,
    force: true,
    reason: "forge-web-test",
  });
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
  const forced = await service.getSnapshot(repo, {
    includeForge: true,
    force: true,
    reason: "forge-web-test",
  });
  expect(forced.forgeWeb).toEqual({ host: "github.com", referenceRepository: "main-owner/repo" });
}, 30_000);

test("a failed scheme lookup for a self-hosted GitLab remote is retried and then publishes http", async () => {
  const repo = createCheckoutWithOrigin("git@gitlab.example.com:group/project.git");
  let nowMs = Date.parse("2026-01-01T00:00:00Z");
  let projectCalls = 0;
  let pollStatus: ((status: null) => void) | undefined;
  const gitlab = createGitLabService({
    resolveGlabPath: async () => "glab",
    runner: async (args) => {
      if (args[0] === "api" && args[1] === "projects/group%2Fproject") {
        projectCalls += 1;
        if (projectCalls === 2) {
          throw new Error("request timed out");
        }
        return {
          stdout: JSON.stringify({
            path_with_namespace: "group/project",
            web_url: "http://gitlab.example.com/group/project",
            forked_from_project: { path_with_namespace: "upstream/project" },
          }),
          stderr: "",
        };
      }
      return { stdout: "null", stderr: "" };
    },
  });
  // GitLab has no retain-poll hook: wrap the real service the way the
  // failed-parent test wraps GitHub, so the test can drive the poll that
  // queues a due forge-web retry.
  const gitlabWithPoll = Object.assign(Object.create(gitlab), {
    retainCurrentPullRequestStatusPoll: (options: { onStatus?: (status: null) => void }) => {
      pollStatus = options.onStatus;
      return { unsubscribe: () => {} };
    },
  });
  const forgeResolver = createForgeResolver({
    createService: (forge) => (forge === "gitlab" ? gitlabWithPoll : null),
    probeForge: async () => "gitlab",
    resolveSshHostname: async () => null,
  });
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(path.dirname(repo), "home"),
    deps: {
      now: () => new Date(nowMs),
      runGitFetch: async () => ({ changes: [], error: null }),
      forgeResolver,
      resolveSshHostname: async () => null,
    },
  });
  const subscription = service.registerWorkspace({ cwd: repo }, () => {});
  cleanup.push(async () => {
    subscription.unsubscribe();
    await service.dispose();
    gitlab.dispose?.();
  });

  const failed = await service.getSnapshot(repo, {
    includeForge: true,
    force: true,
    reason: "forge-web-test",
  });
  await expect.poll(() => pollStatus, { timeout: 10_000 }).toBeDefined();
  // The reference lookup (first call) succeeds; the scheme lookup (second
  // call) times out, so the published entry must not settle yet.
  await expect.poll(() => projectCalls, { timeout: 10_000 }).toBeGreaterThanOrEqual(2);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(failed.forgeWeb?.host).toBe("gitlab.example.com");

  // Advance past the retry delay and fire the status poll (the only periodic
  // driver), exactly as the failed-parent test above does.
  nowMs += 61_000;
  pollStatus?.(null);

  await expectForgeWebEventually(service, repo, {
    host: "gitlab.example.com",
    referenceRepository: "upstream/project",
    scheme: "http",
  });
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

  await service.getSnapshot(repo, { includeForge: true, force: true, reason: "forge-web-test" });
  await service.getSnapshot(repo, { includeForge: true, force: true, reason: "forge-web-test" });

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

  await service.getSnapshot(repo, { includeForge: true, force: true, reason: "forge-web-test" });
  await lookupStarted.promise;

  holdNextStatusLoad = true;
  const second = service.getSnapshot(repo, {
    includeForge: true,
    force: true,
    reason: "forge-web-test",
  });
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
    await service.getSnapshot(repo, { includeForge: true, force: true, reason: "forge-web-test" });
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
    .getSnapshot(repo, { includeForge: true, force: true, reason: "forge-web-test" })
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

  await service.getSnapshot(repo, { includeForge: true, force: true, reason: "forge-web-test" });
  await expect.poll(() => lookups, { timeout: 10_000 }).toBe(1);
  // Let the failed lookup record its retry time.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await service.getSnapshot(repo, { includeForge: true, force: true, reason: "forge-web-test" });
  await service.getSnapshot(repo, { includeForge: true, force: true, reason: "forge-web-test" });

  expect(lookups).toBe(1);
}, 30_000);

describe("working-tree observation with thousands of ignored directories and wide folders", () => {
  let root = "";
  let repo = "";
  let trackedFile = "";

  beforeAll(async () => {
    root = await createTempDir("paseo-large-ignore-", { cleanup: "manual" });
    repo = path.join(root, "repo");
    mkdirSync(repo, { recursive: true });

    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@paseo.local"], { cwd: repo, stdio: "pipe" });
    execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: repo, stdio: "pipe" });
    writeFileSync(path.join(repo, ".gitignore"), "ig-*/\n");
    const trackedDir = path.join(repo, "wide");
    mkdirSync(trackedDir, { recursive: true });
    trackedFile = path.join(trackedDir, "tracked-0.txt");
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
  }, 60_000);

  afterAll(async () => {
    if (root) {
      await removeTempDir(root);
    }
  }, 60_000);

  test("working-tree observation stays responsive with thousands of ignored directories and wide folders", async () => {
    const service = new WorkspaceGitServiceImpl({
      logger: pino({ enabled: false }),
      paseoHome: path.join(root, "home"),
    });
    cleanup.push(() => service.dispose());

    let notifications = 0;
    const eld = monitorEventLoopDelay({ resolution: 10 });
    eld.enable();
    let watch: Awaited<ReturnType<WorkspaceGitServiceImpl["requestWorkingTreeWatch"]>> | null =
      null;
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
});

test("real git packed-refs rewrites scope refreshes to affected worktrees only", async () => {
  const root = createTempDirSync("paseo-packed-refs-real-");
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const wtA = path.join(root, "wt-a");
  const wtB = path.join(root, "wt-b");
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

  execFileSync("git", ["init", "--bare", "-b", "main", origin], { stdio: "pipe" });
  mkdirSync(repo, { recursive: true });
  runGit(repo, "init", "-b", "main");
  runGit(repo, "config", "user.email", "test@paseo.local");
  runGit(repo, "config", "user.name", "Paseo Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  runGit(repo, "add", ".");
  runGit(repo, "commit", "-m", "base");
  runGit(repo, "remote", "add", "origin", origin);
  runGit(repo, "push", "-u", "origin", "main");
  runGit(repo, "branch", "unused-packed");
  runGit(repo, "worktree", "add", "-b", "feat-a", wtA, "main");
  runGit(repo, "worktree", "add", "-b", "feat-b", wtB, "main");
  writeFileSync(path.join(repo, "EXTRA.md"), "extra\n");
  runGit(repo, "add", "EXTRA.md");
  runGit(repo, "commit", "-m", "advance main");
  const nextSha = runGit(repo, "rev-parse", "HEAD");
  runGit(repo, "pack-refs", "--all");

  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
  });
  const wtSnapshots = { a: [] as string[], b: [] as string[] };
  const subA = service.registerWorkspace({ cwd: wtA }, (snapshot) => {
    wtSnapshots.a.push(snapshot.git.headSha ?? "");
  });
  const subB = service.registerWorkspace({ cwd: wtB }, (snapshot) => {
    wtSnapshots.b.push(snapshot.git.headSha ?? "");
  });
  cleanup.push(async () => {
    subA.unsubscribe();
    subB.unsubscribe();
    await service.dispose();
  });

  startGitCommandMetrics();
  try {
    await Promise.all([
      service.getSnapshot(wtA, { includeForge: false }),
      service.getSnapshot(wtB, { includeForge: false }),
    ]);
    await expect
      .poll(() => service.getMetrics(), { timeout: 10_000 })
      .toMatchObject({
        repositoryTargetCount: 1,
        repositoryWorkspaceLinkCount: 2,
        workspaceObservationSetupInFlightCount: 0,
        workspaceRefreshInFlightCount: 0,
        fetchInFlightCount: 0,
        fileObserver: expect.objectContaining({ activeObservationCount: 3 }),
      });
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    stopGitCommandMetrics();

    // 1. Delete an unrelated packed branch ref and re-pack: neither active worktree should refresh.
    startGitCommandMetrics();
    runGit(repo, "update-ref", "-d", "refs/heads/unused-packed");
    runGit(repo, "pack-refs", "--all");
    await new Promise((resolve) => setTimeout(resolve, 600));
    await waitForGitCommandMetricsIdle({ quietMs: 400, timeoutMs: 10_000 });
    const unusedBranchRefreshCmds = stopGitCommandMetrics().submissions.filter(
      (cmd) =>
        cmd.args[0] !== "for-each-ref" &&
        (realpathSync(cmd.cwd) === wtA || realpathSync(cmd.cwd) === wtB),
    );
    expect(unusedBranchRefreshCmds).toEqual([]);

    // 2. Move only refs/heads/feat-a in packed-refs: only wtA updates, wtB stays idle.
    startGitCommandMetrics();
    runGit(repo, "update-ref", "refs/heads/feat-a", nextSha);
    runGit(repo, "pack-refs", "--all");
    await expect
      .poll(async () => (await service.getSnapshot(wtA, { includeForge: false })).git.headSha, {
        timeout: 10_000,
      })
      .toBe(nextSha);
    await waitForGitCommandMetricsIdle({ quietMs: 400, timeoutMs: 10_000 });
    const moveCmds = stopGitCommandMetrics().submissions;
    const wtARefreshCmds = moveCmds.filter(
      (cmd) => cmd.args[0] !== "for-each-ref" && realpathSync(cmd.cwd) === wtA,
    );
    const wtBRefreshCmds = moveCmds.filter(
      (cmd) => cmd.args[0] !== "for-each-ref" && realpathSync(cmd.cwd) === wtB,
    );
    expect(wtARefreshCmds.length).toBeGreaterThan(0);
    expect(wtBRefreshCmds).toEqual([]);
  } finally {
    try {
      stopGitCommandMetrics();
    } catch {
      // Metrics may already be stopped.
    }
  }
}, 30_000);

test("git push -u and repeat git push refresh only the pushed worktree even before initial fetch or after pack-refs", async () => {
  const root = createTempDirSync("paseo-push-fanout-");
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  const worktrees = Array.from({ length: 5 }, (_, index) => path.join(root, `wt-${index}`));
  const branches = worktrees.map((_, index) => `feat/wt-${index}`);
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

  execFileSync("git", ["init", "--bare", "-b", "main", origin], { stdio: "pipe" });
  mkdirSync(repo, { recursive: true });
  runGit(repo, "init", "-b", "main");
  runGit(repo, "config", "user.email", "test@paseo.local");
  runGit(repo, "config", "user.name", "Paseo Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  runGit(repo, "add", ".");
  runGit(repo, "commit", "-m", "base");
  runGit(repo, "remote", "add", "origin", origin);
  runGit(repo, "push", "-u", "origin", "main");
  for (let index = 0; index < worktrees.length; index += 1) {
    runGit(repo, "worktree", "add", "-b", branches[index]!, worktrees[index]!, "main");
  }
  const realWorktrees = worktrees.map((wt) => realpathSync(wt));
  const [wt0, ...unrelatedWorktrees] = realWorktrees;
  const unrelatedSet = new Set(unrelatedWorktrees);

  // Simulate cold start where background fetch has not populated knownRemoteRefs yet
  // (e.g. offline/auth failure or before first fetch returns remoteRefs).
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    deps: {
      runGitFetch: async () => ({
        changes: null,
        failures: [{ remote: "origin", error: new Error("authentication failed") }],
      }),
    },
  });
  const subscriptions = realWorktrees.map((cwd) => service.registerWorkspace({ cwd }, () => {}));
  cleanup.push(async () => {
    for (const sub of subscriptions) sub.unsubscribe();
    await service.dispose();
  });

  startGitCommandMetrics();
  try {
    await Promise.all(
      realWorktrees.map((cwd) => service.getSnapshot(cwd, { includeForge: false })),
    );
    await expect
      .poll(() => service.getMetrics(), { timeout: 10_000 })
      .toMatchObject({
        repositoryTargetCount: 1,
        repositoryWorkspaceLinkCount: realWorktrees.length,
        workspaceObservationSetupInFlightCount: 0,
        workspaceRefreshInFlightCount: 0,
        fileObserver: expect.objectContaining({
          activeObservationCount: realWorktrees.length + 1,
        }),
      });
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    stopGitCommandMetrics();

    // 1. Cold-start `git push -u` on wt0 (new slashed remote branch + .git/config branch section).
    startGitCommandMetrics();
    writeFileSync(path.join(wt0!, "feature.txt"), "commit 1\n");
    runGit(wt0!, "add", "feature.txt");
    runGit(wt0!, "commit", "-m", "commit 1");
    await expect
      .poll(
        async () =>
          (await service.getSnapshot(wt0!, { includeForge: false })).git.aheadBehind?.ahead,
        { timeout: 10_000 },
      )
      .toBe(1);
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    stopGitCommandMetrics();

    startGitCommandMetrics();
    runGit(wt0!, "push", "-u", "origin", branches[0]!);
    await expect
      .poll(
        async () => (await service.getSnapshot(wt0!, { includeForge: false })).git.aheadOfOrigin,
        { timeout: 10_000 },
      )
      .toBe(0);
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    const firstPushCmds = stopGitCommandMetrics().submissions;
    const firstPushUnrelated = firstPushCmds.filter((cmd) =>
      unrelatedSet.has(realpathSync(cmd.cwd)),
    );
    const firstPushIgnoreScans = firstPushCmds.filter(
      (cmd) =>
        cmd.args[0] === "ls-files" && (cmd.args.includes("-i") || cmd.args.includes("--ignored")),
    );
    expect(firstPushUnrelated).toEqual([]);
    expect(firstPushIgnoreScans).toEqual([]);

    // 2. Cold-start repeat `git push` on wt0 (knownRemoteRefs is STILL null!).
    startGitCommandMetrics();
    writeFileSync(path.join(wt0!, "feature.txt"), "commit 2\n");
    runGit(wt0!, "add", "feature.txt");
    runGit(wt0!, "commit", "-m", "commit 2");
    await expect
      .poll(
        async () => (await service.getSnapshot(wt0!, { includeForge: false })).git.aheadOfOrigin,
        { timeout: 10_000 },
      )
      .toBe(1);
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    stopGitCommandMetrics();

    startGitCommandMetrics();
    runGit(wt0!, "push");
    await expect
      .poll(
        async () => (await service.getSnapshot(wt0!, { includeForge: false })).git.aheadOfOrigin,
        { timeout: 10_000 },
      )
      .toBe(0);
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    const repeatPushCmds = stopGitCommandMetrics().submissions;
    const repeatPushUnrelated = repeatPushCmds.filter((cmd) =>
      unrelatedSet.has(realpathSync(cmd.cwd)),
    );
    expect(repeatPushUnrelated).toEqual([]);

    // 3. After `git pack-refs --all`, a repeat `git push` still refreshes only wt0.
    startGitCommandMetrics();
    runGit(repo, "pack-refs", "--all");
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    writeFileSync(path.join(wt0!, "feature.txt"), "commit 3\n");
    runGit(wt0!, "add", "feature.txt");
    runGit(wt0!, "commit", "-m", "commit 3");
    await expect
      .poll(
        async () => (await service.getSnapshot(wt0!, { includeForge: false })).git.aheadOfOrigin,
        { timeout: 10_000 },
      )
      .toBe(1);
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    stopGitCommandMetrics();

    startGitCommandMetrics();
    runGit(wt0!, "push");
    await expect
      .poll(
        async () => (await service.getSnapshot(wt0!, { includeForge: false })).git.aheadOfOrigin,
        { timeout: 10_000 },
      )
      .toBe(0);
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    const packedRepeatPushCmds = stopGitCommandMetrics().submissions;
    const packedRepeatPushUnrelated = packedRepeatPushCmds.filter((cmd) =>
      unrelatedSet.has(realpathSync(cmd.cwd)),
    );
    expect(packedRepeatPushUnrelated).toEqual([]);

    // 4. Positive case: pushing a new commit to shared base `origin/main` refreshes all dependent worktrees.
    startGitCommandMetrics();
    writeFileSync(path.join(repo, "MAIN.md"), "advance main\n");
    runGit(repo, "add", "MAIN.md");
    runGit(repo, "commit", "-m", "advance main");
    runGit(repo, "push", "origin", "main");
    await expect
      .poll(
        async () =>
          Promise.all(
            realWorktrees.map(
              async (cwd) =>
                (await service.getSnapshot(cwd, { includeForge: false })).git.aheadBehind?.behind,
            ),
          ),
        { timeout: 10_000 },
      )
      .toEqual(realWorktrees.map(() => 1));
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    stopGitCommandMetrics();

    // 5. Positive case: deleting a packed remote ref used only by wt0 refreshes only wt0.
    startGitCommandMetrics();
    runGit(repo, "pack-refs", "--all");
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    stopGitCommandMetrics();

    startGitCommandMetrics();
    runGit(repo, "update-ref", "-d", `refs/remotes/origin/${branches[0]!}`);
    await expect
      .poll(
        async () => (await service.getSnapshot(wt0!, { includeForge: false })).git.aheadOfOrigin,
        { timeout: 10_000 },
      )
      .toBeNull();
    await waitForGitCommandMetricsIdle({ quietMs: 1_500, timeoutMs: 10_000 });
    const packedDeleteCmds = stopGitCommandMetrics().submissions;
    const packedDeleteUnrelated = packedDeleteCmds.filter(
      (cmd) => cmd.args[0] !== "for-each-ref" && unrelatedSet.has(realpathSync(cmd.cwd)),
    );
    expect(packedDeleteUnrelated).toEqual([]);
  } finally {
    try {
      stopGitCommandMetrics();
    } catch {
      // Metrics may already be stopped.
    }
  }
}, 60_000);

test("onWorkspaceStateMayHaveChanged refreshes watched shared refs while watcher events are held", async () => {
  const root = createTempDirSync("paseo-watched-state-change-");
  const bare = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  mkdirSync(bare);
  mkdirSync(repo);
  const runGit = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  runGit(bare, "init", "--bare", "-b", "main");
  runGit(repo, "init", "-b", "main");
  runGit(repo, "config", "user.email", "test@example.com");
  runGit(repo, "config", "user.name", "Test");
  writeFileSync(path.join(repo, "README.md"), "base\n");
  runGit(repo, "add", ".");
  runGit(repo, "commit", "-m", "base");
  runGit(repo, "remote", "add", "origin", bare);
  runGit(repo, "push", "-u", "origin", "main");
  runGit(repo, "branch", "release");
  runGit(repo, "push", "origin", "release");
  runGit(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

  const repoGitDir = realpathSync(path.join(repo, ".git"));
  const realObserver = createFileObserver({ logger: pino({ enabled: false }) });
  let repoWatchSubscribed = false;
  let holdWatcherEvents = false;
  let suppressedOriginHeadEvents = 0;
  const holdingObserver: FileObserver = {
    subscribe: async (directory, callback, options) => {
      const subscription = await realObserver.subscribe(
        directory,
        (error, events) => {
          if (holdWatcherEvents) {
            for (const event of events) {
              const normalizedPath = event.path.replaceAll("\\", "/");
              if (
                normalizedPath.endsWith("/refs/remotes/origin") ||
                normalizedPath.includes("/refs/remotes/origin/")
              ) {
                suppressedOriginHeadEvents += 1;
              }
            }
            return;
          }
          callback(error, events);
        },
        options,
      );
      if (realpathSync(directory) === repoGitDir) {
        repoWatchSubscribed = true;
      }
      return subscription;
    },
    getDiagnostics: () => realObserver.getDiagnostics(),
    close: () => realObserver.close(),
  };

  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: path.join(root, "home"),
    fileObserver: holdingObserver,
  });
  const baseRefs: Array<string | null> = [];
  const subscription = service.registerWorkspace({ cwd: repo }, (snapshot) => {
    baseRefs.push(snapshot.git.baseRef);
  });
  cleanup.push(async () => {
    subscription.unsubscribe();
    await service.dispose();
  });

  startGitCommandMetrics();
  const initial = await service.getSnapshot(repo, { includeForge: false });
  expect(initial.git.baseRef).toBe("main");
  await expect.poll(() => repoWatchSubscribed, { timeout: 10_000 }).toBe(true);
  await waitForGitCommandMetricsIdle({ quietMs: 300, timeoutMs: 10_000 });
  stopGitCommandMetrics();

  // Hold all filesystem watcher events so the only path that can see the updated remote HEAD
  // is `onWorkspaceStateMayHaveChanged` invalidating the watched shared refs snapshot.
  holdWatcherEvents = true;
  const deliveredBefore = baseRefs.length;
  runGit(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/release");
  service.onWorkspaceStateMayHaveChanged(repo);

  await expect
    .poll(() => baseRefs.slice(deliveredBefore), { timeout: 10_000 })
    .toContain("release");
  const after = await service.getSnapshot(repo, { includeForge: false });
  expect(after.git.baseRef).toBe("release");
  // Prove the real `.git` watcher observed `refs/remotes/origin/HEAD` and our wrapper suppressed it.
  await expect.poll(() => suppressedOriginHeadEvents, { timeout: 5_000 }).toBeGreaterThan(0);
}, 30_000);

async function runObservationMeasurement() {
  const script = fileURLToPath(
    new URL("../../scripts/measure-git-observation.ts", import.meta.url),
  );
  const root = await createTempDir("paseo-measurement-test-");
  cleanup.push(() => removeTempDir(root));
  const actualTemp = path.join(root, "actual");
  const aliasedTemp = path.join(root, "alias");
  const savedReport = path.join(root, "saved.json");
  writeFileSync(savedReport, "saved");
  vi.stubEnv("PASEO_GIT_OBSERVATION_REPORT", savedReport);
  const gitConfig = path.join(root, "gitconfig");
  writeFileSync(
    gitConfig,
    "[commit]\n  gpgsign = true\n[gpg]\n  program = missing-fixture-signer\n",
  );
  vi.stubEnv("GIT_CONFIG_GLOBAL", gitConfig);
  cleanup.push(async () => {
    vi.unstubAllEnvs();
  });
  mkdirSync(actualTemp);
  symlinkSync(actualTemp, aliasedTemp, "junction");
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", script], {
    env: {
      ...createIsolatedGitEnv(),
      // A device path disables checkout topology caching.
      GIT_CONFIG_GLOBAL: "",
      PASEO_GIT_OBSERVATION_REPORT: "",
      TMPDIR: aliasedTemp,
      TMP: aliasedTemp,
      TEMP: aliasedTemp,
    },
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  const summary = stdout
    .split("\n")
    .find((line) => line.startsWith("GIT_OBSERVATION_MEASUREMENT "));
  if (!summary) throw new Error("Missing Git observation summary");
  const phase = z.object({
    gitCommands: z.number(),
    producers: z.object({ structural: z.number(), worktree: z.number() }),
    queueAfter: z.object({ inFlight: z.number(), queued: z.number() }),
  });
  const report = z
    .object({
      phases: z
        .object({
          bootstrap: phase,
          legacyFullRefreshReference: phase,
          idle: phase,
          activeDiff: phase,
          editBurst: phase,
          ignoredStorm: phase,
          degradedBootstrap: phase,
          degradedWatcher: phase,
        })
        .strict(),
    })
    .parse(JSON.parse(summary.slice("GIT_OBSERVATION_MEASUREMENT ".length)));
  return { report, savedReport };
}

test("Git observation measurement separates startup from idle and reaches its degraded summary", async () => {
  const { report, savedReport } = await runObservationMeasurement();
  expect(readFileSync(savedReport, "utf8")).toBe("saved");
  expect(report.phases.idle.gitCommands).toBe(0);
  expect(report.phases.ignoredStorm.gitCommands).toBe(0);
  expect(report.phases.bootstrap.producers.structural).toBeGreaterThanOrEqual(1);
  expect(report.phases.activeDiff.producers.worktree).toBeGreaterThanOrEqual(1);
  expect(report.phases.editBurst.producers.worktree).toBeLessThanOrEqual(2);
  expect(report.phases.degradedWatcher.producers.worktree).toBeGreaterThanOrEqual(1);
  for (const result of Object.values(report.phases)) {
    expect(result.queueAfter).toEqual({ inFlight: 0, queued: 0 });
  }
}, 65_000);
