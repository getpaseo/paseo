import { resolve } from "node:path";
import type pino from "pino";
import { describe, expect, test } from "vitest";
import type { ProjectConfigStore } from "../../../utils/paseo-config-file.js";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import type {
  WorkspaceGitListener,
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
} from "../../workspace-git-service.js";
import { createWorkspaceGitObserverService } from "./workspace-git-observer-service.js";

// Watch targets are keyed by resolve(cwd), which is platform-dependent (POSIX vs Windows
// drive paths). Resolve the test cwds the same way so assertions hold on every platform.
const WS1 = resolve("/repo/ws1");
const WS2 = resolve("/repo/ws2");

// The service reads only WorkspaceGitService.registerWorkspace, ProjectConfigStore.observe,
// plus a handful of injected session callbacks. The harness below implements exactly those
// slices as in-memory adapters. No mocks — the seams are the injected ports.

function makeDescriptor(overrides: {
  id: string;
  workspaceDirectory: string;
  projectRootPath?: string;
  projectKind?: string;
  workspaceKind?: "directory" | "local_checkout" | "worktree";
  name?: string | null;
  currentBranch?: string | null;
  diffStat?: { additions: number; deletions: number } | null;
}): WorkspaceDescriptorPayload {
  return {
    id: overrides.id,
    workspaceDirectory: overrides.workspaceDirectory,
    projectRootPath: overrides.projectRootPath ?? overrides.workspaceDirectory,
    projectKind: overrides.projectKind ?? "git",
    workspaceKind: overrides.workspaceKind ?? "local_checkout",
    name: overrides.name ?? null,
    ...(overrides.currentBranch !== undefined
      ? { gitRuntime: { currentBranch: overrides.currentBranch } }
      : {}),
    diffStat: overrides.diffStat ?? null,
  } as unknown as WorkspaceDescriptorPayload;
}

function makeSnapshot(cwd: string, currentBranch: string | null): WorkspaceGitRuntimeSnapshot {
  return { cwd, git: { currentBranch } } as unknown as WorkspaceGitRuntimeSnapshot;
}

function flushMicrotasks(): Promise<void> {
  return new Promise((done) => setImmediate(done));
}

interface ObservedSnapshotCallback {
  cwd: string;
  branch: string | null;
}

