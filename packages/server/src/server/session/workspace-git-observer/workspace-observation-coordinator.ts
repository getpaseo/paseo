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
import {
  snapshotHasForgeLookup,
  type WorkspaceGitRuntimeSnapshot,
} from "../../workspace-git-service.js";
import { expandTilde } from "../../../utils/path.js";
import {
  ACTIVE_WORKSPACE_POLICY_DEFAULTS,
  hasOpenPullRequest,
  isOpenPullRequest,
  isSnapshotHydrated,
  planWorkspaceObservation,
  type ActiveWorkspaceCandidate,
} from "./active-workspace-policy.js";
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
const DEFAULT_TRANSIENT_FORGE_RETRY_DELAYS_MS: readonly number[] = [30_000, 120_000, 300_000];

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

interface ScheduleRetryTimerOptions {
  nowMs?: number;
  futureOnly?: boolean;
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
  isRuntimeSnapshotStale: (cwd: string) => boolean;
  refreshWorkspaceSnapshot: (
    cwd: string,
    options?: { force?: boolean },
  ) => Promise<WorkspaceGitRuntimeSnapshot>;
  onOneShotSnapshot: (cwd: string) => Promise<void> | void;
  now?: () => number;
  debounceMs?: number;
  demandLeaseMs?: number;
  oneShotRefreshConcurrency?: number;
  transientRetryDelaysMs?: readonly number[];
}

export interface WorkspaceObservationCoordinatorMetrics extends WorkspaceGitObserverMetrics {
  oneShotRefresh: WorkspaceRefreshQueueMetrics;
}

