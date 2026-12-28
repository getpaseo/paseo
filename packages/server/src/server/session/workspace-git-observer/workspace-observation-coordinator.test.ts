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

interface TestSnapshotOverrides {
  git?: Partial<WorkspaceGitRuntimeSnapshot["git"]>;
  forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]>;
}

function makeSnapshot(cwd: string, overrides?: TestSnapshotOverrides): WorkspaceGitRuntimeSnapshot {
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

interface CoordinatorHarnessOptions {
  descriptors?: WorkspaceDescriptorPayload[];
  targets?: WorkspaceObservationTarget[];
  statusByWorkspaceId?: Map<string, WorkspaceObservationStatusSnapshot>;
  focusedAgentIds?: string[];
  resolveLiveAgentTarget?: (agentId: string) => WorkspaceTargetRef | null;
  resolveStoredAgentTarget?: (agentId: string) => Promise<WorkspaceTargetRef | null>;
  hasWorkspaceSubscriptions?: boolean;
  wantsCheckoutStatusUpdates?: boolean;
  oneShotRefreshConcurrency?: number;
  transientRetryDelaysMs?: readonly number[];
  runtimeStore?: ReturnType<typeof createWorkspaceRuntimeStore>;
  autoStoreRefreshSnapshot?: boolean;
  refreshWorkspaceSnapshot?: (
    cwd: string,
    options?: { force?: boolean },
  ) => Promise<WorkspaceGitRuntimeSnapshot>;
}

interface RefreshCallRecord {
  cwd: string;
  force: boolean;
}

function createOrderedSteps<T>(steps: Array<() => Promise<T>>): () => Promise<T> {
  let index = 0;
  return () => {
    const step = steps[Math.min(index, steps.length - 1)]!;
    index += 1;
    return step();
  };
}

function createHarness(options?: CoordinatorHarnessOptions) {
  const registered: string[] = [];
  const unsubscribed: string[] = [];
  const forgeRegistered: string[] = [];
  const forgeUnsubscribed: string[] = [];
  const liveListeners = new Map<string, (snapshot: WorkspaceGitRuntimeSnapshot) => void>();
  const forgeListeners = new Map<string, (snapshot: WorkspaceGitRuntimeSnapshot) => void>();
  const refreshedCwds: string[] = [];
  const refreshCalls: RefreshCallRecord[] = [];
  const emittedOneShotCwds: string[] = [];
  const warnings: unknown[][] = [];
  const runtimeStore = options?.runtimeStore ?? createWorkspaceRuntimeStore();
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
      observeForge: ({ cwd }, listener) => {
        forgeRegistered.push(cwd);
        forgeListeners.set(cwd, listener);
        return {
          unsubscribe: () => {
            forgeUnsubscribed.push(cwd);
            if (forgeListeners.get(cwd) === listener) {
              forgeListeners.delete(cwd);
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
    isRuntimeSnapshotStale: (cwd) => runtimeStore.isStale(cwd),
    refreshWorkspaceSnapshot: async (cwd, refreshOptions) => {
      refreshedCwds.push(cwd);
      refreshCalls.push({ cwd, force: refreshOptions?.force === true });
      const snapshot = options?.refreshWorkspaceSnapshot
        ? await options.refreshWorkspaceSnapshot(cwd, refreshOptions)
        : makeSnapshot(cwd);
      if (options?.autoStoreRefreshSnapshot !== false) {
        runtimeStore.set(snapshot);
      }
      return snapshot;
    },
    onOneShotSnapshot: async (cwd) => {
      emittedOneShotCwds.push(cwd);
    },
    oneShotRefreshConcurrency: options?.oneShotRefreshConcurrency,
    transientRetryDelaysMs: options?.transientRetryDelaysMs,
  });

  return {
    coordinator,
    runtimeStore,
    registered,
    unsubscribed,
    forgeRegistered,
    forgeUnsubscribed,
    liveListeners,
    forgeListeners,
    refreshedCwds,
    refreshCalls,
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
    emitForgeSnapshot: (cwd: string, snapshot: WorkspaceGitRuntimeSnapshot) => {
      runtimeStore.set(snapshot);
      forgeListeners.get(resolve(cwd))?.(snapshot);
    },
  };
}

/** A coordinator whose passes all wait on reading one focused agent until the test resolves it. */
function createHeldPassHarness() {
  const agentRead = createDeferred<WorkspaceTargetRef | null>();
  const readStarted = createDeferred<void>();
  let agentReads = 0;
  const h = createHarness({
    descriptors: [makeDescriptor("ws-held", resolve("/repo/held-pass"))],
    focusedAgentIds: ["agent-stored"],
    resolveStoredAgentTarget: () => {
      agentReads += 1;
      readStarted.resolve();
      return agentRead.promise;
    },
  });
  h.coordinator.touchWorkspace("ws-held");
  return { ...h, agentRead, readStarted: readStarted.promise, agentReads: () => agentReads };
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
      // Neither idle workspace starts with a live file watcher or Forge poll before hydration.
      expect(h.registered).toEqual([]);
      expect(h.forgeRegistered).toEqual([]);

      // Let one-shot refreshes complete: both open PRs (pending AND green) attach Mode 2 Forge-only
      // PR polling with ZERO live filesystem watchers!
      await vi.advanceTimersByTimeAsync(10);
      expect(h.emittedOneShotCwds).toEqual([pendingCwd, settledCwd]);
      expect(h.registered).toEqual([]);
      expect(h.forgeRegistered.toSorted()).toEqual([pendingCwd, settledCwd].toSorted());
      expect(h.coordinator.isObservingGitCwd(pendingCwd)).toBe(false);
      expect(h.coordinator.isObservingGitCwd(settledCwd)).toBe(false);
      expect(h.coordinator.isObservingForgeCwd(pendingCwd)).toBe(true);
      expect(h.coordinator.isObservingForgeCwd(settledCwd)).toBe(true);

      // Checks finish on pendingCwd (still open) -> stays in Mode 2 Forge-only poll so merge is caught.
      h.emitForgeSnapshot(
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
      expect(h.forgeUnsubscribed).toEqual([]);
      expect(h.coordinator.isObservingForgeCwd(pendingCwd)).toBe(true);

      // PR merges on pendingCwd -> Forge-only poll automatically tears down cleanly!
      h.emitForgeSnapshot(
        pendingCwd,
        makeSnapshot(pendingCwd, {
          forge: {
            pullRequest: {
              number: 42,
              url: "https://github.com/acme/repo/pull/42",
              title: "Pending PR",
              state: "merged",
              baseRefName: "main",
              headRefName: "feature-pending",
              isMerged: true,
              checksStatus: "success",
              checks: [{ name: "ci", status: "success" }],
            },
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(200);
      expect(h.forgeUnsubscribed).toEqual([pendingCwd]);
      expect(h.coordinator.isObservingForgeCwd(pendingCwd)).toBe(false);
      expect(h.coordinator.isObservingForgeCwd(settledCwd)).toBe(true);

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

  test("running -> attention releases live watchers, runs one forced forge-inclusive flush to discover newly opened PRs, and attaches Mode 2 Forge-only polling", async () => {
    const newPrCwd = resolve("/repo/run-to-new-pr");
    const existingPrCwd = resolve("/repo/run-to-existing-pr");

    const newlyOpenedPrSnapshot = makeSnapshot(newPrCwd, {
      forge: {
        pullRequest: {
          number: 101,
          url: "https://github.com/acme/repo/pull/101",
          title: "Opened right before turn end",
          state: "open",
          baseRefName: "main",
          headRefName: "agent-new-pr",
          isMerged: false,
          checksStatus: "pending",
          checks: [{ name: "ci", status: "pending" }],
        },
      },
    });
    const existingOpenPrSnapshot = makeSnapshot(existingPrCwd, {
      forge: {
        pullRequest: {
          number: 99,
          url: "https://github.com/acme/repo/pull/99",
          title: "Existing PR",
          state: "open",
          baseRefName: "main",
          headRefName: "agent-existing-pr",
          isMerged: false,
          checksStatus: "pending",
          checks: [{ name: "build", status: "pending" }],
        },
      },
    });

    const h = createHarness({
      descriptors: [
        makeDescriptor("ws-new-pr", newPrCwd),
        makeDescriptor("ws-existing-pr", existingPrCwd),
      ],
      statusByWorkspaceId: new Map<string, WorkspaceObservationStatusSnapshot>([
        [
          "ws-new-pr",
          {
            status: "running",
            hasRunningActivity: true,
            activityAt: isoAt(NOW_MS),
            updatedAt: isoAt(NOW_MS),
            lastUserMessageAt: isoAt(NOW_MS),
          },
        ],
        [
          "ws-existing-pr",
          {
            status: "running",
            hasRunningActivity: true,
            activityAt: isoAt(NOW_MS),
            updatedAt: isoAt(NOW_MS),
            lastUserMessageAt: isoAt(NOW_MS),
          },
        ],
      ]),
      refreshWorkspaceSnapshot: async (cwd) =>
        new Map<string, WorkspaceGitRuntimeSnapshot>([
          [newPrCwd, newlyOpenedPrSnapshot],
          [existingPrCwd, existingOpenPrSnapshot],
        ]).get(cwd) ?? makeSnapshot(cwd),
    });

    try {
      await h.coordinator.reconcileNow();
      expect(h.registered.toSorted()).toEqual([existingPrCwd, newPrCwd].toSorted());

      // Before turn end, ws-new-pr had a hydrated snapshot with NO PR yet (agent runs `gh pr create`
      // right before stopping, before the 120s slow poll fires).
      h.emitLiveSnapshot(newPrCwd, makeSnapshot(newPrCwd));
      h.emitLiveSnapshot(existingPrCwd, existingOpenPrSnapshot);

      // Both agents finish their turns (running -> attention).
      h.statusByWorkspaceId.set("ws-new-pr", {
        status: "attention",
        hasRunningActivity: false,
        activityAt: isoAt(NOW_MS),
        updatedAt: isoAt(NOW_MS),
        lastUserMessageAt: isoAt(NOW_MS),
      });
      h.statusByWorkspaceId.set("ws-existing-pr", {
        status: "attention",
        hasRunningActivity: false,
        activityAt: isoAt(NOW_MS),
        updatedAt: isoAt(NOW_MS),
        lastUserMessageAt: isoAt(NOW_MS),
      });

      await h.coordinator.reconcileNow();

      // Both release Mode 1 full file watchers immediately.
      expect(h.unsubscribed.toSorted()).toEqual([existingPrCwd, newPrCwd].toSorted());
      expect(h.coordinator.isObservingGitCwd(newPrCwd)).toBe(false);
      expect(h.coordinator.isObservingGitCwd(existingPrCwd)).toBe(false);

      // Both receive one forced forge-inclusive background read, discovering ws-new-pr's PR and
      // attaching Mode 2 Forge-only PR polling with 0 file watchers!
      await vi.waitFor(() => {
        expect(h.refreshCalls).toHaveLength(2);
        expect(h.coordinator.isObservingForgeCwd(newPrCwd)).toBe(true);
        expect(h.coordinator.isObservingForgeCwd(existingPrCwd)).toBe(true);
      });
      expect(h.refreshCalls.every((call) => call.force)).toBe(true);
      expect(h.emittedOneShotCwds.toSorted()).toEqual([existingPrCwd, newPrCwd].toSorted());
      expect(h.runtimeStore.get(newPrCwd)?.forge.pullRequest?.number).toBe(101);
      expect(h.coordinator.isObservingGitCwd(newPrCwd)).toBe(false);
      expect(h.coordinator.isObservingGitCwd(existingPrCwd)).toBe(false);

      // Idempotent on subsequent reconciles: no extra forced refreshes fire.
      await h.coordinator.reconcileNow();
      expect(h.refreshCalls).toHaveLength(2);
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

  test("immediate reconciles requested during a pass share one follow-up pass", async () => {
    const h = createHeldPassHarness();

    const pass = h.coordinator.reconcileNow();
    await h.readStarted;
    h.coordinator.scheduleReconcile({ immediate: true });
    h.coordinator.scheduleReconcile({ immediate: true });
    h.coordinator.scheduleReconcile({ immediate: true });
    h.agentRead.resolve(null);
    await pass;

    expect(h.agentReads()).toBe(2);
  });

  test("dispose during a pass drops the follow-up pass requested meanwhile", async () => {
    const h = createHeldPassHarness();

    const pass = h.coordinator.reconcileNow();
    await h.readStarted;
    h.coordinator.scheduleReconcile({ immediate: true });
    h.coordinator.dispose();
    h.agentRead.resolve(null);
    await pass;

    expect(h.agentReads()).toBe(1);
    expect(h.registered).toEqual([]);
    expect(h.warnings).toEqual([]);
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
          projectRootPath: pinnedCwd,
          background: false,
          pinnedAt: isoAt(NOW_MS - HOUR_MS),
          createdAt: isoAt(NOW_MS - 3 * DAY_MS),
          updatedAt: isoAt(NOW_MS - 3 * DAY_MS),
        },
        {
          id: "ws-unpinned",
          workspaceDirectory: unpinnedCwd,
          workspaceKind: "local_checkout",
          projectRootPath: unpinnedCwd,
          background: false,
          pinnedAt: null,
          createdAt: isoAt(NOW_MS - HOUR_MS),
          updatedAt: isoAt(NOW_MS - HOUR_MS),
        },
        {
          id: "ws-bg",
          workspaceDirectory: bgCwd,
          workspaceKind: "local_checkout",
          projectRootPath: bgCwd,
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

  test("transient forge.error does not poison daemon runtimeStore for other sessions and retries with bounded backoff within the same session", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const flakyCwd = resolve("/repo/flaky-forge");
    const sharedStore = createWorkspaceRuntimeStore();
    const openPrSnapshot = makeSnapshot(flakyCwd, {
      forge: {
        pullRequest: {
          number: 77,
          url: "https://github.com/acme/repo/pull/77",
          title: "Recovered PR",
          state: "open",
          baseRefName: "main",
          headRefName: "feature-flaky",
          isMerged: false,
          checksStatus: "success",
          checks: [{ name: "ci", status: "success" }],
        },
      },
    });
    const erroredSnapshot = makeSnapshot(flakyCwd, {
      forge: {
        authState: "authenticated",
        pullRequest: null,
        error: { message: "gh api timeout" },
      },
    });

    let attempt = 0;
    const session1 = createHarness({
      runtimeStore: sharedStore,
      transientRetryDelaysMs: [30_000, 120_000],
      descriptors: [makeDescriptor("ws-flaky", flakyCwd)],
      refreshWorkspaceSnapshot: async () => {
        attempt += 1;
        return attempt === 1 ? erroredSnapshot : openPrSnapshot;
      },
    });

    try {
      await session1.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);

      // First attempt failed transiently: Git branch still emitted, but Forge is NOT poisoned as hydrated.
      expect(session1.refreshedCwds).toEqual([flakyCwd]);
      expect(session1.emittedOneShotCwds).toEqual([flakyCwd]);
      expect(sharedStore.get(flakyCwd)?.forge.error?.message).toBe("gh api timeout");

      // Repeated reconcileNow() inside the backoff window does NOT tight-loop.
      await session1.coordinator.reconcileNow();
      await session1.coordinator.reconcileNow();
      expect(session1.refreshedCwds).toEqual([flakyCwd]);

      // A second session sharing the same daemon runtimeStore sees forge.error is NOT hydrated and recovers immediately!
      const session2 = createHarness({
        runtimeStore: sharedStore,
        descriptors: [makeDescriptor("ws-flaky", flakyCwd)],
        refreshWorkspaceSnapshot: async () => openPrSnapshot,
      });
      try {
        await session2.coordinator.reconcileNow();
        await vi.advanceTimersByTimeAsync(10);
        expect(session2.refreshedCwds).toEqual([flakyCwd]);
        expect(sharedStore.get(flakyCwd)?.forge.pullRequest?.number).toBe(77);
        expect(session2.coordinator.isObservingForgeCwd(flakyCwd)).toBe(true);
      } finally {
        session2.coordinator.dispose();
      }
    } finally {
      session1.coordinator.dispose();
    }

    // Also verify single-session bounded backoff recovers automatically when the retry timer fires.
    let soloAttempt = 0;
    const soloStore = createWorkspaceRuntimeStore();
    const solo = createHarness({
      runtimeStore: soloStore,
      transientRetryDelaysMs: [30_000, 120_000],
      descriptors: [makeDescriptor("ws-flaky", flakyCwd)],
      refreshWorkspaceSnapshot: async () => {
        soloAttempt += 1;
        return soloAttempt === 1 ? erroredSnapshot : openPrSnapshot;
      },
    });
    try {
      await solo.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(solo.refreshedCwds).toEqual([flakyCwd]);
      expect(solo.coordinator.isObservingForgeCwd(flakyCwd)).toBe(false);

      // Advance past the 30s backoff window -> retries once, recovers PR, and attaches Mode 2 Forge polling.
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(solo.refreshedCwds).toEqual([flakyCwd, flakyCwd]);
      expect(soloStore.get(flakyCwd)?.forge.pullRequest?.number).toBe(77);
      expect(solo.coordinator.isObservingForgeCwd(flakyCwd)).toBe(true);
    } finally {
      solo.coordinator.dispose();
    }
  });

  test("transient timeout during live-watch exit flush preserves active Mode 2 Forge polling and keeps force: true on retry", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const openPrCwd = resolve("/repo/exit-flush-timeout");
    const openPrSnapshot = makeSnapshot(openPrCwd, {
      forge: {
        pullRequest: {
          number: 501,
          url: "https://github.com/acme/repo/pull/501",
          title: "Still open PR",
          state: "open",
          baseRefName: "main",
          headRefName: "feature-open",
          isMerged: false,
          checksStatus: "pending",
          checks: [{ name: "ci", status: "pending" }],
        },
      },
    });
    const erroredSnapshot = makeSnapshot(openPrCwd, {
      forge: {
        authState: "authenticated",
        pullRequest: null,
        error: { message: "gh api timeout" },
      },
    });

    const attempts = [erroredSnapshot, openPrSnapshot];
    const h = createHarness({
      transientRetryDelaysMs: [30_000, 120_000],
      descriptors: [makeDescriptor("ws-open", openPrCwd)],
      statusByWorkspaceId: new Map<string, WorkspaceObservationStatusSnapshot>([
        [
          "ws-open",
          {
            status: "running",
            hasRunningActivity: true,
            activityAt: isoAt(NOW_MS),
            updatedAt: isoAt(NOW_MS),
            lastUserMessageAt: isoAt(NOW_MS),
          },
        ],
      ]),
      refreshWorkspaceSnapshot: async () => attempts.shift() ?? openPrSnapshot,
    });

    try {
      await h.coordinator.reconcileNow();
      h.emitLiveSnapshot(openPrCwd, openPrSnapshot);

      // Agent stops -> downgrades to Mode 2 Forge polling and runs forced exit flush, which times out.
      h.statusByWorkspaceId.set("ws-open", {
        status: "attention",
        hasRunningActivity: false,
        activityAt: isoAt(NOW_MS),
        updatedAt: isoAt(NOW_MS),
        lastUserMessageAt: isoAt(NOW_MS),
      });
      await h.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(h.refreshCalls).toEqual([{ cwd: openPrCwd, force: true }]);

      // Mode 2 Forge polling MUST remain active despite the transient timeout.
      expect(h.coordinator.isObservingGitCwd(openPrCwd)).toBe(false);
      expect(h.coordinator.isObservingForgeCwd(openPrCwd)).toBe(true);
      expect(h.forgeUnsubscribed).toEqual([]);

      // Retry after 30s backoff must STILL pass `{ force: true }` until a hydrated read succeeds.
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(h.refreshCalls).toEqual([
        { cwd: openPrCwd, force: true },
        { cwd: openPrCwd, force: true },
      ]);
      expect(h.coordinator.isObservingForgeCwd(openPrCwd)).toBe(true);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("staggered transient retries still fire the second workspace when the earlier retry throws in onError", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwdA = resolve("/repo/stagger-a");
    const cwdB = resolve("/repo/stagger-b");
    const erroredA = makeSnapshot(cwdA, {
      forge: { authState: "authenticated", pullRequest: null, error: { message: "timeout a" } },
    });
    const erroredB = makeSnapshot(cwdB, {
      forge: { authState: "authenticated", pullRequest: null, error: { message: "timeout b" } },
    });
    const okB = makeSnapshot(cwdB);
    const deferredB = createDeferred<WorkspaceGitRuntimeSnapshot>();

    let callsA = 0;
    let callsB = 0;
    const nextA = createOrderedSteps<WorkspaceGitRuntimeSnapshot>([
      async () => erroredA,
      async () => {
        throw new Error("git directory removed");
      },
    ]);
    const nextB = createOrderedSteps<WorkspaceGitRuntimeSnapshot>([
      () => deferredB.promise,
      async () => okB,
    ]);
    const handlersByCwd = new Map<string, () => Promise<WorkspaceGitRuntimeSnapshot>>([
      [
        cwdA,
        () => {
          callsA += 1;
          return nextA();
        },
      ],
      [
        cwdB,
        () => {
          callsB += 1;
          return nextB();
        },
      ],
    ]);
    const h = createHarness({
      transientRetryDelaysMs: [30_000, 120_000],
      descriptors: [
        makeDescriptor("ws-a", cwdA, { updatedAt: isoAt(NOW_MS - HOUR_MS) }),
        makeDescriptor("ws-b", cwdB, { updatedAt: isoAt(NOW_MS - 2 * HOUR_MS) }),
      ],
      refreshWorkspaceSnapshot: (cwd) =>
        handlersByCwd.get(cwd)?.() ?? Promise.resolve(makeSnapshot(cwd)),
    });

    try {
      await h.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);
      // A fails at t=0 (retryAt = t+30s). Resolve B 10s later so B's retryAt = t+40s.
      await vi.advanceTimersByTimeAsync(10_000);
      deferredB.resolve(erroredB);
      await vi.advanceTimersByTimeAsync(10);
      expect(callsA).toBe(1);
      expect(callsB).toBe(1);

      // Advance 20s to t+30s: A retries and throws in onError; B's t+40s timer must stay armed!
      await vi.advanceTimersByTimeAsync(20_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(callsA).toBe(2);
      expect(callsB).toBe(1);

      // Advance 10s to t+40s: B retries and recovers cleanly.
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(callsB).toBe(2);
      expect(h.runtimeStore.get(cwdB)?.forge.error).toBeNull();
    } finally {
      h.coordinator.dispose();
    }
  });

  test("stale daemon runtimeStore snapshot from disconnected external change forces re-hydration on reconnect and attaches Mode 2 Forge polling", async () => {
    const cwd = resolve("/repo/disconnected-pr");
    const sharedStore = createWorkspaceRuntimeStore();
    const initialNoPr = makeSnapshot(cwd);
    const openedWhileDisconnected = makeSnapshot(cwd, {
      forge: {
        pullRequest: {
          number: 612,
          url: "https://github.com/acme/repo/pull/612",
          title: "Opened while disconnected",
          state: "open",
          baseRefName: "main",
          headRefName: "feature",
          isMerged: false,
          checksStatus: "pending",
          checks: [{ name: "ci", status: "pending" }],
        },
      },
    });

    // Session 1 hydrates workspace (no PR) and then disconnects.
    const session1 = createHarness({
      runtimeStore: sharedStore,
      descriptors: [makeDescriptor("ws-1", cwd)],
      refreshWorkspaceSnapshot: async () => initialNoPr,
    });
    try {
      await session1.coordinator.reconcileNow();
      await vi.waitFor(() => expect(session1.refreshedCwds).toEqual([cwd]));
      expect(sharedStore.get(cwd)?.forge.pullRequest).toBeNull();
      expect(sharedStore.isStale(cwd)).toBe(false);
    } finally {
      session1.coordinator.dispose();
    }

    // While disconnected, external state invalidates the cwd (preserving displayed snapshot!).
    sharedStore.markStale(cwd);
    expect(sharedStore.get(cwd)?.git.currentBranch).toBe("feature");
    expect(sharedStore.isStale(cwd)).toBe(true);

    // Session 2 reconnects: Mode 3 forces re-hydration, clears staleness, delivers PR, attaches Mode 2.
    const session2 = createHarness({
      runtimeStore: sharedStore,
      descriptors: [makeDescriptor("ws-1", cwd)],
      refreshWorkspaceSnapshot: async () => openedWhileDisconnected,
    });
    try {
      await session2.coordinator.reconcileNow();
      await vi.waitFor(() => {
        expect(session2.refreshCalls).toEqual([{ cwd, force: true }]);
        expect(session2.coordinator.isObservingForgeCwd(cwd)).toBe(true);
      });
      expect(sharedStore.isStale(cwd)).toBe(false);
      expect(sharedStore.get(cwd)?.forge.pullRequest?.number).toBe(612);
      expect(session2.emittedOneShotCwds).toEqual([cwd]);
    } finally {
      session2.coordinator.dispose();
    }
  });

  test("continues retrying transient forge errors and thrown refresh errors at capped backoff after 3rd failure while never retrying unauthenticated/cli_missing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const outageCwd = resolve("/repo/outage-forge");
    const thrownCwd = resolve("/repo/transient-throw");
    const unauthCwd = resolve("/repo/unauth-forge");
    const erroredSnapshot = makeSnapshot(outageCwd, {
      forge: { authState: "authenticated", pullRequest: null, error: { message: "503 outage" } },
    });
    const recoveredSnapshot = makeSnapshot(outageCwd, {
      forge: {
        pullRequest: {
          number: 901,
          url: "https://github.com/acme/repo/pull/901",
          title: "Recovered after outage",
          state: "open",
          baseRefName: "main",
          headRefName: "feature",
          isMerged: false,
          checksStatus: "success",
          checks: [{ name: "ci", status: "success" }],
        },
      },
    });
    const unauthSnapshot = makeSnapshot(unauthCwd, {
      forge: {
        authState: "unauthenticated",
        featuresEnabled: false,
        pullRequest: null,
        error: null,
      },
    });

    let outageAttempts = 0;
    let thrownAttempts = 0;
    let unauthAttempts = 0;
    const nextOutage = createOrderedSteps<WorkspaceGitRuntimeSnapshot>([
      async () => erroredSnapshot,
      async () => erroredSnapshot,
      async () => erroredSnapshot,
      async () => erroredSnapshot,
      async () => recoveredSnapshot,
    ]);
    const nextThrown = createOrderedSteps<WorkspaceGitRuntimeSnapshot>([
      async () => {
        throw new Error("transient spawn failure");
      },
      async () => {
        throw new Error("transient spawn failure");
      },
      async () => {
        throw new Error("transient spawn failure");
      },
      async () => makeSnapshot(thrownCwd),
    ]);
    const handlersByCwd = new Map<string, () => Promise<WorkspaceGitRuntimeSnapshot>>([
      [
        outageCwd,
        () => {
          outageAttempts += 1;
          return nextOutage();
        },
      ],
      [
        thrownCwd,
        () => {
          thrownAttempts += 1;
          return nextThrown();
        },
      ],
      [
        unauthCwd,
        async () => {
          unauthAttempts += 1;
          return unauthSnapshot;
        },
      ],
    ]);
    const h = createHarness({
      oneShotRefreshConcurrency: 3,
      transientRetryDelaysMs: [30_000, 120_000, 300_000],
      descriptors: [
        makeDescriptor("ws-outage", outageCwd, { updatedAt: isoAt(NOW_MS - HOUR_MS) }),
        makeDescriptor("ws-thrown", thrownCwd, { updatedAt: isoAt(NOW_MS - 2 * HOUR_MS) }),
        makeDescriptor("ws-unauth", unauthCwd, { updatedAt: isoAt(NOW_MS - 3 * HOUR_MS) }),
      ],
      refreshWorkspaceSnapshot: (cwd) =>
        handlersByCwd.get(cwd)?.() ?? Promise.resolve(makeSnapshot(cwd)),
    });

    try {
      // Attempt 1 (t = 0)
      await h.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(outageAttempts).toBe(1);
      expect(thrownAttempts).toBe(1);
      expect(unauthAttempts).toBe(1);

      // Attempt 2 (+30s)
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(outageAttempts).toBe(2);
      expect(thrownAttempts).toBe(2);
      expect(unauthAttempts).toBe(1);

      // Attempt 3 (+120s)
      await vi.advanceTimersByTimeAsync(120_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(outageAttempts).toBe(3);
      expect(thrownAttempts).toBe(3);
      expect(unauthAttempts).toBe(1);

      // Attempt 4 (+300s capped interval): thrownCwd recovers; outageCwd still failing -> stays scheduled at +300s.
      await vi.advanceTimersByTimeAsync(300_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(outageAttempts).toBe(4);
      expect(thrownAttempts).toBe(4);
      expect(unauthAttempts).toBe(1);

      // Attempt 5 (another +300s capped interval): outageCwd recovers PR and attaches Mode 2 Forge polling!
      await vi.advanceTimersByTimeAsync(300_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(outageAttempts).toBe(5);
      expect(thrownAttempts).toBe(4);
      expect(unauthAttempts).toBe(1);
      expect(h.runtimeStore.get(outageCwd)?.forge.pullRequest?.number).toBe(901);
      expect(h.coordinator.isObservingForgeCwd(outageCwd)).toBe(true);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("failed forced exit refresh keeps growing backoff across unrelated reconciles, sibling exits, and Mode 2 PR polls", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwdA = resolve("/repo/exit-backoff-a");
    const cwdB = resolve("/repo/exit-backoff-b");
    const openPrPending = makeSnapshot(cwdA, {
      forge: {
        pullRequest: {
          number: 601,
          url: "https://github.com/acme/repo/pull/601",
          title: "PR A",
          state: "open",
          baseRefName: "main",
          headRefName: "feat-a",
          isMerged: false,
          checksStatus: "pending",
          checks: [{ name: "ci", status: "pending" }],
        },
      },
    });
    const openPrPassed = makeSnapshot(cwdA, {
      forge: {
        pullRequest: {
          ...openPrPending.forge.pullRequest!,
          checksStatus: "success",
          checks: [{ name: "ci", status: "success" }],
        },
      },
    });
    const hydratedB = makeSnapshot(cwdB);

    let attemptsA = 0;
    const nextA = createOrderedSteps<WorkspaceGitRuntimeSnapshot>([
      async () => {
        throw new Error("git status timeout");
      },
      async () => {
        throw new Error("git status timeout");
      },
      async () => openPrPassed,
    ]);
    const handlersByCwd = new Map<string, () => Promise<WorkspaceGitRuntimeSnapshot>>([
      [
        cwdA,
        () => {
          attemptsA += 1;
          return nextA();
        },
      ],
      [cwdB, async () => hydratedB],
    ]);

    const h = createHarness({
      transientRetryDelaysMs: [30_000, 120_000],
      descriptors: [makeDescriptor("ws-a", cwdA), makeDescriptor("ws-b", cwdB)],
      statusByWorkspaceId: new Map<string, WorkspaceObservationStatusSnapshot>([
        [
          "ws-a",
          {
            status: "running",
            hasRunningActivity: true,
            activityAt: isoAt(NOW_MS),
            updatedAt: isoAt(NOW_MS),
            lastUserMessageAt: isoAt(NOW_MS),
          },
        ],
        [
          "ws-b",
          {
            status: "running",
            hasRunningActivity: true,
            activityAt: isoAt(NOW_MS),
            updatedAt: isoAt(NOW_MS),
            lastUserMessageAt: isoAt(NOW_MS),
          },
        ],
      ]),
      refreshWorkspaceSnapshot: (cwd) =>
        handlersByCwd.get(cwd)?.() ?? Promise.resolve(makeSnapshot(cwd)),
    });

    try {
      await h.coordinator.reconcileNow();
      h.emitLiveSnapshot(cwdA, openPrPending);
      h.emitLiveSnapshot(cwdB, hydratedB);

      // Workspace A leaves live watch -> forced exit refresh throws before publishing.
      h.statusByWorkspaceId.set("ws-a", {
        status: "attention",
        hasRunningActivity: false,
        activityAt: isoAt(NOW_MS),
        updatedAt: isoAt(NOW_MS),
        lastUserMessageAt: isoAt(NOW_MS),
      });
      await h.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(attemptsA).toBe(1);

      // Unrelated reconcile before 30s must NOT clear backoff or retry workspace A early.
      await h.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(attemptsA).toBe(1);

      // Workspace B leaving live watch before A's 30s deadline must NOT trigger A early.
      h.statusByWorkspaceId.set("ws-b", {
        status: "attention",
        hasRunningActivity: false,
        activityAt: isoAt(NOW_MS),
        updatedAt: isoAt(NOW_MS),
        lastUserMessageAt: isoAt(NOW_MS),
      });
      await h.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(attemptsA).toBe(1);

      // Mode 2 Forge-only poll updating CI checks on A must NOT cancel A's pending Git retry.
      expect(h.coordinator.isObservingForgeCwd(cwdA)).toBe(true);
      h.emitForgeSnapshot(cwdA, openPrPassed);
      await vi.advanceTimersByTimeAsync(10);
      expect(attemptsA).toBe(1);

      // At +30s, attempt 2 runs (still forced) and throws -> backoff MUST escalate to +120s.
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(attemptsA).toBe(2);

      // At +30s later (total +60s), attempt 3 must NOT have run yet because backoff escalated to 120s.
      await vi.advanceTimersByTimeAsync(30_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(attemptsA).toBe(2);

      // After the remaining 90s (full 120s), attempt 3 runs with `{ force: true }` and succeeds.
      await vi.advanceTimersByTimeAsync(90_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(attemptsA).toBe(3);
      expect(h.refreshCalls.filter((call) => call.cwd === cwdA)).toEqual([
        { cwd: cwdA, force: true },
        { cwd: cwdA, force: true },
        { cwd: cwdA, force: true },
      ]);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("mid-flight invalidation during an initial one-shot read immediately queues a fresh forced read after completion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwd = resolve("/repo/mid-flight-stale");
    const firstSnapshot = makeSnapshot(cwd, { git: { currentBranch: "main" } });
    const finalSnapshot = makeSnapshot(cwd, {
      git: { currentBranch: "feature-final" },
      forge: {
        pullRequest: {
          number: 702,
          url: "https://github.com/acme/repo/pull/702",
          title: "Final PR",
          state: "open",
          baseRefName: "main",
          headRefName: "feature-final",
          isMerged: false,
          checksStatus: "success",
          checks: [{ name: "ci", status: "success" }],
        },
      },
    });

    let resolveFirst!: (snapshot: WorkspaceGitRuntimeSnapshot) => void;
    let calls = 0;
    const runtimeStore = createWorkspaceRuntimeStore();
    const nextStep = createOrderedSteps<WorkspaceGitRuntimeSnapshot>([
      () =>
        new Promise<WorkspaceGitRuntimeSnapshot>((res) => {
          resolveFirst = res;
        }),
      async () => {
        runtimeStore.set(finalSnapshot, { clearStale: true });
        return finalSnapshot;
      },
    ]);
    const h = createHarness({
      runtimeStore,
      autoStoreRefreshSnapshot: false,
      descriptors: [makeDescriptor("ws-mid", cwd)],
      refreshWorkspaceSnapshot: () => {
        calls += 1;
        return nextStep();
      },
    });

    try {
      await h.coordinator.reconcileNow();
      expect(calls).toBe(1);

      // While the first one-shot read is in flight, an external invalidation marks the cwd stale.
      runtimeStore.markStale(cwd);
      // Pre-invalidation read finishes without clearing staleness (`clearStale: false`).
      runtimeStore.set(firstSnapshot, { clearStale: false });
      resolveFirst(firstSnapshot);
      await vi.advanceTimersByTimeAsync(10);

      // Coordinator immediately re-runs a forced refresh and picks up the final Git + PR state.
      expect(calls).toBe(2);
      expect(h.refreshCalls).toEqual([
        { cwd, force: false },
        { cwd, force: true },
      ]);
      expect(runtimeStore.get(cwd)?.git.currentBranch).toBe("feature-final");
      expect(h.coordinator.isObservingForgeCwd(cwd)).toBe(true);
    } finally {
      h.coordinator.dispose();
    }
  });

  test("stale workspace whose forced refresh returns forge.error backs off instead of tight-looping", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);

    const cwd = resolve("/repo/stale-forge-error");
    const cachedSnapshot = makeSnapshot(cwd);
    const erroredSnapshot = makeSnapshot(cwd, {
      forge: {
        authState: "authenticated",
        pullRequest: null,
        error: { message: "GitHub 503" },
      },
    });
    const recoveredSnapshot = makeSnapshot(cwd, {
      forge: {
        pullRequest: {
          number: 803,
          url: "https://github.com/acme/repo/pull/803",
          title: "Recovered PR",
          state: "open",
          baseRefName: "main",
          headRefName: "feat-recovered",
          isMerged: false,
          checksStatus: "success",
          checks: [{ name: "ci", status: "success" }],
        },
      },
    });

    const runtimeStore = createWorkspaceRuntimeStore();
    runtimeStore.set(cachedSnapshot);
    runtimeStore.markStale(cwd);

    let calls = 0;
    const nextStep = createOrderedSteps<WorkspaceGitRuntimeSnapshot>([
      async () => {
        runtimeStore.set(erroredSnapshot, { clearStale: false });
        return erroredSnapshot;
      },
      async () => {
        runtimeStore.set(recoveredSnapshot, { clearStale: true });
        return recoveredSnapshot;
      },
    ]);
    const h = createHarness({
      runtimeStore,
      autoStoreRefreshSnapshot: false,
      transientRetryDelaysMs: [30_000, 120_000],
      descriptors: [makeDescriptor("ws-stale-err", cwd)],
      refreshWorkspaceSnapshot: () => {
        calls += 1;
        return nextStep();
      },
    });

    try {
      await h.coordinator.reconcileNow();
      await vi.advanceTimersByTimeAsync(10);
      expect(calls).toBe(1);
      expect(runtimeStore.isStale(cwd)).toBe(true);

      // Must NOT tight-loop before the 30s retry backoff expires.
      await vi.advanceTimersByTimeAsync(29_000);
      expect(calls).toBe(1);

      // After 30s backoff, retries with `{ force: true }`, clears staleness, and attaches Mode 2.
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(10);
      expect(calls).toBe(2);
      expect(runtimeStore.isStale(cwd)).toBe(false);
      expect(h.coordinator.isObservingForgeCwd(cwd)).toBe(true);
    } finally {
      h.coordinator.dispose();
    }
  });
});
