import { resolve } from "node:path";
import type pino from "pino";
import {
  deriveAgentStateBucket,
  getWorkspaceStateBucketPriority,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import {
  maxValidIsoTimestamp,
  type WorkspaceObservationStatusSnapshot,
  type WorkspaceObservationTarget,
} from "../../workspace-directory.js";
import type { WorkspaceGitRuntimeSnapshot } from "../../workspace-git-service.js";
import { expandTilde } from "../../../utils/path.js";
import {
  ACTIVE_WORKSPACE_POLICY_DEFAULTS,
  hasPendingChecksInPullRequest,
  hasPendingPullRequestChecks,
  isSnapshotHydrated,
  planWorkspaceObservation,
  type ActiveWorkspaceCandidate,
} from "./active-workspace-policy.js";
import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import { createWorkspaceDemandTracker } from "./workspace-demand-tracker.js";
import type {
  WorkspaceGitObserverMetrics,
  WorkspaceGitObserverService,
} from "./workspace-git-observer-service.js";
import {
  createWorkspaceRefreshQueue,
  type WorkspaceRefreshQueueMetrics,
} from "./workspace-refresh-queue.js";

const DEFAULT_RECONCILE_DEBOUNCE_MS = 150;

export interface WorkspaceTargetRef {
  workspaceId?: string;
  cwd?: string;
}

export interface AgentObservationStateEvent {
  id: string;
  workspaceId?: string;
  cwd?: string;
  internal?: boolean;
  background?: boolean;
  lifecycle: Parameters<typeof deriveAgentStateBucket>[0]["status"];
  pendingPermissionCount: number;
  requiresAttention: boolean;
  attentionReason: Parameters<typeof deriveAgentStateBucket>[0]["attentionReason"];
}

interface ReconcileCandidate extends ActiveWorkspaceCandidate {
  hasSubscriptionDescriptor: boolean;
  descriptorMissingGitRuntime: boolean;
  descriptorMissingGithubRuntime: boolean;
}

export interface WorkspaceObservationCoordinatorDeps {
  observer: WorkspaceGitObserverService;
  logger: Pick<pino.Logger, "warn">;
  hasWorkspaceSubscriptions: () => boolean;
  wantsCheckoutStatusUpdates: () => boolean;
  listSubscriptionDescriptors: () => Iterable<WorkspaceDescriptorPayload>;
  listObservationTargets: () => Promise<WorkspaceObservationTarget[]>;
  listObservationStatusByWorkspaceId: (
    workspaceIds: ReadonlySet<string>,
  ) => Promise<ReadonlyMap<string, WorkspaceObservationStatusSnapshot>>;
  listFocusedAgentIds: () => Iterable<string>;
  listFocusedTerminals: () => Iterable<WorkspaceTargetRef>;
  listSubscribedTimelineAgentIds: () => Iterable<string>;
  resolveLiveAgentTarget: (agentId: string) => WorkspaceTargetRef | null;
  resolveStoredAgentTarget: (agentId: string) => Promise<WorkspaceTargetRef | null>;
  getRuntimeSnapshot: (cwd: string) => WorkspaceGitRuntimeSnapshot | null;
  refreshWorkspaceSnapshot: (cwd: string) => Promise<WorkspaceGitRuntimeSnapshot>;
  onOneShotSnapshot: (cwd: string, snapshot: WorkspaceGitRuntimeSnapshot) => Promise<void> | void;
  now?: () => number;
  debounceMs?: number;
  demandLeaseMs?: number;
  oneShotRefreshConcurrency?: number;
}

export interface WorkspaceObservationCoordinatorMetrics extends WorkspaceGitObserverMetrics {
  oneShotRefresh: WorkspaceRefreshQueueMetrics;
}

/**
 * Owns the complete per-session workspace observation lifecycle:
 * - Mode 1 (Live Watch, uncapped): demand leases/subscriptions, foreground running workspaces,
 *   and foreground workspaces with pending CI checks.
 * - Mode 2 (Prioritized One-Shot Refresh, bounded concurrency, zero persistent file watchers):
 *   hydrates Git + Forge PR/check metadata for unwatched foreground workspaces in priority order
 *   (`attention` -> `pinned` -> recent -> rest), promotes to Mode 1 if pending CI checks arrive,
 *   and preempts immediately on focus/demand.
 *
 * Session supplies lightweight read-only signal sources and forwards lifecycle events;
 * every watch decision, queue, and timer lives behind this single boundary.
 */
export interface WorkspaceObservationCoordinator {
  touchWorkspace(workspaceId: string): void;
  noteCwdDemand(cwd: string, options?: { ensureObserved?: boolean }): Promise<void> | void;
  retainCwdDemand(key: string, cwd: string): () => void;
  forgetWorkspace(workspaceId: string): void;
  onAgentState(event: AgentObservationStateEvent): void;
  onAgentRemoved(agentId: string): void;
  onLiveSnapshot(cwd: string, snapshot: WorkspaceGitRuntimeSnapshot): void;
  onDescriptorUpsert(
    previous: WorkspaceDescriptorPayload | null,
    next: WorkspaceDescriptorPayload,
  ): void;
  onDescriptorRemoved(): void;
  scheduleReconcile(options?: { immediate?: boolean }): void;
  reconcileNow(): Promise<void>;
  isObservingCwd(cwd: string): boolean;
  isObservingGitCwd(cwd: string): boolean;
  handleBranchSnapshot(cwd: string, branchName: string | null): void;
  recordDescriptorState(workspaceId: string, workspace: WorkspaceDescriptorPayload | null): void;
  getMetrics(): WorkspaceObservationCoordinatorMetrics;
  dispose(): void;
}

export function createWorkspaceObservationCoordinator(
  deps: WorkspaceObservationCoordinatorDeps,
): WorkspaceObservationCoordinator {
  const now = deps.now ?? (() => Date.now());
  const debounceMs = deps.debounceMs ?? DEFAULT_RECONCILE_DEBOUNCE_MS;
  const oneShotRefreshConcurrency =
    deps.oneShotRefreshConcurrency ?? ACTIVE_WORKSPACE_POLICY_DEFAULTS.oneShotRefreshConcurrency;

  const demandTracker = createWorkspaceDemandTracker({
    demandLeaseMs: deps.demandLeaseMs,
    now,
    onLeaseExpired: () => {
      scheduleReconcile();
    },
  });

  const lastAgentObservationKeyById = new Map<string, string>();
  const lastPendingChecksByCwd = new Map<string, boolean>();
  // Tracks cwds that completed or failed an ambient one-shot attempt in this session.
  // Failed attempts stay single-attempt until the workspace is demanded, runs, or is removed.
  const completedOneShotCwds = new Set<string>();
  const emittedSharedSnapshotByCwd = new Map<string, WorkspaceGitRuntimeSnapshot>();
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileInFlight: Promise<void> | null = null;
  let reconcilePending = false;
  let disposed = false;

  const refreshQueue = createWorkspaceRefreshQueue<WorkspaceGitRuntimeSnapshot>({
    concurrency: oneShotRefreshConcurrency,
    refresh: (cwd) => deps.refreshWorkspaceSnapshot(cwd),
    onSuccess: async (cwd, snapshot) => {
      if (disposed || !hasObservationInterest()) {
        return;
      }
      completedOneShotCwds.add(cwd);
      emittedSharedSnapshotByCwd.set(cwd, snapshot);
      try {
        await deps.onOneShotSnapshot(cwd, snapshot);
      } catch (error) {
        deps.logger.warn(
          { err: error, cwd },
          "Failed to emit workspace update after one-shot git refresh",
        );
      }
      if (disposed || !hasObservationInterest()) {
        return;
      }
      if (hasPendingPullRequestChecks(snapshot)) {
        lastPendingChecksByCwd.set(cwd, true);
        scheduleReconcile({ immediate: true });
      }
    },
    onError: (cwd, error) => {
      if (disposed) {
        return;
      }
      completedOneShotCwds.add(cwd);
      deps.logger.warn({ err: error, cwd }, "Failed to run one-shot workspace git refresh");
    },
  });

  function hasObservationInterest(): boolean {
    return deps.hasWorkspaceSubscriptions() || deps.wantsCheckoutStatusUpdates();
  }

  function clearTimers(): void {
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
  }

  async function collectDemandedTargets(nowMs: number): Promise<{
    demandedWorkspaceIds: Set<string>;
    demandedCwds: Set<string>;
  }> {
    const demandedWorkspaceIds = demandTracker.getDemandedWorkspaceIds(nowMs);
    const demandedCwds = demandTracker.getDemandedCwds(nowMs);
    const referencedAgentIds = new Set<string>();

    for (const agentId of deps.listFocusedAgentIds()) {
      referencedAgentIds.add(agentId);
    }
    for (const terminal of deps.listFocusedTerminals()) {
      addTargetRef(terminal, demandedWorkspaceIds, demandedCwds);
    }
    for (const agentId of deps.listSubscribedTimelineAgentIds()) {
      referencedAgentIds.add(agentId);
    }

    const unresolvedAgentIds: string[] = [];
    for (const agentId of referencedAgentIds) {
      const liveTarget = deps.resolveLiveAgentTarget(agentId);
      if (liveTarget) {
        addTargetRef(liveTarget, demandedWorkspaceIds, demandedCwds);
      } else {
        unresolvedAgentIds.push(agentId);
      }
    }

    if (unresolvedAgentIds.length > 0) {
      const storedTargets = await Promise.all(
        unresolvedAgentIds.map(async (agentId) => {
          try {
            return await deps.resolveStoredAgentTarget(agentId);
          } catch (error) {
            deps.logger.warn(
              { err: error, agentId },
              "Failed to resolve stored agent workspace for observation demand",
            );
            return null;
          }
        }),
      );
      for (const storedTarget of storedTargets) {
        addTargetRef(storedTarget, demandedWorkspaceIds, demandedCwds);
      }
    }

    return { demandedWorkspaceIds, demandedCwds };
  }

  async function buildCandidates(): Promise<ReconcileCandidate[]> {
    const candidatesById = new Map<string, ReconcileCandidate>();
    for (const workspace of deps.listSubscriptionDescriptors()) {
      if (!workspace.workspaceDirectory) {
        continue;
      }
      mergeSubscriptionDescriptor(candidatesById, workspace);
    }

    if (deps.wantsCheckoutStatusUpdates()) {
      const targets = await deps.listObservationTargets();
      if (disposed) {
        return [];
      }
      for (const target of targets) {
        mergePersistedTarget(candidatesById, target);
      }
    }

    if (candidatesById.size === 0) {
      return [];
    }

    const statusByWorkspaceId = await deps.listObservationStatusByWorkspaceId(
      new Set(candidatesById.keys()),
    );
    if (disposed) {
      return [];
    }
    for (const [workspaceId, snapshot] of statusByWorkspaceId) {
      const candidate = candidatesById.get(workspaceId);
      if (!candidate) {
        continue;
      }
      mergeCandidateStatus(candidate, snapshot.status);
      if (snapshot.hasRunningActivity) {
        candidate.hasRunningActivity = true;
      }
      candidate.activityAt = maxValidIsoTimestamp(candidate.activityAt, snapshot.activityAt);
      candidate.updatedAt = maxValidIsoTimestamp(candidate.updatedAt, snapshot.updatedAt);
      candidate.lastUserMessageAt = maxValidIsoTimestamp(
        candidate.lastUserMessageAt,
        snapshot.lastUserMessageAt,
      );
    }

    for (const candidate of candidatesById.values()) {
      const resolvedCwd = resolve(candidate.workspaceDirectory);
      const runtimeSnapshot = deps.getRuntimeSnapshot(resolvedCwd);
      candidate.hasPendingChecks = hasPendingPullRequestChecks(runtimeSnapshot);
      candidate.hasHydratedSnapshot =
        isSnapshotHydrated(runtimeSnapshot) || completedOneShotCwds.has(resolvedCwd);
    }

    return Array.from(candidatesById.values());
  }

  function pruneInactiveCwdTracking(candidates: readonly ReconcileCandidate[]): void {
    // Prune per-cwd hydration tracking when no active workspace still points at a directory,
    // so a newly created workspace reusing a removed workspace's path hydrates cleanly.
    const activeCwds = new Set(
      candidates.map((candidate) => resolve(candidate.workspaceDirectory)),
    );
    for (const cwd of Array.from(completedOneShotCwds)) {
      if (!activeCwds.has(cwd)) {
        completedOneShotCwds.delete(cwd);
      }
    }
    for (const cwd of Array.from(emittedSharedSnapshotByCwd.keys())) {
      if (!activeCwds.has(cwd)) {
        emittedSharedSnapshotByCwd.delete(cwd);
      }
    }
  }

  function shouldEmitSharedSnapshot(
    candidate: ReconcileCandidate,
    runtimeSnapshot: WorkspaceGitRuntimeSnapshot,
  ): boolean {
    if (candidate.descriptorMissingGitRuntime) {
      return true;
    }
    if (!candidate.descriptorMissingGithubRuntime) {
      return false;
    }
    return Boolean(
      runtimeSnapshot.git.isGit &&
      runtimeSnapshot.git.currentBranch &&
      runtimeSnapshot.git.remoteUrl &&
      parseGitRemoteLocation(runtimeSnapshot.git.remoteUrl)?.host,
    );
  }

  function emitSharedHydratedSnapshots(
    candidates: readonly ReconcileCandidate[],
    excludedCwds: ReadonlySet<string>,
  ): void {
    // If another session hydrated a shared runtime snapshot after this session bootstrapped
    // without Git/Forge data, push the cached snapshot to this session without re-running Git.
    const emittedThisPass = new Set<string>();
    for (const candidate of candidates) {
      if (
        candidate.background ||
        candidate.workspaceKind === "directory" ||
        !candidate.hasSubscriptionDescriptor
      ) {
        continue;
      }
      const resolvedCwd = resolve(candidate.workspaceDirectory);
      if (excludedCwds.has(resolvedCwd) || emittedThisPass.has(resolvedCwd)) {
        continue;
      }
      const runtimeSnapshot = deps.getRuntimeSnapshot(resolvedCwd);
      if (
        !runtimeSnapshot ||
        !isSnapshotHydrated(runtimeSnapshot) ||
        emittedSharedSnapshotByCwd.get(resolvedCwd) === runtimeSnapshot ||
        !shouldEmitSharedSnapshot(candidate, runtimeSnapshot)
      ) {
        continue;
      }
      emittedThisPass.add(resolvedCwd);
      emittedSharedSnapshotByCwd.set(resolvedCwd, runtimeSnapshot);
      void Promise.resolve(deps.onOneShotSnapshot(resolvedCwd, runtimeSnapshot)).catch((error) => {
        deps.logger.warn(
          { err: error, cwd: resolvedCwd },
          "Failed to emit workspace update for shared hydrated snapshot",
        );
      });
    }
  }

  async function runReconcilePass(): Promise<void> {
    if (disposed) {
      return;
    }
    if (!hasObservationInterest()) {
      refreshQueue.clear();
      lastPendingChecksByCwd.clear();
      emittedSharedSnapshotByCwd.clear();
      deps.observer.reconcileObservers([]);
      return;
    }

    const nowMs = now();
    const { demandedWorkspaceIds, demandedCwds } = await collectDemandedTargets(nowMs);
    if (disposed) {
      return;
    }
    const candidates = await buildCandidates();
    if (disposed) {
      return;
    }

    pruneInactiveCwdTracking(candidates);

    const plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds,
      demandedCwds,
    });

    const nextLiveGitCwds = new Set<string>();
    for (const candidate of plan.liveWatch) {
      const resolvedCwd = resolve(candidate.workspaceDirectory);
      refreshQueue.cancel(resolvedCwd);
      if (candidate.workspaceKind !== "directory") {
        nextLiveGitCwds.add(resolvedCwd);
        completedOneShotCwds.delete(resolvedCwd);
        emittedSharedSnapshotByCwd.delete(resolvedCwd);
        lastPendingChecksByCwd.set(resolvedCwd, candidate.hasPendingChecks === true);
      }
    }
    for (const cwd of Array.from(lastPendingChecksByCwd.keys())) {
      if (!nextLiveGitCwds.has(cwd)) {
        lastPendingChecksByCwd.delete(cwd);
      }
    }

    deps.observer.reconcileObservers(plan.liveWatch);
    if (deps.hasWorkspaceSubscriptions()) {
      const oneShotCwds = plan.oneShotRefresh.map((candidate) =>
        resolve(candidate.workspaceDirectory),
      );
      refreshQueue.sync(oneShotCwds);
      emitSharedHydratedSnapshots(candidates, new Set([...nextLiveGitCwds, ...oneShotCwds]));
    } else {
      refreshQueue.clear();
    }
  }

  async function reconcileNow(): Promise<void> {
    if (disposed) {
      return;
    }
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
    if (reconcileInFlight !== null) {
      reconcilePending = true;
      await reconcileInFlight;
      return;
    }

    const run = (async () => {
      try {
        do {
          reconcilePending = false;
          if (disposed) {
            return;
          }
          await runReconcilePass();
        } while (reconcilePending);
      } finally {
        reconcileInFlight = null;
      }
    })();
    reconcileInFlight = run;
    await run;
  }

  function scheduleReconcile(options?: { immediate?: boolean }): void {
    if (disposed) {
      return;
    }
    if (options?.immediate) {
      if (reconcileTimer !== null) {
        clearTimeout(reconcileTimer);
        reconcileTimer = null;
      }
      void reconcileNow().catch((error) => {
        deps.logger.warn({ err: error }, "Failed to reconcile workspace git observers immediately");
      });
      return;
    }
    if (reconcileTimer !== null) {
      return;
    }
    reconcileTimer = setTimeout(() => {
      reconcileTimer = null;
      void reconcileNow().catch((error) => {
        deps.logger.warn({ err: error }, "Failed to reconcile workspace git observers");
      });
    }, debounceMs);
    reconcileTimer.unref?.();
  }

  return {
    touchWorkspace(workspaceId) {
      demandTracker.touchWorkspace(workspaceId);
    },

    noteCwdDemand(cwd, options) {
      const resolvedCwd = expandTilde(cwd);
      demandTracker.touchCwd(resolvedCwd);
      refreshQueue.cancel(resolvedCwd);
      if (!hasObservationInterest()) {
        return;
      }
      if (options?.ensureObserved) {
        return reconcileNow().catch((error) => {
          deps.logger.warn(
            { err: error, cwd: resolvedCwd },
            "Failed to promote workspace git observer on checkout demand",
          );
        });
      }
      if (!deps.observer.isObservingCwd(resolvedCwd)) {
        scheduleReconcile({ immediate: true });
      }
    },

    retainCwdDemand(key, cwd) {
      const resolvedCwd = expandTilde(cwd);
      const release = demandTracker.retainCwdSubscription(key, resolvedCwd);
      refreshQueue.cancel(resolvedCwd);
      scheduleReconcile({ immediate: true });
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        release();
        scheduleReconcile();
      };
    },

    forgetWorkspace(workspaceId) {
      demandTracker.clearWorkspace(workspaceId);
      deps.observer.removeForWorkspaceId(workspaceId);
      scheduleReconcile();
    },

    onAgentState(event) {
      if (event.internal || event.background) {
        return;
      }
      const bucket = deriveAgentStateBucket({
        status: event.lifecycle,
        pendingPermissionCount: event.pendingPermissionCount,
        requiresAttention: event.requiresAttention,
        attentionReason: event.attentionReason,
      });
      const nextKey = `${event.workspaceId ?? ""}:${bucket}`;
      if (lastAgentObservationKeyById.get(event.id) === nextKey) {
        return;
      }
      lastAgentObservationKeyById.set(event.id, nextKey);
      scheduleReconcile();
    },

    onAgentRemoved(agentId) {
      if (lastAgentObservationKeyById.delete(agentId)) {
        scheduleReconcile();
      }
    },

    onLiveSnapshot(cwd, snapshot) {
      if (disposed) {
        return;
      }
      const normalizedCwd = resolve(cwd);
      const nextPending = hasPendingPullRequestChecks(snapshot);
      const previousPending = lastPendingChecksByCwd.get(normalizedCwd);
      if (previousPending === nextPending) {
        return;
      }
      lastPendingChecksByCwd.set(normalizedCwd, nextPending);
      scheduleReconcile();
    },

    onDescriptorUpsert(previous, next) {
      if (workspaceObservationInputsChanged(previous, next)) {
        scheduleReconcile();
      }
    },

    onDescriptorRemoved() {
      scheduleReconcile();
    },

    scheduleReconcile,
    reconcileNow,

    isObservingCwd(cwd) {
      return deps.observer.isObservingCwd(cwd);
    },

    isObservingGitCwd(cwd) {
      return deps.observer.isObservingGitCwd(cwd);
    },

    handleBranchSnapshot(cwd, branchName) {
      deps.observer.handleBranchSnapshot(cwd, branchName);
    },

    recordDescriptorState(workspaceId, workspace) {
      deps.observer.recordDescriptorState(workspaceId, workspace);
    },

    getMetrics() {
      return {
        ...deps.observer.getMetrics(),
        oneShotRefresh: refreshQueue.getMetrics(),
      };
    },

    dispose() {
      disposed = true;
      clearTimers();
      refreshQueue.dispose();
      lastAgentObservationKeyById.clear();
      lastPendingChecksByCwd.clear();
      completedOneShotCwds.clear();
      emittedSharedSnapshotByCwd.clear();
      demandTracker.dispose();
      deps.observer.dispose();
    },
  };
}

