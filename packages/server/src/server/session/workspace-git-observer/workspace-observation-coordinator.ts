import { resolve } from "node:path";
import type pino from "pino";
import {
  deriveAgentStateBucket,
  getWorkspaceStateBucketPriority,
  type WorkspaceStateBucket,
} from "@getpaseo/protocol/agent-state-bucket";
import type { WorkspaceDescriptorPayload } from "../../messages.js";
import type {
  WorkspaceObservationStatusSnapshot,
  WorkspaceObservationTarget,
} from "../../workspace-directory.js";
import { expandTilde } from "../../../utils/path.js";
import {
  ACTIVE_WORKSPACE_POLICY_DEFAULTS,
  nextAmbientRecencyExpiryMs,
  selectObservedWorkspaces,
  type ActiveWorkspaceCandidate,
  type ActiveWorkspacePolicyConfig,
} from "./active-workspace-policy.js";
import { createWorkspaceDemandTracker, MAX_TIMER_DELAY_MS } from "./workspace-demand-tracker.js";
import type {
  WorkspaceGitObserverMetrics,
  WorkspaceGitObserverService,
} from "./workspace-git-observer-service.js";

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
  now?: () => number;
  debounceMs?: number;
  demandLeaseMs?: number;
  policyConfig?: ActiveWorkspacePolicyConfig;
}

/**
 * Owns the complete per-session workspace observation lifecycle: Tier 1 demand leases and
 * subscription refs, Tier 2 active-workspace policy selection, debounced single-flight
 * reconciliation, and ambient recency expiry timers.
 *
 * Session supplies lightweight read-only signal sources and forwards lifecycle events;
 * every watch decision and timer lives behind this single boundary.
 */
export interface WorkspaceObservationCoordinator {
  touchWorkspace(workspaceId: string): void;
  noteCwdDemand(cwd: string, options?: { ensureObserved?: boolean }): Promise<void> | void;
  retainCwdDemand(key: string, cwd: string): () => void;
  forgetWorkspace(workspaceId: string): void;
  onAgentState(event: AgentObservationStateEvent): void;
  onAgentRemoved(agentId: string): void;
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
  getMetrics(): WorkspaceGitObserverMetrics;
  dispose(): void;
}

export function createWorkspaceObservationCoordinator(
  deps: WorkspaceObservationCoordinatorDeps,
): WorkspaceObservationCoordinator {
  const now = deps.now ?? (() => Date.now());
  const debounceMs = deps.debounceMs ?? DEFAULT_RECONCILE_DEBOUNCE_MS;
  const policyConfig = deps.policyConfig ?? ACTIVE_WORKSPACE_POLICY_DEFAULTS;

  const demandTracker = createWorkspaceDemandTracker({
    demandLeaseMs: deps.demandLeaseMs,
    now,
    onLeaseExpired: () => {
      scheduleReconcile();
    },
  });

  const lastAgentObservationKeyById = new Map<string, string>();
  let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  let recencyTimer: ReturnType<typeof setTimeout> | null = null;
  let reconcileInFlight: Promise<void> | null = null;
  let reconcilePending = false;
  let disposed = false;

  function hasObservationInterest(): boolean {
    return deps.hasWorkspaceSubscriptions() || deps.wantsCheckoutStatusUpdates();
  }

  function clearTimers(): void {
    if (reconcileTimer !== null) {
      clearTimeout(reconcileTimer);
      reconcileTimer = null;
    }
    if (recencyTimer !== null) {
      clearTimeout(recencyTimer);
      recencyTimer = null;
    }
  }

  function scheduleRecencyExpiry(
    selected: readonly ActiveWorkspaceCandidate[],
    demandedWorkspaceIds: ReadonlySet<string>,
    demandedCwds: ReadonlySet<string>,
    nowMs: number,
  ): void {
    if (recencyTimer !== null) {
      clearTimeout(recencyTimer);
      recencyTimer = null;
    }
    if (disposed) {
      return;
    }
    const nextExpiryMs = nextAmbientRecencyExpiryMs({
      selected,
      demandedWorkspaceIds,
      demandedCwds,
      config: policyConfig,
    });
    if (nextExpiryMs === null) {
      return;
    }
    // Wait 1ms past the boundary so latestWorkspaceActivityMs(candidate) < nowMs - recencyWindowMs.
    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(1, nextExpiryMs - nowMs + 1));
    recencyTimer = setTimeout(() => {
      recencyTimer = null;
      scheduleReconcile({ immediate: true });
    }, delayMs);
    recencyTimer.unref?.();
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

  async function buildCandidates(): Promise<ActiveWorkspaceCandidate[]> {
    const candidatesById = new Map<string, ActiveWorkspaceCandidate>();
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
      candidate.activityAt = maxIsoTimestamp(candidate.activityAt, snapshot.activityAt);
      candidate.updatedAt = maxIsoTimestamp(candidate.updatedAt, snapshot.updatedAt);
      candidate.lastUserMessageAt = maxIsoTimestamp(
        candidate.lastUserMessageAt,
        snapshot.lastUserMessageAt,
      );
    }

    return Array.from(candidatesById.values());
  }

  async function runReconcilePass(): Promise<void> {
    if (disposed) {
      return;
    }
    if (!hasObservationInterest()) {
      if (recencyTimer !== null) {
        clearTimeout(recencyTimer);
        recencyTimer = null;
      }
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

    const selected = selectObservedWorkspaces({
      candidates,
      demandedWorkspaceIds,
      demandedCwds,
      nowMs,
      config: policyConfig,
    });
    deps.observer.reconcileObservers(selected);
    scheduleRecencyExpiry(selected, demandedWorkspaceIds, demandedCwds, nowMs);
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
      const release = demandTracker.retainCwdSubscription(key, expandTilde(cwd));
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
      return deps.observer.getMetrics();
    },

    dispose() {
      disposed = true;
      clearTimers();
      lastAgentObservationKeyById.clear();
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
    previous.updatedAt !== next.updatedAt
  );
}