function buildHarness(opts: { emitCwdRejects?: boolean } = {}) {
  const listeners = new Map<string, WorkspaceGitListener>();
  const forgeListeners = new Map<string, WorkspaceGitListener>();
  const registerCalls: string[] = [];
  const unsubscribeCalls: string[] = [];
  const forgeRegisterCalls: string[] = [];
  const forgeUnsubscribeCalls: string[] = [];
  const lifecycleEvents: string[] = [];
  const snapshotCallbacks: ObservedSnapshotCallback[] = [];
  const emitCwdCalls: string[] = [];
  const statusCalls: ObservedSnapshotCallback[] = [];
  const branchChanges: Array<[string, string | null, string | null]> = [];
  const warnCalls: unknown[][] = [];
  const configWatchCalls: string[] = [];
  const configUnwatchCalls: string[] = [];
  const configListeners = new Map<string, () => void>();

  const projectConfigStore: Pick<ProjectConfigStore, "observe"> = {
    observe({ repoRoot, onChange }) {
      configWatchCalls.push(repoRoot);
      configListeners.set(repoRoot, onChange);
      return () => {
        configUnwatchCalls.push(repoRoot);
        if (configListeners.get(repoRoot) === onChange) {
          configListeners.delete(repoRoot);
        }
      };
    },
  };

  const workspaceGitService: Pick<WorkspaceGitService, "registerWorkspace" | "observeForge"> = {
    registerWorkspace({ cwd }, listener) {
      registerCalls.push(cwd);
      lifecycleEvents.push(`register:${cwd}`);
      listeners.set(cwd, listener);
      return {
        unsubscribe() {
          unsubscribeCalls.push(cwd);
          lifecycleEvents.push(`unregister:${cwd}`);
          listeners.delete(cwd);
        },
      };
    },
    observeForge({ cwd }, listener) {
      forgeRegisterCalls.push(cwd);
      lifecycleEvents.push(`forge-register:${cwd}`);
      forgeListeners.set(cwd, listener);
      return {
        unsubscribe() {
          forgeUnsubscribeCalls.push(cwd);
          lifecycleEvents.push(`forge-unregister:${cwd}`);
          forgeListeners.delete(cwd);
        },
      };
    },
  };

  const service = createWorkspaceGitObserverService({
    workspaceGitService,
    projectConfigStore,
    emitWorkspaceUpdateForCwd: async (cwd) => {
      emitCwdCalls.push(cwd);
      if (opts.emitCwdRejects) {
        throw new Error("emit boom");
      }
    },
    emitStatusUpdate: (cwd, snapshot) => {
      statusCalls.push({ cwd, branch: snapshot.git.currentBranch ?? null });
    },
    onSnapshot: (cwd, snapshot) => {
      snapshotCallbacks.push({ cwd, branch: snapshot.git.currentBranch ?? null });
    },
    onBranchChanged: (workspaceId, oldBranch, newBranch) => {
      branchChanges.push([workspaceId, oldBranch, newBranch]);
    },
    logger: { warn: (...args: unknown[]) => warnCalls.push(args) } as unknown as pino.Logger,
  });

  function emitSnapshot(cwd: string, branch: string | null): void {
    const listener = listeners.get(cwd);
    if (!listener) {
      throw new Error(`no listener registered for ${cwd}`);
    }
    listener(makeSnapshot(cwd, branch));
  }

  function emitForgeSnapshot(cwd: string, branch: string | null): void {
    const listener = forgeListeners.get(cwd);
    if (!listener) {
      throw new Error(`no forge listener registered for ${cwd}`);
    }
    listener(makeSnapshot(cwd, branch));
  }

  function changeConfig(cwd: string): void {
    const listener = configListeners.get(cwd);
    if (!listener) {
      throw new Error(`no paseo.json listener registered for ${cwd}`);
    }
    listener();
  }

  return {
    service,
    emitSnapshot,
    emitForgeSnapshot,
    changeConfig,
    configWatchCalls,
    configUnwatchCalls,
    registerCalls,
    unsubscribeCalls,
    forgeRegisterCalls,
    forgeUnsubscribeCalls,
    lifecycleEvents,
    snapshotCallbacks,
    emitCwdCalls,
    statusCalls,
    branchChanges,
    warnCalls,
  };
}