function addTargetRef(
  ref: WorkspaceTargetRef | null | undefined,
  demandedWorkspaceIds: Set<string>,
  demandedCwds: Set<string>,
): void {
  if (!ref) {
    return;
  }
  if (ref.workspaceId) {
    demandedWorkspaceIds.add(ref.workspaceId);
  } else if (ref.cwd) {
    demandedCwds.add(resolve(ref.cwd));
  }
}

function workspaceObservationInputsChanged(
  previous: WorkspaceDescriptorPayload | null,
  next: WorkspaceDescriptorPayload,
): boolean {
  if (!previous) {
    return true;
  }
  return (
    previous.status !== next.status ||
    previous.pinnedAt !== next.pinnedAt ||
    previous.background !== next.background ||
    previous.workspaceKind !== next.workspaceKind ||
    previous.workspaceDirectory !== next.workspaceDirectory ||
    previous.lastUserMessageAt !== next.lastUserMessageAt ||
    previous.activityAt !== next.activityAt ||
    previous.statusEnteredAt !== next.statusEnteredAt ||
    previous.updatedAt !== next.updatedAt ||
    hasPendingChecksInPullRequest(previous.githubRuntime?.pullRequest) !==
      hasPendingChecksInPullRequest(next.githubRuntime?.pullRequest)
  );
}

