import type pino from "pino";
import { isDelegatedAgent } from "@getpaseo/protocol/agent-labels";
import type {
  AgentSnapshotPayload,
  ProjectPlacementPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "../../messages.js";
import type { ManagedAgent } from "../../agent/agent-manager.js";
import type { StoredAgentRecord } from "../../agent/agent-storage.js";
import {
  agentQueryMatchClass,
  matchesAgentCwd,
  type BackgroundVisibility,
} from "../../agent/directory.js";
import { resolveEffectiveThinkingOptionId, toAgentPayload } from "../../agent/agent-projections.js";
import type { PersistedWorkspaceRecord } from "../../workspace-registry.js";

type AgentUpdatePayload = Extract<SessionOutboundMessage, { type: "agent_update" }>["payload"];
type AgentUpdatesFilter = NonNullable<
  Extract<SessionInboundMessage, { type: "fetch_agents_request" }>["filter"]
>;

interface CanonicalActiveAgent {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload | null;
}

type PendingAgentUpdate =
  | { kind: "upsert"; agent: AgentSnapshotPayload; project: ProjectPlacementPayload | null }
  | { kind: "remove"; agentId: string; canonical?: CanonicalActiveAgent };

interface AgentUpdatesSubscriptionState {
  subscriptionId: string;
  emit: (message: SessionOutboundMessage) => void;
  syncEnabled: boolean;
  filter?: AgentUpdatesFilter;
  backgroundVisibility: BackgroundVisibility;
  isProviderVisible: (provider: string) => boolean;
  isBootstrapping: boolean;
  pendingUpdatesByAgentId: Map<string, PendingAgentUpdate>;
  /**
   * Positive directory projection: agent IDs currently present in this subscription on the client.
   * `null` for non-sync paginated subscriptions where the client may have fetched further pages,
   * so removals for agents beyond page 1 are never suppressed.
   */
  includedAgentIds: Set<string> | null;
}

/** Owns filtered agent snapshots and live updates for independent observers. */
export interface AgentUpdatesService {
  beginSubscription(input: {
    subscriptionId: string;
    isProviderVisible?: (provider: string) => boolean;
    emit?: (message: SessionOutboundMessage) => void;
    filter?: AgentUpdatesFilter;
    backgroundVisibility?: BackgroundVisibility;
    syncEnabled?: boolean;
  }): void;
  flushBootstrapped(
    subscriptionId: string,
    options?: {
      snapshotUpdatedAtByAgentId?: Map<string, number>;
      snapshotAgentIds?: Iterable<string> | null;
    },
  ): void;
  clearSubscription(subscriptionId: string): void;
  hasSubscription(): boolean;
  includesLiveAgent(agent: ManagedAgent, subscriptionIds?: ReadonlySet<string>): Promise<boolean>;
  forwardLiveAgent(agent: ManagedAgent): Promise<void>;
  forwardStoredAgent(record: StoredAgentRecord): Promise<void>;
  emitStoredRecord(record: StoredAgentRecord): Promise<AgentSnapshotPayload | null>;
  removeAgent(agentId: string): Promise<void>;
  /** Await all currently queued agent update emissions so callers can order follow-up broadcasts after them. */
  flushPendingUpdates(): Promise<void>;
  /** Await any queued `agent_update` emissions for `agentId` without blocking on unrelated agents. */
  flushAgentUpdates(agentId: string): Promise<void>;
  /**
   * Runs a per-agent outbound step (such as forwarding an `agent_stream` event) in strict FIFO
   * order with queued `agent_update` frames for that agent. Runs synchronously when nothing is
   * queued for the agent, and never waits on workspace broadcasts.
   */
  runAfterUpdates(agentId: string, action: () => void): Promise<void>;
  dispose(): void;
}

export interface AgentUpdatesServiceDeps {
  includesWorkspace?(
    agent: AgentSnapshotPayload,
    backgroundVisibility: BackgroundVisibility,
  ): Promise<boolean>;
  emit(message: SessionOutboundMessage): void;
  enrichAgentPayload(payload: AgentSnapshotPayload): Promise<AgentSnapshotPayload>;
  /** Resolve current live/stored payload when publishing a stored snapshot inside `liveAgentUpdateTails`. */
  resolveLatestAgentPayload(agentId: string): Promise<AgentSnapshotPayload | null>;
  isProviderVisibleToClient(provider: string): boolean;
  buildProjectPlacementForWorkspaceId(workspaceId: string): Promise<ProjectPlacementPayload | null>;
  resolveWorkspacePlacement?(workspaceId: string): Promise<{
    project: ProjectPlacementPayload | null;
    workspace?: PersistedWorkspaceRecord | null;
  } | null>;
  emitWorkspaceUpdateForWorkspaceId(workspaceId: string): Promise<void>;
  sequenceAgentUpdate<T extends AgentUpdatePayload>(
    payload: T,
    agent: AgentSnapshotPayload | null,
    project: ProjectPlacementPayload | null,
    agentId: string,
    includeSequence: boolean,
    backgroundVisibility: BackgroundVisibility,
  ): T;
  logger: pino.Logger;
}

function agentThinkingOptionMatchesFilter(
  agent: AgentSnapshotPayload,
  filter: AgentUpdatesFilter,
): boolean {
  if (filter.thinkingOptionId === undefined) {
    return true;
  }
  const expectedThinkingOptionId = resolveEffectiveThinkingOptionId({
    configuredThinkingOptionId: filter.thinkingOptionId ?? null,
  });
  const resolvedThinkingOptionId =
    agent.effectiveThinkingOptionId ??
    resolveEffectiveThinkingOptionId({
      runtimeInfo: agent.runtimeInfo,
      configuredThinkingOptionId: agent.thinkingOptionId ?? null,
    });
  return resolvedThinkingOptionId === expectedThinkingOptionId;
}

function matchesAgentStructuralFilter(
  agent: AgentSnapshotPayload,
  project: ProjectPlacementPayload | null,
  filter: AgentUpdatesFilter,
): boolean {
  if (filter.statuses && filter.statuses.length > 0) {
    const statuses = new Set(filter.statuses);
    if (!statuses.has(agent.status)) {
      return false;
    }
  }

  if (typeof filter.requiresAttention === "boolean") {
    const requiresAttention = agent.requiresAttention ?? false;
    if (requiresAttention !== filter.requiresAttention) {
      return false;
    }
  }

  if (filter.projectKeys && filter.projectKeys.length > 0) {
    const projectKeys = new Set(filter.projectKeys.filter((item) => item.trim().length > 0));
    if (projectKeys.size > 0 && (!project || !projectKeys.has(project.projectKey))) {
      return false;
    }
  }
  return true;
}

function matchesAgentDiscoveryFilter(
  agent: AgentSnapshotPayload,
  project: ProjectPlacementPayload | null,
  filter: AgentUpdatesFilter,
  workspace?: PersistedWorkspaceRecord | null,
): boolean {
  if (filter.workspaceId?.trim() && agent.workspaceId !== filter.workspaceId.trim()) {
    return false;
  }
  if (filter.cwd?.trim() && !matchesAgentCwd(filter.cwd, agent.cwd)) {
    return false;
  }
  if (
    filter.query?.trim() &&
    !agentQueryMatchClass(filter.query, agent, project, workspace ?? undefined)
  ) {
    return false;
  }
  if (filter.excludeSubagents && isDelegatedAgent(agent)) {
    return false;
  }
  if (filter.labels) {
    const matchesLabels = Object.entries(filter.labels).every(
      ([key, value]) => agent.labels[key] === value,
    );
    if (!matchesLabels) {
      return false;
    }
  }
  return true;
}

/** `archivedOnly` implies `includeArchived`, for subscriptions as for listings. */
function matchesArchiveState(agent: AgentSnapshotPayload, filter?: AgentUpdatesFilter): boolean {
  if (filter?.archivedOnly) {
    return Boolean(agent.archivedAt);
  }
  return !agent.archivedAt || filter?.includeArchived === true;
}

/**
 * Pure predicate shared by the live subscription stream and the snapshot listing
 * pager: does an agent (with its resolved project placement) satisfy a
 * `fetch_agents` filter?
 */
export function matchesAgentUpdatesFilter(input: {
  agent: AgentSnapshotPayload;
  project: ProjectPlacementPayload | null;
  workspace?: PersistedWorkspaceRecord | null;
  filter?: AgentUpdatesFilter;
}): boolean {
  const { agent, project, workspace, filter } = input;

  if (filter && !matchesAgentDiscoveryFilter(agent, project, filter, workspace)) {
    return false;
  }

  if (!matchesArchiveState(agent, filter)) {
    return false;
  }

  if (agent.internal && filter?.includeInternal !== true) {
    return false;
  }

  if (filter && !agentThinkingOptionMatchesFilter(agent, filter)) {
    return false;
  }

  if (filter && !matchesAgentStructuralFilter(agent, project, filter)) {
    return false;
  }

  return true;
}

function agentUpdateTargetId(update: PendingAgentUpdate): string {
  return update.kind === "remove" ? update.agentId : update.agent.id;
}

export function createAgentUpdatesService(deps: AgentUpdatesServiceDeps): AgentUpdatesService {
  const subscriptions = new Map<string, AgentUpdatesSubscriptionState>();
  const liveAgentUpdateTails = new Map<string, Promise<void>>();
  const pendingWorkspaceUpdates = new Set<Promise<void>>();
  const sequence = <T extends AgentUpdatePayload>(
    sub: AgentUpdatesSubscriptionState,
    payload: T,
    agent: AgentSnapshotPayload | null,
    project: ProjectPlacementPayload | null,
    agentId: string,
  ) =>
    deps.sequenceAgentUpdate(
      payload,
      agent,
      project,
      agentId,
      sub.syncEnabled === true,
      sub.backgroundVisibility,
    );

  function emitLiveUpdate(sub: AgentUpdatesSubscriptionState, update: PendingAgentUpdate): void {
    if (subscriptions.get(sub.subscriptionId) !== sub) return;
    if (update.kind === "upsert") {
      if (!sub.isProviderVisible(update.agent.provider)) return;
      sub.includedAgentIds?.add(update.agent.id);
      const payload = sequence(sub, update, update.agent, update.project, update.agent.id);
      sub.emit({ type: "agent_update", payload });
      return;
    }

    // Never emit a removal (or advance DirectorySync sequence numbers) for an agent
    // that is not currently present in this subscription's directory.
    if (sub.includedAgentIds !== null) {
      if (!sub.includedAgentIds.has(update.agentId)) return;
      sub.includedAgentIds.delete(update.agentId);
    }
    const wireUpdate: Extract<AgentUpdatePayload, { kind: "remove" }> = {
      kind: "remove",
      agentId: update.agentId,
    };
    const payload = sequence(
      sub,
      wireUpdate,
      update.canonical?.agent ?? null,
      update.canonical?.project ?? null,
      update.agentId,
    );
    sub.emit({ type: "agent_update", payload });
  }

  function bufferOrEmit(sub: AgentUpdatesSubscriptionState, update: PendingAgentUpdate): void {
    if (subscriptions.get(sub.subscriptionId) !== sub) return;
    if (update.kind === "upsert" && !sub.isProviderVisible(update.agent.provider)) {
      return;
    }
    if (sub.isBootstrapping) {
      sub.pendingUpdatesByAgentId.set(agentUpdateTargetId(update), update);
      return;
    }
    emitLiveUpdate(sub, update);
  }

  function beginSubscription(input: {
    subscriptionId: string;
    isProviderVisible?: (provider: string) => boolean;
    emit?: (message: SessionOutboundMessage) => void;
    filter?: AgentUpdatesFilter;
    backgroundVisibility?: BackgroundVisibility;
    syncEnabled?: boolean;
  }): void {
    subscriptions.set(input.subscriptionId, {
      ...input,
      backgroundVisibility: input.backgroundVisibility ?? false,
      emit: input.emit ?? deps.emit,
      syncEnabled: input.syncEnabled ?? false,
      isProviderVisible: input.isProviderVisible ?? deps.isProviderVisibleToClient,
      isBootstrapping: true,
      pendingUpdatesByAgentId: new Map(),
      includedAgentIds: new Set(),
    });
  }

  function flushBootstrapped(
    subscriptionId: string,
    options?: {
      snapshotUpdatedAtByAgentId?: Map<string, number>;
      snapshotAgentIds?: Iterable<string> | null;
    },
  ): void {
    const sub = subscriptions.get(subscriptionId);
    if (!sub?.isBootstrapping) return;
    sub.isBootstrapping = false;
    if (options?.snapshotAgentIds === null) {
      sub.includedAgentIds = null;
    } else {
      const initialIds = options?.snapshotAgentIds ?? options?.snapshotUpdatedAtByAgentId?.keys();
      if (initialIds) {
        sub.includedAgentIds ??= new Set();
        for (const id of initialIds) sub.includedAgentIds.add(id);
      }
    }
    const pending = Array.from(sub.pendingUpdatesByAgentId.values());
    sub.pendingUpdatesByAgentId.clear();
    for (const update of pending) {
      if (update.kind === "upsert") {
        const snapshotUpdatedAt = options?.snapshotUpdatedAtByAgentId?.get(update.agent.id);
        if (
          snapshotUpdatedAt !== undefined &&
          Date.parse(update.agent.updatedAt) < snapshotUpdatedAt
        )
          continue;
      }
      emitLiveUpdate(sub, update);
    }
  }

  function clearSubscription(subscriptionId: string): void {
    subscriptions.delete(subscriptionId);
  }

  function hasSubscription(): boolean {
    return subscriptions.size > 0;
  }

  async function resolvePlacement(workspaceId: string | undefined): Promise<{
    project: ProjectPlacementPayload | null;
    workspace?: PersistedWorkspaceRecord | null;
  } | null> {
    if (!workspaceId) return null;
    if (deps.resolveWorkspacePlacement) {
      return deps.resolveWorkspacePlacement(workspaceId);
    }
    const project = await deps.buildProjectPlacementForWorkspaceId(workspaceId);
    return project ? { project } : null;
  }

  async function includesLiveAgent(
    agent: ManagedAgent,
    subscriptionIds?: ReadonlySet<string>,
  ): Promise<boolean> {
    const observers = [...subscriptions.values()].filter(
      (sub) => !subscriptionIds || subscriptionIds.has(sub.subscriptionId),
    );
    if (observers.length === 0) return false;
    const payload = await deps.enrichAgentPayload(toAgentPayload(agent));
    const resolved = await resolvePlacement(payload.workspaceId);
    const backgroundVisible = await Promise.all(
      observers.map((sub) => deps.includesWorkspace?.(payload, sub.backgroundVisibility) ?? true),
    );
    return (
      resolved !== null &&
      observers.some(
        (sub, index) =>
          backgroundVisible[index] &&
          sub.isProviderVisible(payload.provider) &&
          matchesAgentUpdatesFilter({
            agent: payload,
            project: resolved.project,
            workspace: resolved.workspace,
            filter: sub.filter,
          }),
      )
    );
  }

  async function publishPayload(payload: AgentSnapshotPayload): Promise<void> {
    const observers = [...subscriptions.values()];
    if (observers.length === 0) return;
    const resolved = await resolvePlacement(payload.workspaceId);
    const canonical: CanonicalActiveAgent | undefined =
      resolved !== null && !payload.archivedAt && !payload.internal
        ? { agent: payload, project: resolved.project }
        : undefined;
    for (const sub of observers) {
      const matches =
        resolved !== null &&
        ((await deps.includesWorkspace?.(payload, sub.backgroundVisibility)) ?? true) &&
        matchesAgentUpdatesFilter({
          agent: payload,
          project: resolved.project,
          workspace: resolved.workspace,
          filter: sub.filter,
        });
      bufferOrEmit(
        sub,
        matches
          ? { kind: "upsert", agent: payload, project: resolved.project }
          : { kind: "remove", agentId: payload.id, ...(canonical ? { canonical } : {}) },
      );
    }
  }

  async function emitStoredRecord(record: StoredAgentRecord): Promise<AgentSnapshotPayload | null> {
    let emittedPayload: AgentSnapshotPayload | null = null;
    await enqueueAgentUpdate(record.id, async () => {
      emittedPayload = await deps.resolveLatestAgentPayload(record.id);
      if (!emittedPayload) return;
      await publishPayload(emittedPayload);
    });
    return emittedPayload;
  }

  function triggerWorkspaceUpdate(workspaceId: string): Promise<void> {
    const update = deps.emitWorkspaceUpdateForWorkspaceId(workspaceId).catch((error) => {
      deps.logger.error({ err: error }, "Failed to emit agent update");
    });
    pendingWorkspaceUpdates.add(update);
    void update.finally(() => {
      pendingWorkspaceUpdates.delete(update);
    });
    return update;
  }

  async function emitAgentPayload(
    projectPayload: () => AgentSnapshotPayload | null | Promise<AgentSnapshotPayload | null>,
  ): Promise<void> {
    try {
      if (!hasSubscription()) return;
      const payload = await projectPayload();
      if (payload) await publishPayload(payload);
    } catch (error) {
      deps.logger.error({ err: error }, "Failed to emit agent update");
    }
  }

  function enqueueAgentUpdate(
    agentId: string,
    emitUpdate: () => void | Promise<void>,
  ): Promise<void> {
    const previous = liveAgentUpdateTails.get(agentId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(emitUpdate);
    liveAgentUpdateTails.set(agentId, next);
    void next
      .finally(() => {
        if (liveAgentUpdateTails.get(agentId) === next) {
          liveAgentUpdateTails.delete(agentId);
        }
      })
      .catch(() => undefined);
    return next;
  }

  function forwardWithWorkspaceUpdate(
    agentId: string,
    workspaceId: string | undefined,
    projectPayload: () => AgentSnapshotPayload | null | Promise<AgentSnapshotPayload | null>,
  ): Promise<void> {
    if (!hasSubscription()) {
      return workspaceId ? triggerWorkspaceUpdate(workspaceId) : Promise.resolve();
    }
    // Keep workspace broadcasts off the per-agent queue so a slow workspace rebuild cannot
    // stall a subsequent agent_update (for example, running -> idle) or agent_stream frame.
    let workspaceUpdate: Promise<void> | null = null;
    const agentUpdate = enqueueAgentUpdate(agentId, async () => {
      await emitAgentPayload(projectPayload);
      if (workspaceId) {
        workspaceUpdate = triggerWorkspaceUpdate(workspaceId);
      }
    });
    return agentUpdate.then(() => workspaceUpdate ?? undefined);
  }

  function forwardLiveAgent(agent: ManagedAgent): Promise<void> {
    if (!hasSubscription()) {
      return agent.workspaceId ? triggerWorkspaceUpdate(agent.workspaceId) : Promise.resolve();
    }
    const payload = toAgentPayload(agent);
    return forwardWithWorkspaceUpdate(payload.id, payload.workspaceId, () =>
      deps.enrichAgentPayload(payload),
    );
  }

  function forwardStoredAgent(record: StoredAgentRecord): Promise<void> {
    if (!hasSubscription() && !record.workspaceId) return Promise.resolve();
    return forwardWithWorkspaceUpdate(record.id, record.workspaceId, () =>
      deps.resolveLatestAgentPayload(record.id),
    );
  }

  function removeAgent(agentId: string): Promise<void> {
    return enqueueAgentUpdate(agentId, () => {
      for (const sub of subscriptions.values()) {
        bufferOrEmit(sub, { kind: "remove", agentId });
      }
    });
  }

  async function flushPendingUpdates(): Promise<void> {
    if (liveAgentUpdateTails.size === 0 && pendingWorkspaceUpdates.size === 0) return;
    // Await currently queued agent updates first (which may trigger workspace broadcasts),
    // then settle any pending workspace updates.
    if (liveAgentUpdateTails.size > 0) {
      await Promise.allSettled(liveAgentUpdateTails.values());
    }
    if (pendingWorkspaceUpdates.size > 0) {
      await Promise.allSettled(pendingWorkspaceUpdates);
    }
  }

  async function flushAgentUpdates(agentId: string): Promise<void> {
    const tail = liveAgentUpdateTails.get(agentId);
    if (!tail) return;
    await tail.catch(() => undefined);
  }

  function runAfterUpdates(agentId: string, action: () => void): Promise<void> {
    if (!liveAgentUpdateTails.has(agentId)) {
      action();
      return Promise.resolve();
    }
    return enqueueAgentUpdate(agentId, action);
  }

  function dispose(): void {
    subscriptions.clear();
  }

  return {
    beginSubscription,
    flushBootstrapped,
    clearSubscription,
    hasSubscription,
    includesLiveAgent,
    forwardLiveAgent,
    forwardStoredAgent,
    emitStoredRecord,
    removeAgent,
    flushPendingUpdates,
    flushAgentUpdates,
    runAfterUpdates,
    dispose,
  };
}
