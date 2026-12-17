import { resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import type {
  WorkspaceObservationStatusSnapshot,
  WorkspaceObservationTarget,
} from "../../workspace-directory.js";
import type { WorkspaceGitRuntimeSnapshot } from "../../workspace-git-service.js";
import { createWorkspaceRuntimeStore } from "../../workspace-runtime-store/index.js";
import { createWorkspaceGitObserverService } from "./workspace-git-observer-service.js";
import {
  createWorkspaceObservationCoordinator,
  type WorkspaceTargetRef,
} from "./workspace-observation-coordinator.js";

const NOW_MS = Date.parse("2026-12-07T12:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function makeDescriptor(
  id: string,
  cwd: string,
  overrides: Partial<WorkspaceDescriptorPayload> = {},
): WorkspaceDescriptorPayload {
  return {
    id,
    projectId: "proj-1",
    projectDisplayName: "repo",
    projectRootPath: cwd,
    workspaceDirectory: cwd,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    createdAt: isoAt(NOW_MS - 30 * DAY_MS),
    updatedAt: isoAt(NOW_MS - 30 * DAY_MS),
    lastUserMessageAt: null,
    pinnedAt: null,
    background: false,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    ...overrides,
  } as WorkspaceDescriptorPayload;
}

function makeSnapshot(
  cwd: string,
  overrides?: {
    git?: Partial<WorkspaceGitRuntimeSnapshot["git"]>;
    forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]>;
  },
): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: null,
      worktreeRelativeCwd: null,
      currentBranch: "feature",
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: true,
      isDirty: false,
      baseRef: "main",
      defaultBaseRef: "main",
      baseRefBranch: null,
      aheadBehind: { ahead: 1, behind: 0 },
      upstreamRef: null,
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      upstreamState: "none",
      hasRemote: true,
      pullRemote: "origin",
      pushRemote: "origin",
      firstPushRemote: "origin",
      diffStat: null,
      ...overrides?.git,
    },
    forge: {
      featuresEnabled: true,
      authState: "authenticated",
      forge: "github",
      pullRequest: null,
      error: null,
      ...overrides?.forge,
    },
  };
}

function createDeferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function createHarness(options?: {
  descriptors?: WorkspaceDescriptorPayload[];
  targets?: WorkspaceObservationTarget[];
  statusByWorkspaceId?: Map<string, WorkspaceObservationStatusSnapshot>;
  focusedAgentIds?: string[];
  resolveLiveAgentTarget?: (agentId: string) => WorkspaceTargetRef | null;
  resolveStoredAgentTarget?: (agentId: string) => Promise<WorkspaceTargetRef | null>;
  hasWorkspaceSubscriptions?: boolean;
  wantsCheckoutStatusUpdates?: boolean;
  oneShotRefreshConcurrency?: number;
  refreshWorkspaceSnapshot?: (cwd: string) => Promise<WorkspaceGitRuntimeSnapshot>;
}) {
  const registered: string[] = [];
  const unsubscribed: string[] = [];
  const liveListeners = new Map<string, (snapshot: WorkspaceGitRuntimeSnapshot) => void>();
  const refreshedCwds: string[] = [];
  const emittedOneShotCwds: string[] = [];
  const warnings: unknown[][] = [];
  const runtimeStore = createWorkspaceRuntimeStore();
  let statusCalls = 0;

  let coordinator!: ReturnType<typeof createWorkspaceObservationCoordinator>;

  const observer = createWorkspaceGitObserverService({
    workspaceGitService: {
      registerWorkspace: ({ cwd }, listener) => {
        registered.push(cwd);
        liveListeners.set(cwd, listener);
        return {
          unsubscribe: () => {
            unsubscribed.push(cwd);
            if (liveListeners.get(cwd) === listener) {
              liveListeners.delete(cwd);
            }
          },
        };
      },
    },
    projectConfigStore: {
      observe: () => () => {},
    },
    emitWorkspaceUpdateForCwd: async () => {},
    emitStatusUpdate: () => {},
    onSnapshot: (cwd, snapshot) => {
      coordinator.onLiveSnapshot(cwd, snapshot);
    },
    logger: { warn: (...args: unknown[]) => warnings.push(args) } as never,
  });

  let descriptors = options?.descriptors ?? [];
  let focusedAgentIds = options?.focusedAgentIds ?? [];
  const statusByWorkspaceId = options?.statusByWorkspaceId ?? new Map();

  coordinator = createWorkspaceObservationCoordinator({
    observer,
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
    hasWorkspaceSubscriptions: () => options?.hasWorkspaceSubscriptions ?? true,
    wantsCheckoutStatusUpdates: () => options?.wantsCheckoutStatusUpdates ?? false,
    listSubscriptionDescriptors: () => descriptors,
    listObservationTargets: async () => options?.targets ?? [],
    listObservationStatusByWorkspaceId: async () => {
      statusCalls += 1;
      return statusByWorkspaceId;
    },
    listFocusedAgentIds: () => focusedAgentIds,
    listFocusedTerminals: () => [],
    listSubscribedTimelineAgentIds: () => [],
    resolveLiveAgentTarget: options?.resolveLiveAgentTarget ?? (() => null),
    resolveStoredAgentTarget: options?.resolveStoredAgentTarget ?? (async () => null),
    getRuntimeSnapshot: (cwd) => runtimeStore.get(cwd),
    refreshWorkspaceSnapshot: async (cwd) => {
      refreshedCwds.push(cwd);
      const snapshot = options?.refreshWorkspaceSnapshot
        ? await options.refreshWorkspaceSnapshot(cwd)
        : makeSnapshot(cwd);
      runtimeStore.set(snapshot);
      return snapshot;
    },
    onOneShotSnapshot: async (cwd) => {
      emittedOneShotCwds.push(cwd);
    },
    oneShotRefreshConcurrency: options?.oneShotRefreshConcurrency,
  });

  return {
    coordinator,
    runtimeStore,
    registered,
    unsubscribed,
    liveListeners,
    refreshedCwds,
    emittedOneShotCwds,
    warnings,
    statusByWorkspaceId,
    getStatusCalls: () => statusCalls,
    setDescriptors: (next: WorkspaceDescriptorPayload[]) => {
      descriptors = next;
    },
    setFocusedAgentIds: (next: string[]) => {
      focusedAgentIds = next;
    },
    emitLiveSnapshot: (cwd: string, snapshot: WorkspaceGitRuntimeSnapshot) => {
      runtimeStore.set(snapshot);
      liveListeners.get(resolve(cwd))?.(snapshot);
    },
  };
}