function mergeSubscriptionDescriptor(
  candidatesById: Map<string, ReconcileCandidate>,
  workspace: WorkspaceDescriptorPayload,
): void {
  const missingGitRuntime = workspace.gitRuntime == null;
  const missingGithubRuntime = workspace.githubRuntime == null;
  const existing = candidatesById.get(workspace.id);
  if (!existing) {
    candidatesById.set(workspace.id, {
      id: workspace.id,
      workspaceDirectory: workspace.workspaceDirectory ?? "",
      workspaceKind: workspace.workspaceKind,
      background: workspace.background ?? false,
      pinnedAt: workspace.pinnedAt ?? null,
      status: workspace.status,
      hasRunningActivity: workspace.status === "running",
      lastUserMessageAt: workspace.lastUserMessageAt ?? null,
      activityAt: workspace.activityAt ?? null,
      statusEnteredAt: workspace.statusEnteredAt ?? null,
      updatedAt: workspace.updatedAt ?? null,
      createdAt: workspace.createdAt ?? null,
      hasSubscriptionDescriptor: true,
      descriptorMissingGitRuntime: missingGitRuntime,
      descriptorMissingGithubRuntime: missingGithubRuntime,
    });
    return;
  }
  existing.hasSubscriptionDescriptor = true;
  if (missingGitRuntime) {
    existing.descriptorMissingGitRuntime = true;
  }
  if (missingGithubRuntime) {
    existing.descriptorMissingGithubRuntime = true;
  }
  mergeCandidateStatus(existing, workspace.status);
  existing.lastUserMessageAt = maxValidIsoTimestamp(
    existing.lastUserMessageAt,
    workspace.lastUserMessageAt,
  );
  existing.activityAt = maxValidIsoTimestamp(existing.activityAt, workspace.activityAt);
  existing.statusEnteredAt = maxValidIsoTimestamp(
    existing.statusEnteredAt,
    workspace.statusEnteredAt,
  );
  existing.updatedAt = maxValidIsoTimestamp(existing.updatedAt, workspace.updatedAt);
  existing.createdAt = maxValidIsoTimestamp(existing.createdAt, workspace.createdAt);
}

