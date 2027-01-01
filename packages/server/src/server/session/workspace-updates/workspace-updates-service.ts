import equal from "fast-deep-equal";
import type pino from "pino";
import type {
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
  WorkspaceProjectDescriptorPayload,
} from "../../messages.js";
import {
  shouldEmitPendingBootstrapUpdate,
  type BootstrapUpdateSnapshot,
} from "../../workspace-bootstrap-dedupe.js";
import {
  workspaceIdsOnCheckout,
  type WorkspaceDirectory,
  type WorkspaceUpdatesFilter,
} from "../../workspace-directory.js";
import type { ProjectMutation, WorkspaceRegistry } from "../../workspace-registry.js";
import type { DirectorySyncService } from "../../directory-sync/index.js";
import type { OwnedSubscription } from "../owned-subscriptions/index.js";
import type { WorkspaceObservationCoordinator } from "../workspace-git-observer/workspace-observation-coordinator.js";

type WorkspaceUpdatePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace_update" }
>["payload"];

export interface WorkspaceUpdateOptions {
  removedProjectId?: string;
  optimisticStatus?: WorkspaceDescriptorPayload["status"];
}

interface PendingWorkspaceFlush {
  optionsByWorkspaceId: Map<string, WorkspaceUpdateOptions | undefined>;
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface SubscriptionState {
  subscriptionId: string;
  owner: OwnedSubscription;
  syncEnabled: boolean;
  filter: WorkspaceUpdatesFilter;
  isBootstrapping: boolean;
  snapshotByWorkspaceId: Map<string, BootstrapUpdateSnapshot>;
  pendingUpdatesByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  lastEmittedByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  visibleEmptyProjectIds: Set<string>;
  activeFlush: Promise<void> | null;
  queuedFlush: PendingWorkspaceFlush | null;
  outboundPacedByWorkspaceId: Map<string, WorkspaceUpdatePayload>;
  outboundPump: Promise<void> | null;
}

/** One observer's bootstrap: updates are held until the snapshot it was sent is known. */
export interface WorkspaceUpdatesSubscription {
  /** Record what the observer is about to receive, before sending it. */
  seed(snapshot: {
    workspaces: WorkspaceDescriptorPayload[];
    emptyProjects: WorkspaceProjectDescriptorPayload[];
  }): void;
  /** Release the held updates that are newer than the snapshot, then stream. */
  goLive(): void;
}

/** Owns filtered workspace descriptor updates for independent observers. */
export interface WorkspaceUpdatesService {
  subscribe(input: {
    owner: OwnedSubscription;
    filter: WorkspaceUpdatesFilter;
    syncEnabled: boolean;
  }): WorkspaceUpdatesSubscription;
  unsubscribe(subscriptionId: string): void;
  hasSubscriptions(): boolean;
  /** Descriptors currently shown to observers, repeated for each observer that has one. */
  listSubscribedWorkspaces(): WorkspaceDescriptorPayload[];
  emitForWorkspaceIds(
    workspaceIds: Iterable<string>,
    options?: WorkspaceUpdateOptions,
  ): Promise<void>;
  /** Every workspace whose own cwd is this folder derives its git facts from it. */
  emitForCwd(cwd: string): Promise<void>;
  /** Announce a workspace this client just created, whether or not it observes workspaces. */
  emitCreated(
    workspace: WorkspaceDescriptorPayload,
    optimisticStatus?: WorkspaceDescriptorPayload["status"],
  ): Promise<void>;
  applyProjectMutation(mutation: ProjectMutation): Promise<void>;
  /**
   * Coalesce a batch of work into one update per workspace. Plain emits for the target
   * workspaces are held while `work` runs. Workspaces `work` marks as affected are
   * emitted afterwards along with any that were held.
   */
  holdWhile(
    workspaceIds: ReadonlySet<string>,
    work: (affectedWorkspaceIds: Set<string>) => Promise<void>,
  ): Promise<void>;
}

export interface WorkspaceUpdatesServiceDeps {
  workspaceRegistry: Pick<WorkspaceRegistry, "get" | "listActive" | "isBroadcastDeferred">;
  workspaceDirectory: Pick<WorkspaceDirectory, "matchesFilter" | "listEmptyProjects">;
  describeWorkspaces(
    workspaceIds: Iterable<string>,
  ): Promise<Map<string, WorkspaceDescriptorPayload>>;
  directorySync: Pick<DirectorySyncService, "sequenceWorkspaceUpdate">;
  observation: Pick<
    WorkspaceObservationCoordinator,
    "forgetWorkspace" | "recordDescriptorState" | "onDescriptorUpsert" | "onDescriptorRemoved"
  >;
  supportsProjectless(source: object): boolean;
  runForSource(source: object, run: () => Promise<void>): Promise<void>;
  emit(message: SessionOutboundMessage): void;
  logger: pino.Logger;
}

function mergeUpdateOptions(
  existing: WorkspaceUpdateOptions | undefined,
  incoming: WorkspaceUpdateOptions | undefined,
): WorkspaceUpdateOptions | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  return {
    optimisticStatus: incoming.optimisticStatus ?? existing.optimisticStatus,
    removedProjectId: incoming.removedProjectId ?? existing.removedProjectId,
  };
}