/**
 * Owns the complete per-session workspace observation lifecycle:
 * - Mode 1 (Full Live Watch, uncapped): demand leases/subscriptions and foreground running
 *   workspaces (working-tree + `.git` + `paseo.json` + Forge PR polling).
 * - Mode 2 (Forge-Only PR Poll, zero file watchers): non-demanded, non-running foreground Git
 *   workspaces with an open PR (pending or settled checks), automatically released on merge/close.
 * - Mode 3 (Prioritized One-Shot Refresh, bounded concurrency, zero persistent watchers):
 *   hydrates Git + Forge PR/check metadata for unwatched foreground workspaces in priority order
 *   (post-live-watch forced flush -> `attention` -> `pinned` -> recent -> rest), attaches Mode 2
 *   when an open PR is discovered, retries transient `forge.error` with bounded backoff, and
 *   preempts immediately on focus/demand.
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
  isObservingForgeCwd(cwd: string): boolean;
  handleBranchSnapshot(cwd: string, branchName: string | null): void;
  recordDescriptorState(workspaceId: string, workspace: WorkspaceDescriptorPayload | null): void;
  getMetrics(): WorkspaceObservationCoordinatorMetrics;
  dispose(): void;
}

interface CwdObservationState {
  inPreviousLiveWatch: boolean;
  lastOpenPr: boolean | null;
  needsForcedRefresh: boolean;
  retryAttempts: number;
  retryAtMs: number | null;
  emittedSharedSnapshot: WorkspaceGitRuntimeSnapshot | null;
}

export function createWorkspaceObservationCoordinator(
  deps: WorkspaceObservationCoordinatorDeps,
): WorkspaceObservationCoordinator {
  const now = deps.now ?? (() => Date.now());
  const debounceMs = deps.debounceMs ?? DEFAULT_RECONCILE_DEBOUNCE_MS;
  const oneShotRefreshConcurrency =
    deps.oneShotRefreshConcurrency ?? ACTIVE_WORKSPACE_POLICY_DEFAULTS.oneShotRefreshConcurrency;
  const transientRetryDelaysMs =
    deps.transientRetryDelaysMs ?? DEFAULT_TRANSIENT_FORGE_RETRY_DELAYS_MS;

  const demandTracker = createWorkspaceDemandTracker({
    demandLeaseMs: deps.demandLeaseMs,
    now,
    onLeaseExpired: () => {
      scheduleReconcile();
    },
  });

  const lastAgentObservationKeyById = new Map<string, string>();
  const cwdStateByCwd = new Map<string, CwdObservationState>();
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let transientRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileInFlight: Promise<void> | null = null;
  let reconcilePending = false;
  let disposed = false;

  function getOrCreateCwdState(cwd: string): CwdObservationState {
    let state = cwdStateByCwd.get(cwd);
    if (!state) {
      state = {
        inPreviousLiveWatch: false,
        lastOpenPr: null,
        needsForcedRefresh: false,
        retryAttempts: 0,
        retryAtMs: null,
        emittedSharedSnapshot: null,
      };
      cwdStateByCwd.set(cwd, state);
    }
    return state;
  }

  function resetCwdTracking(): void {
    cwdStateByCwd.clear();
  }

  function scheduleNextTransientRetryTimer(options?: ScheduleRetryTimerOptions): void {
    if (transientRetryTimer !== null) {
      clearTimeout(transientRetryTimer);
      transientRetryTimer = null;
    }
    if (disposed || !hasObservationInterest() || cwdStateByCwd.size === 0) {
      return;
    }
    const nowMs = options?.nowMs ?? now();
    const futureOnly = options?.futureOnly === true;
    let earliestRetryAtMs: number | null = null;
    for (const state of cwdStateByCwd.values()) {
      if (state.retryAtMs === null) {
        continue;
      }
      if (futureOnly && state.retryAtMs <= nowMs) {
        continue;
      }
      if (earliestRetryAtMs === null || state.retryAtMs < earliestRetryAtMs) {
        earliestRetryAtMs = state.retryAtMs;
      }
    }
    if (earliestRetryAtMs === null) {
      return;
    }
    const delayMs = Math.max(0, earliestRetryAtMs - nowMs);
    transientRetryTimer = setTimeout(() => {
      transientRetryTimer = null;
      scheduleReconcile({ immediate: true });
    }, delayMs);
    transientRetryTimer.unref?.();
  }

  function recordAmbientRefreshFailure(cwd: string): void {
    const state = getOrCreateCwdState(cwd);
    state.retryAttempts += 1;
    // Bounded backoff capped at the last configured interval (default 30s -> 120s -> 300s repeating)
    // so a multi-minute Forge outage recovers automatically without tight-looping.
    let delayMs: number | null = null;
    if (transientRetryDelaysMs.length > 0) {
      const delayIndex = Math.min(state.retryAttempts - 1, transientRetryDelaysMs.length - 1);
      delayMs = transientRetryDelaysMs[delayIndex] ?? null;
    }
    if (delayMs !== null) {
      state.retryAtMs = now() + delayMs;
    } else {
      state.retryAtMs = null;
    }
    scheduleNextTransientRetryTimer();
  }

  function clearCwdRetryTracking(cwd: string): void {
    const state = cwdStateByCwd.get(cwd);
    if (!state || (state.retryAttempts === 0 && state.retryAtMs === null)) {
      return;
    }
    state.retryAttempts = 0;
    state.retryAtMs = null;
    scheduleNextTransientRetryTimer();
  }

  function isSuppressedFromAmbientHydration(cwd: string, nowMs: number): boolean {
    const state = cwdStateByCwd.get(cwd);
    if (!state || state.retryAttempts === 0) {
      return false;
    }
    return state.retryAtMs === null || nowMs < state.retryAtMs;
  }

  const refreshQueue = createWorkspaceRefreshQueue<WorkspaceGitRuntimeSnapshot>({
    concurrency: oneShotRefreshConcurrency,
    refresh: (cwd) => {
      const force =
        Boolean(cwdStateByCwd.get(cwd)?.needsForcedRefresh) || deps.isRuntimeSnapshotStale(cwd);
      let refreshOptions: { force?: boolean } | undefined;
      if (force) {
        refreshOptions = { force: true };
      }
      return deps.refreshWorkspaceSnapshot(cwd, refreshOptions);
    },
    onSuccess: async (cwd, snapshot) => {
      if (disposed || !hasObservationInterest()) {
        return;
      }
      const state = getOrCreateCwdState(cwd);
      const snapshotHydrated = isSnapshotHydrated(snapshot);
      const stillStale = deps.isRuntimeSnapshotStale(cwd);
      const hydrated = snapshotHydrated && !stillStale;
      if (hydrated) {
        // Only clear `needsForcedRefresh` once an authoritative hydrated read succeeds so a
        // retry after a failed live-watch exit flush still passes `{ force: true }`.
        state.needsForcedRefresh = false;
        clearCwdRetryTracking(cwd);
        state.emittedSharedSnapshot = snapshot;
      } else if (!snapshotHydrated) {
        // A Forge error leaves a previously stale workspace stale too; always apply retry
        // backoff instead of tight-looping immediately.
        recordAmbientRefreshFailure(cwd);
      }
      try {
        await deps.onOneShotSnapshot(cwd);
      } catch (error) {
        deps.logger.warn(
          { err: error, cwd },
          "Failed to emit workspace update after one-shot git refresh",
        );
      }
      if (disposed || !hasObservationInterest()) {
        return;
      }
      if (snapshotHydrated && stillStale) {
        // The read succeeded with Forge data, but a newer invalidation arrived mid-flight:
        // immediately re-reconcile now that the active queue slot is released.
        scheduleReconcile({ immediate: true });
        return;
      }
      // Only update open-PR polling decisions from an authoritative Forge result; a transient
      // `forge.error` must never tear down active Forge polling for a previously open PR.
      if (hydrated) {
        const nextOpenPr = hasOpenPullRequest(snapshot);
        const wasObservingForge = deps.observer.isObservingForgeCwd(cwd);
        if (nextOpenPr !== wasObservingForge) {
          state.lastOpenPr = nextOpenPr;
          scheduleReconcile({ immediate: true });
        }
      }
    },
    onError: (cwd, error) => {
      if (disposed) {
        return;
      }
      recordAmbientRefreshFailure(cwd);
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
    if (transientRetryTimer !== null) {
      clearTimeout(transientRetryTimer);
      transientRetryTimer = null;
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

  function applyRuntimeStateToCandidate(candidate: ReconcileCandidate, nowMs: number): void {
    const resolvedCwd = resolve(candidate.workspaceDirectory);
    const runtimeSnapshot = deps.getRuntimeSnapshot(resolvedCwd);
    const cwdState = cwdStateByCwd.get(resolvedCwd);
    const isStale = deps.isRuntimeSnapshotStale(resolvedCwd);
    const forcedByState = cwdState?.needsForcedRefresh === true;
    const hasHydratedSnapshot = isSnapshotHydrated(runtimeSnapshot);
    const hydrated = !isStale && !forcedByState && hasHydratedSnapshot;
    if (hydrated) {
      clearCwdRetryTracking(resolvedCwd);
    }
    const suppressed = isSuppressedFromAmbientHydration(resolvedCwd, nowMs);
    const hasCachedOpenPr = !hydrated && cwdState?.lastOpenPr === true;
    const needsRefresh = forcedByState || isStale;
    candidate.hasOpenPullRequest = hasOpenPullRequest(runtimeSnapshot) || hasCachedOpenPr;
    candidate.hasHydratedSnapshot = hydrated || suppressed;
    candidate.needsForcedRefresh = !suppressed && needsRefresh;
  }

  async function buildCandidates(nowMs: number): Promise<ReconcileCandidate[]> {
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
      applyRuntimeStateToCandidate(candidate, nowMs);
    }

    return Array.from(candidatesById.values());
  }

  function pruneInactiveCwdTracking(candidates: readonly ReconcileCandidate[]): void {
    // Prune per-cwd hydration tracking when no active workspace still points at a directory,
    // so a newly created workspace reusing a removed workspace's path hydrates cleanly.
    const activeCwds = new Set(
      candidates.map((candidate) => resolve(candidate.workspaceDirectory)),
    );
    let prunedRetry = false;
    for (const [cwd, state] of Array.from(cwdStateByCwd.entries())) {
      if (!activeCwds.has(cwd)) {
        if (state.retryAtMs !== null) {
          prunedRetry = true;
        }
        cwdStateByCwd.delete(cwd);
      }
    }
    if (prunedRetry) {
      scheduleNextTransientRetryTimer();
    }
  }

  function shouldEmitSharedSnapshot(
    candidate: ReconcileCandidate,
    runtimeSnapshot: WorkspaceGitRuntimeSnapshot,
  ): boolean {
    if (candidate.descriptorMissingGitRuntime) {
      return true;
    }
    return candidate.descriptorMissingGithubRuntime && snapshotHasForgeLookup(runtimeSnapshot);
  }

  function emitSharedHydratedSnapshots(
    candidates: readonly ReconcileCandidate[],
    excludedCwds: ReadonlySet<string>,
  ): void {
    // If another session hydrated a shared runtime snapshot after this session bootstrapped
    // without Git/Forge data, push the cached snapshot to this session without re-running Git.
    const emittedThisPass = new Set<string>();
    for (const candidate of candidates) {
      const isBackground = candidate.background;
      const isDirectoryOnly = candidate.workspaceKind === "directory";
      const missingSubscriptionDescriptor = !candidate.hasSubscriptionDescriptor;
      if (isBackground || isDirectoryOnly || missingSubscriptionDescriptor) {
        continue;
      }
      const resolvedCwd = resolve(candidate.workspaceDirectory);
      const isExcluded = excludedCwds.has(resolvedCwd);
      const alreadyHandled = emittedThisPass.has(resolvedCwd);
      const isStale = deps.isRuntimeSnapshotStale(resolvedCwd);
      if (isExcluded || alreadyHandled || isStale) {
        continue;
      }
      const runtimeSnapshot = deps.getRuntimeSnapshot(resolvedCwd);
      if (!runtimeSnapshot || !isSnapshotHydrated(runtimeSnapshot)) {
        continue;
      }
      const cwdState = getOrCreateCwdState(resolvedCwd);
      const alreadyEmitted = cwdState.emittedSharedSnapshot === runtimeSnapshot;
      const needsSharedEmission = shouldEmitSharedSnapshot(candidate, runtimeSnapshot);
      if (alreadyEmitted || !needsSharedEmission) {
        continue;
      }
      emittedThisPass.add(resolvedCwd);
      cwdState.emittedSharedSnapshot = runtimeSnapshot;
      void Promise.resolve(deps.onOneShotSnapshot(resolvedCwd)).catch((error) => {
        deps.logger.warn(
          { err: error, cwd: resolvedCwd },
          "Failed to emit workspace update for shared hydrated snapshot",
        );
      });
    }
  }

  function markExitedLiveWatchCwds(
    candidates: readonly ReconcileCandidate[],
    nextLiveGitCwds: ReadonlySet<string>,
  ): boolean {
    if (!deps.hasWorkspaceSubscriptions()) {
      return false;
    }
    const activeForegroundGitCwds = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate.background && candidate.workspaceKind !== "directory") {
        activeForegroundGitCwds.add(resolve(candidate.workspaceDirectory));
      }
    }
    const newlyExitedCwds = new Set<string>();
    for (const [previousCwd, state] of cwdStateByCwd.entries()) {
      const leftLiveWatch = state.inPreviousLiveWatch && !nextLiveGitCwds.has(previousCwd);
      const isForegroundGit = activeForegroundGitCwds.has(previousCwd);
      if (leftLiveWatch && isForegroundGit && !state.needsForcedRefresh) {
        state.needsForcedRefresh = true;
        clearCwdRetryTracking(previousCwd);
        newlyExitedCwds.add(previousCwd);
      }
    }
    if (newlyExitedCwds.size > 0) {
      for (const candidate of candidates) {
        if (newlyExitedCwds.has(resolve(candidate.workspaceDirectory))) {
          candidate.needsForcedRefresh = true;
        }
      }
      return true;
    }
    return false;
  }

  function syncObservedCwdTracking(
    liveWatch: readonly ActiveWorkspaceCandidate[],
    forgePoll: readonly ActiveWorkspaceCandidate[],
  ): Set<string> {
    const nextLiveGitCwds = new Set<string>();
    const nextTrackedForgeCwds = new Set<string>();
    for (const candidate of liveWatch) {
      const resolvedCwd = resolve(candidate.workspaceDirectory);
      refreshQueue.cancel(resolvedCwd);
      const state = getOrCreateCwdState(resolvedCwd);
      state.needsForcedRefresh = false;
      if (candidate.workspaceKind !== "directory") {
        nextLiveGitCwds.add(resolvedCwd);
        nextTrackedForgeCwds.add(resolvedCwd);
        clearCwdRetryTracking(resolvedCwd);
        state.emittedSharedSnapshot = null;
        state.lastOpenPr = candidate.hasOpenPullRequest === true;
      }
    }
    for (const candidate of forgePoll) {
      const resolvedCwd = resolve(candidate.workspaceDirectory);
      nextTrackedForgeCwds.add(resolvedCwd);
      getOrCreateCwdState(resolvedCwd).lastOpenPr = true;
    }
    for (const [cwd, state] of cwdStateByCwd.entries()) {
      state.inPreviousLiveWatch = nextLiveGitCwds.has(cwd);
      if (!nextTrackedForgeCwds.has(cwd)) {
        state.lastOpenPr = null;
      }
    }
    return nextLiveGitCwds;
  }

  async function runReconcilePass(): Promise<void> {
    if (disposed) {
      return;
    }
    if (!hasObservationInterest()) {
      clearTimers();
      refreshQueue.clear();
      resetCwdTracking();
      deps.observer.reconcileObservers([], { forgePoll: [] });
      return;
    }

    const nowMs = now();
    const { demandedWorkspaceIds, demandedCwds } = await collectDemandedTargets(nowMs);
    if (disposed) {
      return;
    }
    const candidates = await buildCandidates(nowMs);
    if (disposed) {
      return;
    }

    pruneInactiveCwdTracking(candidates);

    let plan = planWorkspaceObservation({
      candidates,
      demandedWorkspaceIds,
      demandedCwds,
    });
    const plannedLiveGitCwds = new Set(
      plan.liveWatch
        .filter((candidate) => candidate.workspaceKind !== "directory")
        .map((candidate) => resolve(candidate.workspaceDirectory)),
    );
    if (markExitedLiveWatchCwds(candidates, plannedLiveGitCwds)) {
      plan = planWorkspaceObservation({
        candidates,
        demandedWorkspaceIds,
        demandedCwds,
      });
    }

    const nextLiveGitCwds = syncObservedCwdTracking(plan.liveWatch, plan.forgePoll);

    deps.observer.reconcileObservers(plan.liveWatch, {
      forgePoll: plan.forgePoll,
    });
    if (deps.hasWorkspaceSubscriptions()) {
      const oneShotCwds = plan.oneShotRefresh.map((candidate) =>
        resolve(candidate.workspaceDirectory),
      );
      refreshQueue.sync(oneShotCwds);
      emitSharedHydratedSnapshots(candidates, new Set([...nextLiveGitCwds, ...oneShotCwds]));
      scheduleNextTransientRetryTimer({ nowMs, futureOnly: true });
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
      const state = cwdStateByCwd.get(resolve(resolvedCwd));
      if (state) {
        state.needsForcedRefresh = false;
      }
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
      const state = cwdStateByCwd.get(resolve(resolvedCwd));
      if (state) {
        state.needsForcedRefresh = false;
      }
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
      const state = getOrCreateCwdState(normalizedCwd);
      const hasFreshHydratedSnapshot =
        isSnapshotHydrated(snapshot) && !deps.isRuntimeSnapshotStale(normalizedCwd);
      const hasPendingForcedRefresh = state.needsForcedRefresh;
      if (hasFreshHydratedSnapshot && !hasPendingForcedRefresh) {
        clearCwdRetryTracking(normalizedCwd);
      }
      const nextOpenPr = hasOpenPullRequest(snapshot);
      if (state.lastOpenPr === nextOpenPr) {
        return;
      }
      state.lastOpenPr = nextOpenPr;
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

    isObservingForgeCwd(cwd) {
      return deps.observer.isObservingForgeCwd(cwd);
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
      resetCwdTracking();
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
    isOpenPullRequest(previous.githubRuntime?.pullRequest) !==
      isOpenPullRequest(next.githubRuntime?.pullRequest)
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
      projectRootPath: workspace.projectRootPath,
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
  existing.projectRootPath = target.projectRootPath;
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