describe("syncObservers", () => {
  test("registers a WorkspaceGitService subscription for a git workspace", () => {
    const h = buildHarness();
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    expect(h.registerCalls).toEqual([WS1]);
  });

  test("does not register a non-git workspace", () => {
    const h = buildHarness();
    h.service.syncObservers([
      makeDescriptor({
        id: "ws1",
        workspaceDirectory: WS1,
        projectKind: "directory",
        workspaceKind: "directory",
      }),
    ]);
    expect(h.registerCalls).toEqual([]);
  });

  test("registers a Git workspace even when its owning project is non-Git", () => {
    const h = buildHarness();
    h.service.syncObservers([
      makeDescriptor({ id: "ws1", workspaceDirectory: WS1, projectKind: "non_git" }),
    ]);
    expect(h.registerCalls).toEqual([WS1]);
  });

  test("is idempotent — re-syncing the same git workspace does not re-register", () => {
    const h = buildHarness();
    const descriptor = makeDescriptor({ id: "ws1", workspaceDirectory: WS1 });
    h.service.syncObservers([descriptor]);
    h.service.syncObservers([descriptor]);
    expect(h.registerCalls).toEqual([WS1]);
  });

  test("shares one cwd subscription across distinct workspace identities", () => {
    const h = buildHarness();
    h.service.syncObservers([
      makeDescriptor({ id: "ws1", workspaceDirectory: WS1 }),
      makeDescriptor({ id: "ws2", workspaceDirectory: WS1 }),
    ]);
    expect(h.registerCalls).toEqual([WS1]);
  });

  test("tears down the subscription when a git workspace becomes non-git", () => {
    const h = buildHarness();
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    h.service.syncObservers([
      makeDescriptor({
        id: "ws1",
        workspaceDirectory: WS1,
        projectKind: "directory",
        workspaceKind: "directory",
      }),
    ]);
    expect(h.unsubscribeCalls).toEqual([WS1]);
  });

  test("keeps a shared subscription when one sibling becomes non-git", () => {
    const h = buildHarness();
    h.service.syncObservers([
      makeDescriptor({ id: "ws1", workspaceDirectory: WS1 }),
      makeDescriptor({ id: "ws2", workspaceDirectory: WS1 }),
    ]);
    h.service.syncObservers([
      makeDescriptor({
        id: "ws1",
        workspaceDirectory: WS1,
        workspaceKind: "directory",
      }),
    ]);
    expect(h.unsubscribeCalls).toEqual([]);
    h.emitSnapshot(WS1, "feature");
    expect(h.branchChanges).toEqual([["ws2", null, "feature"]]);
  });

  test("reports observer ownership as workspaces are added and removed", () => {
    const h = buildHarness();
    h.service.syncObservers([
      makeDescriptor({ id: "ws1", workspaceDirectory: WS1 }),
      makeDescriptor({ id: "ws2", workspaceDirectory: WS1 }),
      makeDescriptor({ id: "ws3", workspaceDirectory: WS2 }),
    ]);

    expect(h.service.getMetrics()).toEqual({
      watchedDirectoryCount: 2,
      workspaceRecordCount: 3,
      subscriptionCount: 2,
      forgeObservationCount: 0,
    });

    h.service.removeForWorkspaceId("ws1");
    expect(h.service.getMetrics()).toEqual({
      watchedDirectoryCount: 2,
      workspaceRecordCount: 2,
      subscriptionCount: 2,
      forgeObservationCount: 0,
    });

    h.service.dispose();
    expect(h.service.getMetrics()).toEqual({
      watchedDirectoryCount: 0,
      workspaceRecordCount: 0,
      subscriptionCount: 0,
      forgeObservationCount: 0,
    });
  });

  test("reports whether a directory is actively git-observed", () => {
    const h = buildHarness();
    expect(h.service.isObservingGitCwd(WS1)).toBe(false);

    h.service.syncObservers([
      makeDescriptor({
        id: "ws-dir",
        workspaceDirectory: WS1,
        projectKind: "directory",
        workspaceKind: "directory",
      }),
    ]);
    expect(h.service.isObservingGitCwd(WS1)).toBe(false);

    h.service.syncObservers([makeDescriptor({ id: "ws-git", workspaceDirectory: WS1 })]);
    expect(h.service.isObservingGitCwd(WS1)).toBe(true);

    h.service.removeForWorkspaceId("ws-git");
    expect(h.service.isObservingGitCwd(WS1)).toBe(false);
  });
});

describe("git snapshot listener", () => {
  test("fans a snapshot out to branch-change, workspace-update, and status-update", async () => {
    const h = buildHarness();
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    h.emitSnapshot(WS1, "feature");
    await flushMicrotasks();
    expect(h.branchChanges).toEqual([["ws1", null, "feature"]]);
    expect(h.emitCwdCalls).toEqual([WS1]);
    expect(h.statusCalls).toEqual([{ cwd: WS1, branch: "feature" }]);
  });

  test("does not re-fire onBranchChanged when the branch is unchanged", () => {
    const h = buildHarness();
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    h.emitSnapshot(WS1, "feature");
    h.emitSnapshot(WS1, "feature");
    expect(h.branchChanges).toEqual([["ws1", null, "feature"]]);
  });

  test("logs and swallows an emit failure without skipping the status update", async () => {
    const h = buildHarness({ emitCwdRejects: true });
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    expect(() => h.emitSnapshot(WS1, "feature")).not.toThrow();
    expect(h.statusCalls).toEqual([{ cwd: WS1, branch: "feature" }]);
    await flushMicrotasks();
    expect(h.warnCalls).toHaveLength(1);
  });
});