function shouldSkipRemoval(
  lastEmitted: WorkspaceUpdatePayload | undefined,
  removedProjectId: string | undefined,
): boolean {
  if (lastEmitted?.kind === "remove") {
    return !removedProjectId || lastEmitted.removedProjectId === removedProjectId;
  }
  return !lastEmitted && !removedProjectId;
}

function updatedWorkspaceId(payload: WorkspaceUpdatePayload): string {
  return payload.kind === "upsert" ? payload.workspace.id : payload.id;
}

function parseActivityAt(activityAt: string | null | undefined): number | null {
  const parsed = activityAt ? Date.parse(activityAt) : null;
  return Number.isNaN(parsed) ? null : parsed;
}

function toBootstrapSnapshot(workspace: WorkspaceDescriptorPayload): BootstrapUpdateSnapshot {
  return {
    status: workspace.status,
    statusEnteredAt: workspace.statusEnteredAt ?? null,
    activityAtMs: parseActivityAt(workspace.activityAt),
    waitingOn: workspace.waitingOn,
    heartbeatCount: workspace.heartbeatCount,
  };
}

function recordVisibility(sub: SubscriptionState, payload: WorkspaceUpdatePayload): void {
  if (payload.kind === "upsert") {
    if (payload.workspace.projectId) {
      sub.visibleEmptyProjectIds.delete(payload.workspace.projectId);
    }
    return;
  }
  if (payload.emptyProject) {
    sub.visibleEmptyProjectIds.add(payload.emptyProject.projectId);
  }
  if (payload.removedProjectId) {
    sub.visibleEmptyProjectIds.delete(payload.removedProjectId);
  }
}