describe("createWorkspaceObservationCoordinator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("skips redundant reconciles on steady-state streaming agent_state events and reconciles on status bucket change", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwd = resolve("/repo/stream-ws");
    const h = createHarness({
      descriptors: [makeDescriptor("ws-1", cwd)],
    });

    try {
      h.coordinator.onAgentState({
        id: "agent-1",
        workspaceId: "ws-1",
        lifecycle: "running",
        pendingPermissionCount: 0,
        requiresAttention: false,
        attentionReason: null,
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(h.getStatusCalls()).toBe(1);

      // Repeated streaming state updates with the same (workspaceId, bucket) trigger zero reconciles.
      for (let i = 0; i < 10; i += 1) {
        h.coordinator.onAgentState({
          id: "agent-1",
          workspaceId: "ws-1",
          lifecycle: "running",
          pendingPermissionCount: 0,
          requiresAttention: false,
          attentionReason: null,
        });
      }
      await vi.advanceTimersByTimeAsync(200);
      expect(h.getStatusCalls()).toBe(1);

      // Transitioning to needs_input schedules a fresh reconcile.
      h.coordinator.onAgentState({
        id: "agent-1",
        workspaceId: "ws-1",
        lifecycle: "running",
        pendingPermissionCount: 1,
        requiresAttention: true,
        attentionReason: "permission",
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(h.getStatusCalls()).toBe(2);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("logs stored-agent resolution failures instead of swallowing them silently", async () => {
    const cwd = resolve("/repo/error-ws");
    const h = createHarness({
      descriptors: [makeDescriptor("ws-1", cwd)],
      focusedAgentIds: ["agent-missing"],
      resolveStoredAgentTarget: async () => {
        throw new Error("disk read failed");
      },
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.warnings).toHaveLength(1);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("forgetWorkspace clears both demand lease and active observer in one call", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwd = resolve("/repo/forget-ws");
    const h = createHarness({
      descriptors: [makeDescriptor("ws-forget", cwd)],
    });

    try {
      h.coordinator.touchWorkspace("ws-forget");
      await h.coordinator.reconcileNow();
      expect(h.registered).toEqual([cwd]);
      expect(h.coordinator.isObservingGitCwd(cwd)).toBe(true);

      h.coordinator.forgetWorkspace("ws-forget");
      expect(h.unsubscribed).toEqual([cwd]);
      expect(h.coordinator.isObservingGitCwd(cwd)).toBe(false);

      // Even if descriptor is still listed, the cleared lease does not re-watch the idle workspace.
      await vi.advanceTimersByTimeAsync(200);
      expect(h.registered).toEqual([cwd]);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("reports directory-kind demanded workspaces as observed via isObservingCwd without registering git watchers or queueing git refresh", async () => {
    const dirCwd = resolve("/repo/plain-dir");
    const h = createHarness({
      descriptors: [
        makeDescriptor("ws-dir", dirCwd, {
          projectKind: "directory",
          workspaceKind: "directory",
        }),
      ],
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.registered).toEqual([]);
      expect(h.refreshedCwds).toEqual([]);
      expect(h.coordinator.isObservingCwd(dirCwd)).toBe(false);

      h.coordinator.touchWorkspace("ws-dir");
      await h.coordinator.reconcileNow();
      expect(h.registered).toEqual([]);
      expect(h.refreshedCwds).toEqual([]);
      expect(h.coordinator.isObservingGitCwd(dirCwd)).toBe(false);
      expect(h.coordinator.isObservingCwd(dirCwd)).toBe(true);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("promotes an idle workspace to live watch when one-shot hydration returns pending CI checks and releases it once checks settle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const pendingCwd = resolve("/repo/pending-ci");
    const settledCwd = resolve("/repo/settled-ci");
    const snapshotByCwd = new Map<string, WorkspaceGitRuntimeSnapshot>([
      [
        pendingCwd,
        makeSnapshot(pendingCwd, {
          forge: {
            pullRequest: {
              number: 42,
              url: "https://github.com/acme/repo/pull/42",
              title: "Pending PR",
              state: "open",
              baseRefName: "main",
              headRefName: "feature-pending",
              isMerged: false,
              checksStatus: "pending",
              checks: [{ name: "ci", status: "pending" }],
            },
          },
        }),
      ],
      [
        settledCwd,
        makeSnapshot(settledCwd, {
          forge: {
            pullRequest: {
              number: 43,
              url: "https://github.com/acme/repo/pull/43",
              title: "Settled PR",
              state: "open",
              baseRefName: "main",
              headRefName: "feature-settled",
              isMerged: false,
              checksStatus: "success",
              checks: [{ name: "ci", status: "success" }],
            },
          },
        }),
      ],
    ]);
    const h = createHarness({
      descriptors: [
        makeDescriptor("ws-pending", pendingCwd),
        makeDescriptor("ws-settled", settledCwd),
      ],
      refreshWorkspaceSnapshot: async (cwd) => snapshotByCwd.get(cwd) ?? makeSnapshot(cwd),
    });

    try {
      await h.coordinator.reconcileNow();
      // Neither idle workspace starts with a live file watcher before hydration.
      expect(h.registered).toEqual([]);

      // Let one-shot refreshes complete and trigger immediate promotion for pendingCwd.
      await vi.advanceTimersByTimeAsync(10);
      expect(h.emittedOneShotCwds).toEqual([pendingCwd, settledCwd]);
      expect(h.registered).toEqual([pendingCwd]);
      expect(h.coordinator.isObservingGitCwd(pendingCwd)).toBe(true);
      expect(h.coordinator.isObservingGitCwd(settledCwd)).toBe(false);

      // Checks finish on pendingCwd -> live snapshot settles -> watcher automatically unsubscribes.
      h.emitLiveSnapshot(
        pendingCwd,
        makeSnapshot(pendingCwd, {
          forge: {
            pullRequest: {
              number: 42,
              url: "https://github.com/acme/repo/pull/42",
              title: "Pending PR",
              state: "open",
              baseRefName: "main",
              headRefName: "feature-pending",
              isMerged: false,
              checksStatus: "success",
              checks: [{ name: "ci", status: "success" }],
            },
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(200);
      expect(h.unsubscribed).toEqual([pendingCwd]);
      expect(h.coordinator.isObservingGitCwd(pendingCwd)).toBe(false);

      // Re-reconciling is idempotent: neither hydrated workspace is re-queued.
      await h.coordinator.reconcileNow();
      expect(h.refreshedCwds).toEqual([pendingCwd, settledCwd]);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("focusing a workspace at the back of the one-shot queue removes it immediately and promotes it to live watch", async () => {
    const cwdA = resolve("/repo/a");
    const cwdB = resolve("/repo/b");
    const cwdC = resolve("/repo/c");
    const deferredByCwd = new Map<
      string,
      ReturnType<typeof createDeferred<WorkspaceGitRuntimeSnapshot>>
    >();

    const h = createHarness({
      oneShotRefreshConcurrency: 1,
      descriptors: [
        makeDescriptor("ws-a", cwdA, { updatedAt: isoAt(NOW_MS - HOUR_MS) }),
        makeDescriptor("ws-b", cwdB, { updatedAt: isoAt(NOW_MS - 2 * HOUR_MS) }),
        makeDescriptor("ws-c", cwdC, { updatedAt: isoAt(NOW_MS - 3 * HOUR_MS) }),
      ],
      resolveLiveAgentTarget: (agentId) =>
        agentId === "agent-c" ? { workspaceId: "ws-c", cwd: cwdC } : null,
      refreshWorkspaceSnapshot: (cwd) => {
        const deferred = createDeferred<WorkspaceGitRuntimeSnapshot>();
        deferredByCwd.set(cwd, deferred);
        return deferred.promise;
      },
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.refreshedCwds).toEqual([cwdA]);
      expect(h.coordinator.getMetrics().oneShotRefresh).toEqual({
        activeCount: 1,
        pendingCount: 2,
      });

      // Focus ws-c (at the back of the queue): immediately promoted to live watch and dropped from queue.
      h.setFocusedAgentIds(["agent-c"]);
      await h.coordinator.reconcileNow();

      expect(h.registered).toEqual([cwdC]);
      expect(h.coordinator.isObservingGitCwd(cwdC)).toBe(true);
      expect(h.coordinator.getMetrics().oneShotRefresh).toEqual({
        activeCount: 1,
        pendingCount: 1,
      });

      // Finish A and B: C never runs through the low-priority one-shot queue.
      deferredByCwd.get(cwdA)!.resolve(makeSnapshot(cwdA));
      await vi.waitFor(() => expect(h.refreshedCwds).toEqual([cwdA, cwdB]));
      deferredByCwd.get(cwdB)!.resolve(makeSnapshot(cwdB));
      await vi.waitFor(() =>
        expect(h.coordinator.getMetrics().oneShotRefresh).toEqual({
          activeCount: 0,
          pendingCount: 0,
        }),
      );
      expect(h.refreshedCwds).toEqual([cwdA, cwdB]);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("retains live watch on running -> attention transition only when CI checks are pending, otherwise releases watcher and preserves snapshot", async () => {
    const settledCwd = resolve("/repo/run-to-settled");
    const pendingCwd = resolve("/repo/run-to-pending");

    const h = createHarness({
      descriptors: [
        makeDescriptor("ws-settled", settledCwd),
        makeDescriptor("ws-pending", pendingCwd),
      ],
      statusByWorkspaceId: new Map<string, WorkspaceObservationStatusSnapshot>([
        [
          "ws-settled",
          {
            status: "running",
            hasRunningActivity: true,
            activityAt: isoAt(NOW_MS),
            updatedAt: isoAt(NOW_MS),
            lastUserMessageAt: isoAt(NOW_MS),
          },
        ],
        [
          "ws-pending",
          {
            status: "running",
            hasRunningActivity: true,
            activityAt: isoAt(NOW_MS),
            updatedAt: isoAt(NOW_MS),
            lastUserMessageAt: isoAt(NOW_MS),
          },
        ],
      ]),
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.registered).toEqual([pendingCwd, settledCwd]);

      // Live snapshots arrive while running.
      h.emitLiveSnapshot(settledCwd, makeSnapshot(settledCwd));
      h.emitLiveSnapshot(
        pendingCwd,
        makeSnapshot(pendingCwd, {
          forge: {
            pullRequest: {
              number: 99,
              url: "https://github.com/acme/repo/pull/99",
              title: "Opened by agent",
              state: "open",
              baseRefName: "main",
              headRefName: "agent-pr",
              isMerged: false,
              checksStatus: "pending",
              checks: [{ name: "build", status: "pending" }],
            },
          },
        }),
      );

      // Both agents finish their turns (running -> attention).
      h.statusByWorkspaceId.set("ws-settled", {
        status: "attention",
        hasRunningActivity: false,
        activityAt: isoAt(NOW_MS),
        updatedAt: isoAt(NOW_MS),
        lastUserMessageAt: isoAt(NOW_MS),
      });
      h.statusByWorkspaceId.set("ws-pending", {
        status: "attention",
        hasRunningActivity: false,
        activityAt: isoAt(NOW_MS),
        updatedAt: isoAt(NOW_MS),
        lastUserMessageAt: isoAt(NOW_MS),
      });

      await h.coordinator.reconcileNow();

      // ws-settled cleanly releases its file watcher, keeps its cached snapshot, and is not re-queued.
      expect(h.unsubscribed).toEqual([settledCwd]);
      expect(h.runtimeStore.get(settledCwd)).not.toBeNull();
      expect(h.refreshedCwds).toEqual([]);

      // ws-pending retains live observation until CI checks settle.
      expect(h.coordinator.isObservingGitCwd(pendingCwd)).toBe(true);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("reconcileNow is idempotent after hydration or refresh errors and dispose cancels pending work", async () => {
    const okCwd = resolve("/repo/idempotent-ok");
    const failCwd = resolve("/repo/idempotent-fail");
    const slowCwd = resolve("/repo/dispose-slow");
    const pendingSlow = createDeferred<WorkspaceGitRuntimeSnapshot>();
    const refreshHandlerByCwd = new Map<string, () => Promise<WorkspaceGitRuntimeSnapshot>>([
      [okCwd, async () => makeSnapshot(okCwd)],
      [
        failCwd,
        async () => {
          throw new Error("corrupt repo");
        },
      ],
      [slowCwd, () => pendingSlow.promise],
    ]);

    const h = createHarness({
      oneShotRefreshConcurrency: 1,
      descriptors: [
        makeDescriptor("ws-ok", okCwd, { updatedAt: isoAt(NOW_MS - HOUR_MS) }),
        makeDescriptor("ws-fail", failCwd, { updatedAt: isoAt(NOW_MS - 2 * HOUR_MS) }),
      ],
      refreshWorkspaceSnapshot: (cwd) =>
        refreshHandlerByCwd.get(cwd)?.() ?? Promise.resolve(makeSnapshot(cwd)),
    });

    await h.coordinator.reconcileNow();
    await vi.waitFor(() =>
      expect(h.coordinator.getMetrics().oneShotRefresh).toEqual({
        activeCount: 0,
        pendingCount: 0,
      }),
    );
    expect(h.refreshedCwds).toEqual([okCwd, failCwd]);
    expect(h.warnings).toHaveLength(1);

    // Repeated reconcileNow() does not re-queue either the hydrated or failed cwd.
    await h.coordinator.reconcileNow();
    await h.coordinator.reconcileNow();
    expect(h.refreshedCwds).toEqual([okCwd, failCwd]);

    // Adding a slow workspace and disposing cancels pending work with no stale emissions.
    const neverStartedCwd = resolve("/repo/never-started");
    h.setDescriptors([
      makeDescriptor("ws-ok", okCwd, { updatedAt: isoAt(NOW_MS - HOUR_MS) }),
      makeDescriptor("ws-slow", slowCwd, { updatedAt: isoAt(NOW_MS - 3 * HOUR_MS) }),
      makeDescriptor("ws-never", neverStartedCwd, { updatedAt: isoAt(NOW_MS - 4 * HOUR_MS) }),
    ]);
    await h.coordinator.reconcileNow();
    expect(h.coordinator.getMetrics().oneShotRefresh).toEqual({ activeCount: 1, pendingCount: 1 });

    h.coordinator.dispose();
    pendingSlow.resolve(makeSnapshot(slowCwd));
    await vi.waitFor(() =>
      expect(h.coordinator.getMetrics().oneShotRefresh).toEqual({
        activeCount: 0,
        pendingCount: 0,
      }),
    );
    expect(h.refreshedCwds).toEqual([okCwd, failCwd, slowCwd]);
    expect(h.emittedOneShotCwds).toEqual([okCwd]);
  });

  test("lets authoritative persisted pin and background flags override stale subscription descriptors", async () => {
    const pinnedCwd = resolve("/repo/pinned-stale-sub");
    const unpinnedCwd = resolve("/repo/unpinned-newer");
    const bgCwd = resolve("/repo/bg-stale-sub");
    const h = createHarness({
      wantsCheckoutStatusUpdates: true,
      oneShotRefreshConcurrency: 1,
      descriptors: [
        makeDescriptor("ws-pinned", pinnedCwd, {
          pinnedAt: null,
          background: false,
          updatedAt: isoAt(NOW_MS - 3 * DAY_MS),
        }),
        makeDescriptor("ws-unpinned", unpinnedCwd, {
          pinnedAt: null,
          background: false,
          updatedAt: isoAt(NOW_MS - HOUR_MS),
        }),
        makeDescriptor("ws-bg", bgCwd, {
          pinnedAt: null,
          background: false,
          status: "running",
          updatedAt: isoAt(NOW_MS - HOUR_MS),
        }),
      ],
      targets: [
        {
          id: "ws-pinned",
          workspaceDirectory: pinnedCwd,
          workspaceKind: "local_checkout",
          background: false,
          pinnedAt: isoAt(NOW_MS - HOUR_MS),
          createdAt: isoAt(NOW_MS - 3 * DAY_MS),
          updatedAt: isoAt(NOW_MS - 3 * DAY_MS),
        },
        {
          id: "ws-unpinned",
          workspaceDirectory: unpinnedCwd,
          workspaceKind: "local_checkout",
          background: false,
          pinnedAt: null,
          createdAt: isoAt(NOW_MS - HOUR_MS),
          updatedAt: isoAt(NOW_MS - HOUR_MS),
        },
        {
          id: "ws-bg",
          workspaceDirectory: bgCwd,
          workspaceKind: "local_checkout",
          background: true,
          pinnedAt: null,
          createdAt: isoAt(NOW_MS - HOUR_MS),
          updatedAt: isoAt(NOW_MS - HOUR_MS),
        },
      ],
    });

    try {
      await h.coordinator.reconcileNow();
      await vi.waitFor(() =>
        expect(h.coordinator.getMetrics().oneShotRefresh).toEqual({
          activeCount: 0,
          pendingCount: 0,
        }),
      );
      // Authoritative background=true keeps ws-bg out of live watch and one-shot refresh.
      expect(h.registered).toEqual([]);
      // Authoritative pinnedAt prioritizes ws-pinned ahead of newer unpinned workspace in one-shot queue.
      expect(h.refreshedCwds).toEqual([pinnedCwd, unpinnedCwd]);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("prunes completed hydration markers when a workspace is removed so a re-added workspace at the same cwd hydrates", async () => {
    const reusedCwd = resolve("/repo/reused-cwd");
    const h = createHarness({
      descriptors: [makeDescriptor("ws-old", reusedCwd)],
    });

    try {
      await h.coordinator.reconcileNow();
      await vi.waitFor(() => expect(h.refreshedCwds).toEqual([reusedCwd]));

      // Remove the workspace and clear the shared runtime store (matching bootstrap.ts).
      h.setDescriptors([]);
      h.runtimeStore.remove(reusedCwd);
      await h.coordinator.reconcileNow();

      // Re-add a new workspace at the same directory -> must hydrate cleanly.
      h.setDescriptors([makeDescriptor("ws-new", reusedCwd)]);
      await h.coordinator.reconcileNow();
      await vi.waitFor(() => expect(h.refreshedCwds).toEqual([reusedCwd, reusedCwd]));
    } finally {
      h.coordinator.dispose();
    }
  });

  test("emits an already-hydrated shared runtime snapshot to a session whose bootstrap descriptor lacked Git/Forge data without re-running getSnapshot", async () => {
    const sharedCwd = resolve("/repo/shared-hydrated");
    const h = createHarness({
      descriptors: [makeDescriptor("ws-shared", sharedCwd)],
    });

    // Simulate another session hydrating the shared runtime store before this session reconciles.
    h.runtimeStore.set(makeSnapshot(sharedCwd));

    try {
      await h.coordinator.reconcileNow();
      await vi.waitFor(() => expect(h.emittedOneShotCwds).toEqual([sharedCwd]));
      // Zero duplicate getSnapshot calls because the shared store already had the hydrated snapshot.
      expect(h.refreshedCwds).toEqual([]);

      // Subsequent reconciles do not re-emit the same shared snapshot repeatedly.
      await h.coordinator.reconcileNow();
      expect(h.emittedOneShotCwds).toEqual([sharedCwd]);
    } finally {
      h.coordinator.dispose();
    }
  });
});