describe("recordDescriptorState", () => {
  test("does not treat a workspace title as a branch change", () => {
    const h = buildHarness();
    const titledMain = makeDescriptor({
      id: "ws1",
      workspaceDirectory: WS1,
      name: "Paseo main",
      currentBranch: "main",
    });
    h.service.syncObservers([titledMain]);

    h.emitSnapshot(WS1, "main");
    h.service.recordDescriptorState("ws1", titledMain);

    expect(h.branchChanges).toEqual([]);
  });

  test("fires onBranchChanged once per branch name transition", () => {
    const h = buildHarness();
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    const feature = makeDescriptor({
      id: "ws1",
      workspaceDirectory: WS1,
      name: "Feature workspace",
      currentBranch: "feature",
    });
    h.service.recordDescriptorState("ws1", feature);
    h.service.recordDescriptorState("ws1", feature);
    expect(h.branchChanges).toEqual([["ws1", null, "feature"]]);
  });

  test("does nothing for an unknown workspace", () => {
    const h = buildHarness();
    h.service.recordDescriptorState(
      "unknown",
      makeDescriptor({ id: "x", workspaceDirectory: "/x" }),
    );
    expect(h.branchChanges).toEqual([]);
  });
});

describe("teardown", () => {
  test("removeForWorkspaceId unsubscribes the matching observer", () => {
    const h = buildHarness();
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    h.service.removeForWorkspaceId("ws1");
    expect(h.unsubscribeCalls).toEqual([WS1]);
  });

  test("removeForWorkspaceId is a no-op for an unknown workspace", () => {
    const h = buildHarness();
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    h.service.removeForWorkspaceId("nope");
    expect(h.unsubscribeCalls).toEqual([]);
  });

  test("keeps a shared cwd subscription until its last workspace is removed", () => {
    const h = buildHarness();
    h.service.syncObservers([
      makeDescriptor({ id: "ws1", workspaceDirectory: WS1, name: "Main", currentBranch: "main" }),
      makeDescriptor({ id: "ws2", workspaceDirectory: WS1, name: "Main", currentBranch: "main" }),
    ]);

    h.emitSnapshot(WS1, "feature");
    h.service.removeForWorkspaceId("ws1");
    expect(h.unsubscribeCalls).toEqual([]);

    h.emitSnapshot(WS1, "next");
    expect(h.branchChanges).toEqual([
      ["ws1", "main", "feature"],
      ["ws2", "main", "feature"],
      ["ws2", "feature", "next"],
    ]);

    h.service.removeForWorkspaceId("ws2");
    expect(h.unsubscribeCalls).toEqual([WS1]);
    expect(() => h.emitSnapshot(WS1, "x")).toThrow();
  });

  test("dispose releases every live subscription", () => {
    const h = buildHarness();
    h.service.syncObservers([
      makeDescriptor({ id: "ws1", workspaceDirectory: WS1 }),
      makeDescriptor({ id: "ws2", workspaceDirectory: WS2 }),
    ]);
    h.service.dispose();
    expect(h.unsubscribeCalls.sort()).toEqual([WS1, WS2]);
  });

  test("dispose clears watch targets so post-teardown lookups find nothing", () => {
    const h = buildHarness();
    h.service.syncObservers([makeDescriptor({ id: "ws1", workspaceDirectory: WS1 })]);
    h.service.dispose();
    const descriptor = makeDescriptor({ id: "ws1", workspaceDirectory: WS1, name: "main" });
    h.service.recordDescriptorState("ws1", descriptor);
    expect(h.branchChanges).toEqual([]);
  });
});