export function createWorkspaceUpdatesService(
  deps: WorkspaceUpdatesServiceDeps,
): WorkspaceUpdatesService {
  const subscriptions = new Map<string, SubscriptionState>();
  const heldCounts = new Map<string, number>();
  const heldPending = new Set<string>();

  function isCurrent(sub: SubscriptionState): boolean {
    return subscriptions.get(sub.subscriptionId) === sub;
  }

  function sendPaced(sub: SubscriptionState, payloads: readonly WorkspaceUpdatePayload[]): void {
    if (payloads.length === 0 || !isCurrent(sub)) {
      return;
    }
    if (payloads.length === 1) {
      const payload = payloads[0];
      const workspaceId = updatedWorkspaceId(payload);
      // Supersede any older unsent burst frame for this workspace before emitting immediately
      // so interactive RPC handlers (create/open/detach) never wait behind or get overwritten
      // by a draining multi-workspace burst.
      sub.outboundPacedByWorkspaceId.delete(workspaceId);
      recordVisibility(sub, payload);
      sub.lastEmittedByWorkspaceId.set(workspaceId, payload);
      sub.owner.emit({ type: "workspace_update", payload });
      return;
    }
    // Queue multi-workspace bursts for paced one-at-a-time draining without holding
    // `activeFlush` or blocking unrelated interactive RPC replies. Latest-wins per
    // workspace ID prevents stale queued frames from overwriting newer state.
    for (const payload of payloads) {
      const workspaceId = updatedWorkspaceId(payload);
      recordVisibility(sub, payload);
      sub.lastEmittedByWorkspaceId.set(workspaceId, payload);
      sub.outboundPacedByWorkspaceId.set(workspaceId, payload);
    }
    if (!sub.outboundPump) {
      pumpOutbound(sub);
    }
  }

  function pumpOutbound(sub: SubscriptionState): void {
    const pump = (async () => {
      while (sub.outboundPacedByWorkspaceId.size > 0) {
        if (!isCurrent(sub) || sub.owner.signal.aborted) {
          sub.outboundPacedByWorkspaceId.clear();
          return;
        }
        const nextEntry = sub.outboundPacedByWorkspaceId.entries().next().value;
        if (!nextEntry) {
          return;
        }
        const [workspaceId, payload] = nextEntry;
        sub.outboundPacedByWorkspaceId.delete(workspaceId);
        try {
          await sub.owner.emitAndWait({ type: "workspace_update", payload });
        } catch (error) {
          sub.outboundPacedByWorkspaceId.clear();
          if (!sub.owner.signal.aborted) {
            deps.logger.debug(
              { err: error, subscriptionId: sub.subscriptionId },
              "Stopping workspace_update burst after send failure",
            );
          }
          return;
        }
      }
    })().finally(() => {
      if (sub.outboundPump === pump) {
        sub.outboundPump = null;
      }
      if (sub.outboundPacedByWorkspaceId.size > 0 && isCurrent(sub) && !sub.owner.signal.aborted) {
        pumpOutbound(sub);
      }
    });
    sub.outboundPump = pump;
  }

  function goLive(sub: SubscriptionState): void {
    if (!isCurrent(sub) || !sub.isBootstrapping) {
      return;
    }

    sub.isBootstrapping = false;
    const pending = Array.from(sub.pendingUpdatesByWorkspaceId.values());
    sub.pendingUpdatesByWorkspaceId.clear();

    const newerThanSnapshot = pending.filter(
      (payload) =>
        payload.kind !== "upsert" ||
        shouldEmitPendingBootstrapUpdate({
          snapshot: sub.snapshotByWorkspaceId.get(payload.workspace.id) ?? null,
          update: toBootstrapSnapshot(payload.workspace),
        }),
    );
    sub.snapshotByWorkspaceId.clear();
    sendPaced(sub, newerThanSnapshot);
  }

  function seed(
    sub: SubscriptionState,
    snapshot: {
      workspaces: WorkspaceDescriptorPayload[];
      emptyProjects: WorkspaceProjectDescriptorPayload[];
    },
  ): void {
    if (!isCurrent(sub)) return;
    for (const workspace of snapshot.workspaces) {
      sub.snapshotByWorkspaceId.set(workspace.id, toBootstrapSnapshot(workspace));
      sub.lastEmittedByWorkspaceId.set(workspace.id, { kind: "upsert", workspace });
    }
    for (const project of snapshot.emptyProjects) {
      sub.visibleEmptyProjectIds.add(project.projectId);
    }
  }

  // When a workspace is archived its project may have no active workspaces left.
  // Resolve that project parent so the `remove` update can carry it, keeping the
  // sidebar in sync without a full re-hydration.
  async function resolveEmptiedProject(
    workspaceId: string,
  ): Promise<{ emptyProject: WorkspaceProjectDescriptorPayload } | null> {
    const archivedWorkspace = await deps.workspaceRegistry.get(workspaceId);
    if (!archivedWorkspace || archivedWorkspace.projectId === null) {
      return null;
    }
    const emptyProject = (await deps.workspaceDirectory.listEmptyProjects()).find(
      (project) => project.projectId === archivedWorkspace.projectId,
    );
    return emptyProject ? { emptyProject } : null;
  }

  async function buildRemovePayload(
    workspaceId: string,
    removedProjectId: string | undefined,
  ): Promise<WorkspaceUpdatePayload> {
    if (removedProjectId) {
      return { kind: "remove", id: workspaceId, removedProjectId };
    }
    return { kind: "remove", id: workspaceId, ...(await resolveEmptiedProject(workspaceId)) };
  }

  function visibleWorkspace(
    sub: SubscriptionState,
    workspace: WorkspaceDescriptorPayload | undefined,
    supportsProjectless: boolean,
    optimisticStatus: WorkspaceDescriptorPayload["status"] | undefined,
  ): WorkspaceDescriptorPayload | null {
    if (!workspace) return null;
    if (!supportsProjectless && workspace.projectId === null) return null;
    if (!deps.workspaceDirectory.matchesFilter({ workspace, filter: sub.filter })) return null;
    return optimisticStatus ? { ...workspace, status: optimisticStatus } : workspace;
  }

  function bufferOrCollect(
    sub: SubscriptionState,
    workspaceId: string,
    payload: WorkspaceUpdatePayload,
    payloadsToEmit: WorkspaceUpdatePayload[],
  ): void {
    if (sub.isBootstrapping) {
      recordVisibility(sub, payload);
      sub.pendingUpdatesByWorkspaceId.set(workspaceId, payload);
      return;
    }
    payloadsToEmit.push(payload);
  }

  async function emitBatch(
    sub: SubscriptionState,
    optionsByWorkspaceId: ReadonlyMap<string, WorkspaceUpdateOptions | undefined>,
  ): Promise<void> {
    if (!isCurrent(sub)) {
      return;
    }

    const descriptorsByWorkspaceId = await deps.describeWorkspaces(optionsByWorkspaceId.keys());

    const supportsProjectless = deps.supportsProjectless(sub.owner.source);
    const payloadsToEmit: WorkspaceUpdatePayload[] = [];
    const observationNotifications: Array<() => void> = [];
    for (const [workspaceId, options] of optionsByWorkspaceId) {
      if (!isCurrent(sub)) {
        return;
      }
      const workspace = descriptorsByWorkspaceId.get(workspaceId);
      const nextWorkspace = visibleWorkspace(
        sub,
        workspace,
        supportsProjectless,
        options?.optimisticStatus,
      );
      const lastEmitted = sub.lastEmittedByWorkspaceId.get(workspaceId);
      deps.observation.recordDescriptorState(workspaceId, nextWorkspace);
      if (!nextWorkspace) {
        if (shouldSkipRemoval(lastEmitted, options?.removedProjectId)) {
          continue;
        }
        sub.lastEmittedByWorkspaceId.delete(workspaceId);
        observationNotifications.push(() => deps.observation.onDescriptorRemoved());
        const removePayload = await buildRemovePayload(workspaceId, options?.removedProjectId);
        const sequencedRemove = deps.directorySync.sequenceWorkspaceUpdate(
          removePayload,
          workspace ?? null,
          workspaceId,
          sub.syncEnabled,
          sub.filter.includeBackground,
        );
        bufferOrCollect(sub, workspaceId, sequencedRemove, payloadsToEmit);
        continue;
      }

      const nextPayload: WorkspaceUpdatePayload = deps.directorySync.sequenceWorkspaceUpdate(
        { kind: "upsert", workspace: nextWorkspace },
        workspace ?? null,
        workspaceId,
        sub.syncEnabled,
        sub.filter.includeBackground,
      );

      if (lastEmitted?.kind === "upsert" && equal(lastEmitted.workspace, nextWorkspace)) {
        continue;
      }

      const previousWorkspace = lastEmitted?.kind === "upsert" ? lastEmitted.workspace : null;
      observationNotifications.push(() =>
        deps.observation.onDescriptorUpsert(previousWorkspace, nextWorkspace),
      );
      bufferOrCollect(sub, workspaceId, nextPayload, payloadsToEmit);
    }

    sendPaced(sub, payloadsToEmit);
    for (const notify of observationNotifications) {
      notify();
    }
  }

  function drainQueue(sub: SubscriptionState): void {
    const run = (async () => {
      while (sub.queuedFlush) {
        const batch = sub.queuedFlush;
        sub.queuedFlush = null;
        if (!isCurrent(sub)) {
          batch.resolve();
          return;
        }
        try {
          await deps.runForSource(sub.owner.source, () =>
            emitBatch(sub, batch.optionsByWorkspaceId),
          );
          batch.resolve();
        } catch (error) {
          batch.reject(error);
        }
      }
    })().finally(() => {
      if (sub.activeFlush === run) {
        sub.activeFlush = null;
      }
      if (sub.queuedFlush) {
        drainQueue(sub);
      }
    });
    sub.activeFlush = run;
  }

  function enqueue(
    sub: SubscriptionState,
    workspaceIds: ReadonlySet<string>,
    options: WorkspaceUpdateOptions | undefined,
  ): Promise<void> {
    if (!isCurrent(sub)) {
      return Promise.resolve();
    }
    if (!sub.queuedFlush) {
      let resolveFlush!: () => void;
      let rejectFlush!: (error: unknown) => void;
      const promise = new Promise<void>((res, rej) => {
        resolveFlush = res;
        rejectFlush = rej;
      });
      sub.queuedFlush = {
        optionsByWorkspaceId: new Map(),
        promise,
        resolve: resolveFlush,
        reject: rejectFlush,
      };
    }
    for (const workspaceId of workspaceIds) {
      const previousOptions = sub.queuedFlush.optionsByWorkspaceId.get(workspaceId);
      sub.queuedFlush.optionsByWorkspaceId.set(
        workspaceId,
        mergeUpdateOptions(previousOptions, options),
      );
    }
    const waiter = sub.queuedFlush.promise;
    if (!sub.activeFlush) {
      drainQueue(sub);
    }
    return waiter;
  }

  async function emitForWorkspaceIds(
    workspaceIds: Iterable<string>,
    options?: WorkspaceUpdateOptions,
  ): Promise<void> {
    const immediateWorkspaceIds = new Set<string>();
    for (const workspaceId of workspaceIds) {
      if (deps.workspaceRegistry.isBroadcastDeferred?.(workspaceId)) continue;
      if (!options && (heldCounts.get(workspaceId) ?? 0) > 0) {
        heldPending.add(workspaceId);
        continue;
      }
      immediateWorkspaceIds.add(workspaceId);
    }
    if (immediateWorkspaceIds.size === 0) return;
    await Promise.all(
      [...subscriptions.values()].map((sub) => enqueue(sub, immediateWorkspaceIds, options)),
    );
  }

  async function listActiveProjectWorkspaceIds(projectId: string): Promise<Set<string>> {
    const projectWorkspaceIds = new Set<string>();
    for (const workspace of await deps.workspaceRegistry.listActive()) {
      if (
        workspace.projectId === projectId &&
        !deps.workspaceRegistry.isBroadcastDeferred?.(workspace.workspaceId)
      ) {
        projectWorkspaceIds.add(workspace.workspaceId);
      }
    }
    return projectWorkspaceIds;
  }

  function getRemovedProjectUpdateIds(
    sub: SubscriptionState,
    projectWorkspaceIds: Set<string>,
    projectId: string,
  ): Set<string> {
    const updateIds = new Set<string>();
    for (const workspaceId of projectWorkspaceIds) {
      const lastEmitted = sub.lastEmittedByWorkspaceId.get(workspaceId);
      if (
        lastEmitted?.kind === "upsert" ||
        (lastEmitted?.kind === "remove" && lastEmitted.emptyProject?.projectId === projectId)
      ) {
        updateIds.add(workspaceId);
      }
    }
    if (updateIds.size === 0 && sub.visibleEmptyProjectIds.has(projectId)) {
      updateIds.add(projectId);
    }
    return updateIds;
  }

  async function applyProjectMutationTo(
    sub: SubscriptionState,
    mutation: ProjectMutation,
  ): Promise<void> {
    try {
      const projectWorkspaceIds = await listActiveProjectWorkspaceIds(mutation.projectId);

      if (mutation.kind === "remove") {
        // Archived workspaces can still represent an empty project in this subscription.
        for (const [workspaceId, update] of sub.lastEmittedByWorkspaceId) {
          const projectId =
            update.kind === "upsert" ? update.workspace.projectId : update.emptyProject?.projectId;
          if (projectId === mutation.projectId) projectWorkspaceIds.add(workspaceId);
        }
        const updateIds = getRemovedProjectUpdateIds(sub, projectWorkspaceIds, mutation.projectId);
        if (updateIds.size === 0) {
          return;
        }
        for (const workspaceId of projectWorkspaceIds) {
          deps.observation.forgetWorkspace(workspaceId);
        }
        await enqueue(sub, updateIds, { removedProjectId: mutation.projectId });
        return;
      }

      if (mutation.kind === "archive" || mutation.project?.archivedAt) {
        for (const workspaceId of projectWorkspaceIds) {
          deps.observation.forgetWorkspace(workspaceId);
        }
      }
      await enqueue(sub, projectWorkspaceIds, undefined);
    } catch (error) {
      deps.logger.warn(
        { err: error, projectId: mutation.projectId, mutationKind: mutation.kind },
        "Failed to apply project mutation to session",
      );
    }
  }

  return {
    subscribe(input) {
      const sub: SubscriptionState = {
        subscriptionId: input.owner.id,
        owner: input.owner,
        syncEnabled: input.syncEnabled,
        filter: input.filter,
        isBootstrapping: true,
        snapshotByWorkspaceId: new Map(),
        pendingUpdatesByWorkspaceId: new Map(),
        lastEmittedByWorkspaceId: new Map(),
        visibleEmptyProjectIds: new Set(),
        activeFlush: null,
        queuedFlush: null,
        outboundPacedByWorkspaceId: new Map(),
        outboundPump: null,
      };
      subscriptions.set(sub.subscriptionId, sub);
      return {
        seed: (snapshot) => seed(sub, snapshot),
        goLive: () => goLive(sub),
      };
    },

    unsubscribe(subscriptionId) {
      subscriptions.get(subscriptionId)?.outboundPacedByWorkspaceId.clear();
      subscriptions.delete(subscriptionId);
    },

    hasSubscriptions: () => subscriptions.size > 0,

    listSubscribedWorkspaces: () =>
      Array.from(subscriptions.values()).flatMap((sub) =>
        Array.from(sub.lastEmittedByWorkspaceId.values()).flatMap((update) =>
          update.kind === "upsert" ? [update.workspace] : [],
        ),
      ),

    emitForWorkspaceIds,

    async emitForCwd(cwd) {
      if (subscriptions.size === 0) return;
      const workspaceIds = workspaceIdsOnCheckout(await deps.workspaceRegistry.listActive(), cwd);
      if (workspaceIds.length === 0) return;
      await emitForWorkspaceIds(workspaceIds);
    },

    async emitCreated(workspace, optimisticStatus) {
      if (subscriptions.size > 0) {
        await emitForWorkspaceIds(
          [workspace.id],
          optimisticStatus ? { optimisticStatus } : undefined,
        );
        return;
      }
      // COMPAT(workspaceCreateCausalUpdate): added in v0.1.106, remove after 2027-01-12.
      // Older clients create before subscribing and require the causal update beside the response.
      if (workspace.background) return;
      deps.emit({
        type: "workspace_update",
        payload: {
          kind: "upsert",
          workspace: optimisticStatus ? { ...workspace, status: optimisticStatus } : workspace,
        },
      });
    },

    async applyProjectMutation(mutation) {
      for (const sub of subscriptions.values()) {
        await applyProjectMutationTo(sub, mutation);
      }
    },

    async holdWhile(workspaceIds, work) {
      const affectedWorkspaceIds = new Set<string>();
      for (const workspaceId of workspaceIds) {
        heldCounts.set(workspaceId, (heldCounts.get(workspaceId) ?? 0) + 1);
      }
      try {
        await work(affectedWorkspaceIds);
      } finally {
        for (const workspaceId of workspaceIds) {
          const nextCount = (heldCounts.get(workspaceId) ?? 0) - 1;
          if (nextCount > 0) {
            heldCounts.set(workspaceId, nextCount);
          } else {
            heldCounts.delete(workspaceId);
          }
        }
      }
      const workspaceIdsToEmit: string[] = [];
      for (const workspaceId of new Set([...workspaceIds, ...affectedWorkspaceIds])) {
        if (heldCounts.has(workspaceId)) continue;
        if (heldPending.has(workspaceId) || affectedWorkspaceIds.has(workspaceId)) {
          heldPending.delete(workspaceId);
          workspaceIdsToEmit.push(workspaceId);
        }
      }
      if (workspaceIdsToEmit.length === 0) return;
      try {
        await emitForWorkspaceIds(workspaceIdsToEmit);
      } catch (error) {
        deps.logger.warn(
          { err: error, workspaceIds: workspaceIdsToEmit },
          "Failed to emit batched workspace updates after close_items",
        );
      }
    },
  };
}