function mergeSubscriptionDescriptor(
  candidatesById: Map<string, ActiveWorkspaceCandidate>,
  workspace: WorkspaceDescriptorPayload,
): void {
  const existing = candidatesById.get(workspace.id);
  if (!existing) {
    candidatesById.set(workspace.id, {
      id: workspace.id,
      workspaceDirectory: workspace.workspaceDirectory ?? "",
      workspaceKind: workspace.workspaceKind,
      background: workspace.background ?? false,
      pinnedAt: workspace.pinnedAt ?? null,
      status: workspace.status,
      lastUserMessageAt: workspace.lastUserMessageAt ?? null,
      activityAt: workspace.activityAt ?? null,
      statusEnteredAt: workspace.statusEnteredAt ?? null,
      updatedAt: workspace.updatedAt ?? null,
      createdAt: workspace.createdAt ?? null,
    });
    return;
  }
  mergeCandidateStatus(existing, workspace.status);
  existing.lastUserMessageAt = maxIsoTimestamp(
    existing.lastUserMessageAt,
    workspace.lastUserMessageAt,
  );
  existing.activityAt = maxIsoTimestamp(existing.activityAt, workspace.activityAt);
  existing.statusEnteredAt = maxIsoTimestamp(existing.statusEnteredAt, workspace.statusEnteredAt);
  existing.updatedAt = maxIsoTimestamp(existing.updatedAt, workspace.updatedAt);
  existing.createdAt = maxIsoTimestamp(existing.createdAt, workspace.createdAt);
}

function mergePersistedTarget(
  candidatesById: Map<string, ActiveWorkspaceCandidate>,
  target: WorkspaceObservationTarget,
): void {
  const existing = candidatesById.get(target.id);
  if (!existing) {
    candidatesById.set(target.id, { ...target });
    return;
  }
  if (!existing.updatedAt) {
    existing.updatedAt = target.updatedAt;
  }
  if (!existing.createdAt) {
    existing.createdAt = target.createdAt;
  }
  if (existing.pinnedAt === undefined) {
    existing.pinnedAt = target.pinnedAt;
  }
  if (existing.background === undefined) {
    existing.background = target.background;
  }
}

function mergeCandidateStatus(
  candidate: ActiveWorkspaceCandidate,
  nextStatus: WorkspaceStateBucket | undefined,
): void {
  if (!nextStatus) {
    return;
  }
  if (
    candidate.status === undefined ||
    getWorkspaceStateBucketPriority(nextStatus) < getWorkspaceStateBucketPriority(candidate.status)
  ) {
    candidate.status = nextStatus;
  }
}

function maxIsoTimestamp(
  left: string | null | undefined,
  right: string | null | undefined,
): string | null {
  if (!left) {
    return right ?? null;
  }
  if (!right) {
    return left;
  }
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (!Number.isFinite(leftMs)) {
    return right;
  }
  if (!Number.isFinite(rightMs)) {
    return left;
  }
  return rightMs > leftMs ? right : left;
}