describe("paseo.json observation", () => {
  const sourceRoot = resolve("/repo/source");
  const dependent = (id: string, cwd: string, root = sourceRoot) =>
    makeDescriptor({
      id,
      workspaceDirectory: cwd,
      projectRootPath: root,
      workspaceKind: "worktree",
    });

  test("refreshes dependent worktrees when only the source config changes", async () => {
    const h = buildHarness();
    h.service.syncObservers([dependent("ws1", WS1), dependent("ws2", WS2)]);
    expect(h.configWatchCalls).toEqual([WS1, sourceRoot, WS2]);
    expect(h.registerCalls).toEqual([WS1, WS2]);
    expect(h.emitCwdCalls).toEqual([]);

    h.changeConfig(sourceRoot);
    await flushMicrotasks();
    expect(h.emitCwdCalls).toEqual([WS1, WS2]);
    expect(h.statusCalls).toEqual([]);
    h.changeConfig(WS1);
    await flushMicrotasks();
    expect(h.emitCwdCalls).toEqual([WS1, WS2, WS1]);

    h.service.removeForWorkspaceId("ws1");
    expect(h.configUnwatchCalls).toEqual([WS1]);
    h.changeConfig(sourceRoot);
    await flushMicrotasks();
    expect(h.emitCwdCalls).toEqual([WS1, WS2, WS1, WS2]);
    h.service.removeForWorkspaceId("ws2");
    expect(h.configUnwatchCalls).toEqual([WS1, WS2, sourceRoot]);
  });

  test("shares the source watch with its local workspace until the last dependent leaves", async () => {
    const h = buildHarness();
    h.service.syncObservers([
      makeDescriptor({ id: "source", workspaceDirectory: sourceRoot }),
      dependent("ws1", WS1),
    ]);
    expect(h.configWatchCalls).toEqual([sourceRoot, WS1]);
    h.changeConfig(sourceRoot);
    await flushMicrotasks();
    expect(h.emitCwdCalls).toEqual([sourceRoot, WS1]);
    h.emitCwdCalls.length = 0;
    h.service.removeForWorkspaceId("source");
    expect(h.configUnwatchCalls).toEqual([]);
    expect(h.unsubscribeCalls).toEqual([sourceRoot]);
    h.changeConfig(sourceRoot);
    await flushMicrotasks();
    expect(h.emitCwdCalls).toEqual([WS1]);
    h.service.dispose();
    expect(h.configUnwatchCalls).toEqual([sourceRoot, WS1]);
  });

  test("reconciles source-directory changes without replacing the worktree's own watch", async () => {
    const h = buildHarness();
    h.service.syncObservers([dependent("ws1", WS1)]);
    const nextRoot = resolve("/repo/new-source");
    h.service.reconcileObservers([dependent("ws1", WS1, nextRoot)]);
    expect(h.configUnwatchCalls).toEqual([sourceRoot]);
    expect(h.configWatchCalls).toEqual([WS1, sourceRoot, nextRoot]);
    expect(h.emitCwdCalls).toEqual([]);
    h.changeConfig(nextRoot);
    await flushMicrotasks();
    expect(h.emitCwdCalls).toEqual([WS1]);
    expect(() => h.changeConfig(sourceRoot)).toThrow("no paseo.json listener");
    h.service.dispose();
  });

  test("releases the worktree and source subscriptions when the workspace leaves", () => {
    const h = buildHarness();
    h.service.syncObservers([dependent("ws1", WS1)]);
    h.service.removeForWorkspaceId("ws1");
    expect(h.configUnwatchCalls).toEqual([WS1, sourceRoot]);
  });

  const directory = (id: string, workspaceDirectory: string) =>
    makeDescriptor({
      id,
      workspaceDirectory,
      projectKind: "directory",
      workspaceKind: "directory",
    });

  test("observes paseo.json via ProjectConfigStore for Git and projectless workspaces without a connect-time refresh burst", async () => {
    const h = buildHarness();
    h.service.syncObservers([
      {
        ...directory("ws1", WS1),
        projectId: null,
        projectDisplayName: null,
        projectRootPath: null,
        projectKind: null,
      },
      makeDescriptor({ id: "ws2", workspaceDirectory: WS2 }),
    ]);
    expect(h.configWatchCalls).toEqual([WS1, WS2]);
    expect(h.emitCwdCalls).toEqual([]);

    h.changeConfig(WS1);
    await flushMicrotasks();
    expect(h.emitCwdCalls).toEqual([WS1]);
  });

  test("shares one watch per directory until its last workspace is removed", async () => {
    const h = buildHarness();
    h.service.syncObservers([directory("ws1", WS1), directory("ws2", WS1)]);
    h.service.syncObservers([directory("ws1", WS1)]);
    expect(h.configWatchCalls).toEqual([WS1]);

    h.changeConfig(WS1);
    await flushMicrotasks();
    expect(h.emitCwdCalls).toEqual([WS1]);

    h.service.removeForWorkspaceId("ws1");
    expect(h.configUnwatchCalls).toEqual([]);
    h.service.removeForWorkspaceId("ws2");
    expect(h.configUnwatchCalls).toEqual([WS1]);
  });

  test("moves the watch when a workspace changes directory", () => {
    const h = buildHarness();
    h.service.syncObservers([directory("ws1", WS1)]);
    h.service.syncObservers([directory("ws1", WS2)]);
    expect(h.configUnwatchCalls).toEqual([WS1]);
    expect(h.configWatchCalls).toEqual([WS1, WS2]);
  });

  test("reconcile and dispose release watches", () => {
    const h = buildHarness();
    h.service.syncObservers([directory("ws1", WS1), directory("ws2", WS2)]);

    h.service.reconcileObservers([directory("ws2", WS2)]);
    expect(h.configUnwatchCalls).toEqual([WS1]);
    h.service.dispose();
    expect(h.configUnwatchCalls).toEqual([WS1, WS2]);
  });

  test("logs and swallows an emit failure on paseo.json change", async () => {
    const h = buildHarness({ emitCwdRejects: true });
    h.service.syncObservers([directory("ws1", WS1)]);
    expect(() => h.changeConfig(WS1)).not.toThrow();
    await flushMicrotasks();
    expect(h.warnCalls).toHaveLength(1);
  });
});