function mergePersistedTarget(
  candidatesById: Map<string, ReconcileCandidate>,
  target: WorkspaceObservationTarget,
): void {
  const existing = candidatesById.get(target.id);
  if (!existing) {
    candidatesById.set(target.id, {
      ...target,
      hasSubscriptionDescriptor: false,
      descriptorMissingGitRuntime: false,
      descriptorMissingGithubRuntime: false,
    });
    return;
  }
  if (!existing.updatedAt) {
    existing.updatedAt = target.updatedAt;
  }
  if (!existing.createdAt) {
    existing.createdAt = target.createdAt;
  }
  // Persisted registry records are authoritative for pin/background mutations
  // before a subscription's last-emitted descriptor catches up.
  existing.pinnedAt = target.pinnedAt;
  existing.background = target.background;
}

function mergeCandidateStatus(
  candidate: ActiveWorkspaceCandidate,
  nextStatus: WorkspaceStateBucket | undefined,
): void {
  if (!nextStatus) {
    return;
  }
  if (nextStatus === "running") {
    candidate.hasRunningActivity = true;
  }
  if (
    candidate.status === undefined ||
    getWorkspaceStateBucketPriority(nextStatus) < getWorkspaceStateBucketPriority(candidate.status)
  ) {
    candidate.status = nextStatus;
  }
}