describe("Forge-only observation (Mode 2)", () => {
  test("observes Forge-only workspaces with zero registerWorkspace or paseo.json watches and emits updates", async () => {
    const h = buildHarness();
    const ws1 = makeDescriptor({ id: "ws1", workspaceDirectory: WS1 });

    h.service.reconcileObservers([], { forgePoll: [ws1] });

    expect(h.registerCalls).toEqual([]);
    expect(h.configWatchCalls).toEqual([]);
    expect(h.forgeRegisterCalls).toEqual([WS1]);
    expect(h.service.isObservingCwd(WS1)).toBe(false);
    expect(h.service.isObservingGitCwd(WS1)).toBe(false);
    expect(h.service.isObservingForgeCwd(WS1)).toBe(true);
    expect(h.service.getMetrics()).toEqual({
      watchedDirectoryCount: 0,
      workspaceRecordCount: 0,
      subscriptionCount: 0,
      forgeObservationCount: 1,
    });

    h.emitForgeSnapshot(WS1, "feat/pr");
    await flushMicrotasks();

    expect(h.snapshotCallbacks).toEqual([{ cwd: WS1, branch: "feat/pr" }]);
    expect(h.emitCwdCalls).toEqual([WS1]);
    expect(h.statusCalls).toEqual([{ cwd: WS1, branch: "feat/pr" }]);

    h.service.reconcileObservers([], { forgePoll: [] });
    expect(h.forgeUnsubscribeCalls).toEqual([WS1]);
    expect(h.service.isObservingForgeCwd(WS1)).toBe(false);
    expect(h.service.getMetrics().forgeObservationCount).toBe(0);
  });

  test("overlaps registerWorkspace and observeForge during downgrade and upgrade so Forge polling stays uninterrupted", () => {
    const h = buildHarness();
    const ws1 = makeDescriptor({ id: "ws1", workspaceDirectory: WS1 });

    // Mode 1 full watch
    h.service.reconcileObservers([ws1], { forgePoll: [] });
    // Downgrade Mode 1 -> Mode 2: must attach observeForge BEFORE releasing registerWorkspace
    h.service.reconcileObservers([], { forgePoll: [ws1] });
    // Upgrade Mode 2 -> Mode 1: must attach registerWorkspace BEFORE releasing observeForge
    h.service.reconcileObservers([ws1], { forgePoll: [] });

    expect(h.lifecycleEvents).toEqual([
      `register:${WS1}`,
      `forge-register:${WS1}`,
      `unregister:${WS1}`,
      `register:${WS1}`,
      `forge-unregister:${WS1}`,
    ]);

    h.service.dispose();
    expect(h.unsubscribeCalls).toEqual([WS1, WS1]);
    expect(h.forgeUnsubscribeCalls).toEqual([WS1]);
  });
});
