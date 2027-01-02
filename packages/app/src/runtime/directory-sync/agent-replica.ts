import type { FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { useSessionStore, type Agent } from "@/stores/session-store";
import {
  derivePendingPermissionKey,
  normalizeAgentSnapshot,
  projectAgentSnapshot,
} from "@/utils/agent-snapshots";
import { buildAgentDirectoryState, type AgentDirectoryDelta } from "@/utils/agent-directory-sync";
import { acceptAgentDirectoryUpdate } from "@/utils/agent-directory-update-policy";
import { reconcileAgentDirectory } from "@/utils/agent-directory-reconciliation";
import { resolveProjectPlacement } from "@/utils/project-placement";
import { applyLegacyDaemonWorkspaceOwnership } from "@/workspace/legacy-daemon-workspaces";
import type { DirectoryReplicaMutation } from "@/runtime/replica-cache";
import { reduceTurnLiveness, type TurnLivenessTransition } from "@/timeline/turn-liveness";
import {
  AgentStoreProjection,
  keepUnchangedFields,
  mergeSnapshotTurn,
  type PendingPermissionEntry,
} from "./internal/agent-store";

// A member hydrated from its timeline carries no placement yet. Every other path
// in this flow derives one from the working directory, so this one does too;
// returning nothing here would drop the member from the merged directory and
// delete the conversation on the next catch-up. A member whose workspace belongs
// to no project keeps its null placement.
function projectAgentDirectoryEntry(agent: Agent): FetchAgentsEntry {
  return {
    agent: projectAgentSnapshot(agent),
    project: resolveProjectPlacement({ projectPlacement: agent.projectPlacement, cwd: agent.cwd }),
  };
}

export interface AgentLifecycleToken {
  readonly agentId: string;
  readonly version: number;
}

export interface AgentArchiveOverlay {
  readonly desired: "active" | "archived";
  readonly archivedAt?: Date;
  readonly fallbackAgent?: Agent;
  readonly optimisticProjection: boolean;
}

export class AgentDirectoryReplica {
  private readonly lifecycleVersions = new Map<string, number>();
  private readonly members = new Set<string>();
  private readonly pendingCacheReads = new Set<string>();
  private observedAgents = new Map<string, Agent>();
  private observedDetails = new Map<string, Agent>();
  private readonly archiveOverlays = new Map<string, AgentArchiveOverlay>();
  private hasHydratedObserved = false;
  private suppressProjectionSync = false;
  private readonly storeProjection: AgentStoreProjection;

  constructor(
    private readonly serverId: string,
    private readonly persist: (mutations: readonly DirectoryReplicaMutation[]) => void,
    private onObservedChange?: (agentIds: readonly string[]) => void,
  ) {
    this.storeProjection = new AgentStoreProjection(serverId);
  }

  setObservedChangeListener(listener: (agentIds: readonly string[]) => void): void {
    this.onObservedChange = listener;
  }

  captureTimeline(agentId: string): AgentLifecycleToken {
    return { agentId, version: this.lifecycleVersions.get(agentId) ?? 0 };
  }

  /** Returns the authoritative observed active directory snapshot (never optimistic overlays). */
  snapshot(): Map<string, Agent> {
    return new Map(this.observedAgents);
  }

  getObservedAgent(agentId: string): Agent | undefined {
    return this.observedAgents.get(agentId) ?? this.observedDetails.get(agentId);
  }

  getObservedArchiveState(agentId: string): "active" | "archived" | undefined {
    const observed = this.observedAgents.get(agentId) ?? this.observedDetails.get(agentId);
    if (observed) {
      return observed.archivedAt != null ? "archived" : "active";
    }
    const hydrated =
      this.hasHydratedObserved ||
      useSessionStore.getState().sessions[this.serverId]?.hasHydratedAgents === true;
    return hydrated ? "archived" : undefined;
  }

  setArchiveOverlay(agentId: string, overlay: AgentArchiveOverlay | null): void {
    if (overlay) {
      this.archiveOverlays.set(agentId, overlay);
    } else {
      this.archiveOverlays.delete(agentId);
    }
    if (!this.suppressProjectionSync) {
      this.syncProjectedSingle(agentId);
    }
  }

  captureCache(agentId: string): AgentLifecycleToken {
    this.pendingCacheReads.add(agentId);
    return this.captureTimeline(agentId);
  }

  commitCached(agents: Map<string, Agent>): void {
    const merged = new Map(agents);
    for (const [agentId, agent] of this.observedAgents) {
      merged.set(agentId, agent);
    }
    this.observedAgents = merged;
    this.members.clear();
    for (const agentId of merged.keys()) {
      this.members.add(agentId);
    }
    this.replaceProjectedDirectory(false);
  }

  commitCachedAgent(token: AgentLifecycleToken, agent: Agent): boolean {
    this.pendingCacheReads.delete(token.agentId);
    if (token.version !== (this.lifecycleVersions.get(token.agentId) ?? 0)) return false;
    if (this.members.has(agent.id)) return false;
    this.members.add(agent.id);
    const accepted = this.acceptObserved(agent);
    this.syncProjectedSingle(accepted.id);
    return true;
  }

  submitTimelineAgent(token: AgentLifecycleToken, payload: AgentSnapshotPayload): boolean {
    if (token.version !== (this.lifecycleVersions.get(token.agentId) ?? 0)) {
      return false;
    }
    const existing = this.getObservedAgent(token.agentId);
    const timelineAgent = applyLegacyDaemonWorkspaceOwnership({
      serverId: this.serverId,
      agent: normalizeAgentSnapshot(payload, this.serverId),
    });
    const normalized: Agent = {
      ...timelineAgent,
      projectPlacement: timelineAgent.projectPlacement ?? existing?.projectPlacement,
    };
    const accepted = this.acceptObserved(normalized);
    this.members.add(accepted.id);
    this.persist([this.agentUpsert(accepted)]);
    this.withSuppressedProjectionSync(() => {
      this.onObservedChange?.([accepted.id]);
    });
    this.syncProjectedSingle(accepted.id);
    return true;
  }

  /** Takes an agent fetched by id: an active one joins the directory, an archived one is held for its history. */
  acceptFetched(fetched: FetchAgentsEntry): Agent {
    const agent = applyLegacyDaemonWorkspaceOwnership({
      serverId: this.serverId,
      agent: {
        ...normalizeAgentSnapshot(fetched.agent, this.serverId),
        projectPlacement: fetched.project,
      },
    });
    // A null placement is a workspace with no project, which the directory holds like any other.
    if (agent.archivedAt) {
      this.observedDetails.set(agent.id, agent);
      this.withSuppressedProjectionSync(() => {
        this.onObservedChange?.([agent.id]);
      });
      this.syncProjectedSingle(agent.id);
      return agent;
    }
    const accepted = this.acceptObserved(agent);
    this.members.add(accepted.id);
    this.persist([this.agentUpsert(accepted)]);
    this.withSuppressedProjectionSync(() => {
      this.onObservedChange?.([accepted.id]);
    });
    this.syncProjectedSingle(accepted.id);
    return accepted;
  }

  applyDelta(delta: AgentDirectoryDelta): void {
    const targetId = delta.kind === "remove" ? delta.agentId : delta.agent.id;
    const before = this.members.has(targetId);

    if (delta.kind === "remove") {
      this.observedAgents.delete(targetId);
      const existingDetail = this.observedDetails.get(targetId);
      if (existingDetail && existingDetail.archivedAt == null) {
        this.observedDetails.delete(targetId);
      }
      this.members.delete(targetId);
      this.advance(targetId);
      this.persist([{ kind: "agent", type: "delete", id: targetId }]);
      this.withSuppressedProjectionSync(() => {
        this.onObservedChange?.([targetId]);
      });
      this.syncProjectedSingle(targetId, { cleanDirectorySideEffects: true });
      return;
    }

    const normalized = normalizeAgentSnapshot(delta.agent, this.serverId);
    const session = useSessionStore.getState().sessions[this.serverId];
    const previous = this.getObservedAgent(normalized.id);
    let workspaceId = normalized.workspaceId ?? previous?.workspaceId;
    if (workspaceId == null && session?.serverInfo?.features?.workspaceMultiplicity !== true) {
      for (const workspace of session?.workspaces.values() ?? []) {
        if (workspace.workspaceDirectory !== normalized.cwd) continue;
        workspaceId = workspace.id;
        break;
      }
    }
    const accepted = this.acceptObserved({
      ...normalized,
      workspaceId: workspaceId ?? undefined,
      // An update without a project keeps the one already known; null means no project.
      projectPlacement: resolveProjectPlacement({
        projectPlacement: delta.project === undefined ? previous?.projectPlacement : delta.project,
        cwd: normalized.cwd,
      }),
    });
    this.members.add(accepted.id);
    if (!before) this.advance(accepted.id);
    this.persist([this.agentUpsert(accepted)]);
    this.withSuppressedProjectionSync(() => {
      this.onObservedChange?.([accepted.id]);
    });
    this.syncProjectedSingle(accepted.id);
  }

  accept(agent: Agent): Agent {
    const accepted = this.acceptObserved(agent);
    this.members.add(accepted.id);
    this.persist([this.agentUpsert(accepted)]);
    this.withSuppressedProjectionSync(() => {
      this.onObservedChange?.([accepted.id]);
    });
    this.syncProjectedSingle(accepted.id);
    return accepted;
  }

  commitSnapshot(
    entries: FetchAgentsEntry[],
    deltas: readonly AgentDirectoryDelta[],
    persist = true,
  ): Map<string, Agent> {
    const previous = this.observedAgents;
    const reconciled = reconcileAgentDirectory({ snapshot: entries, deltas });
    const nextIds = new Set(reconciled.map((entry) => entry.agent.id));
    for (const agentId of this.pendingCacheReads) {
      if (!nextIds.has(agentId)) this.advance(agentId);
    }
    for (const agentId of this.members) {
      if (!nextIds.has(agentId)) this.advance(agentId);
    }
    for (const agentId of nextIds) {
      if (!this.members.has(agentId)) this.advance(agentId);
    }
    this.members.clear();
    this.pendingCacheReads.clear();
    for (const agentId of nextIds) this.members.add(agentId);

    const { agents: fetched } = buildAgentDirectoryState({
      serverId: this.serverId,
      entries: reconciled,
    });
    const nextObserved = new Map<string, Agent>();
    for (const [agentId, fetchedAgent] of fetched) {
      const existing = previous.get(agentId);
      const merged = mergeSnapshotTurn(existing, fetchedAgent);
      nextObserved.set(agentId, existing ? keepUnchangedFields(existing, merged) : merged);
      if (this.observedDetails.has(agentId)) {
        this.observedDetails.delete(agentId);
      }
    }
    this.observedAgents = nextObserved;
    this.hasHydratedObserved = true;

    const removedIds: string[] = [];
    for (const agentId of previous.keys()) {
      if (!nextIds.has(agentId)) {
        removedIds.push(agentId);
        const detail = this.observedDetails.get(agentId);
        if (detail && detail.archivedAt == null) {
          this.observedDetails.delete(agentId);
        }
      }
    }

    if (persist) {
      this.persist([
        ...removedIds.map(
          (id): DirectoryReplicaMutation => ({ kind: "agent", type: "delete", id }),
        ),
        ...Array.from(nextObserved.values(), (value) => this.agentUpsert(value)),
      ]);
    }

    const touchedIds = new Set<string>([
      ...previous.keys(),
      ...nextObserved.keys(),
      ...deltas.map((delta) => (delta.kind === "remove" ? delta.agentId : delta.agent.id)),
    ]);
    this.withSuppressedProjectionSync(() => {
      if (touchedIds.size > 0) {
        this.onObservedChange?.(Array.from(touchedIds));
      }
    });

    const effective = this.replaceProjectedDirectory(true);
    for (const agentId of removedIds) {
      if (!effective.has(agentId) && !this.observedDetails.has(agentId)) {
        this.storeProjection.clearDirectorySideEffects(agentId);
      }
    }
    return effective;
  }

  commitChanges(
    entries: FetchAgentsEntry[],
    removals: readonly { id: string }[],
    deltas: readonly AgentDirectoryDelta[],
  ): Map<string, Agent> {
    const wasHydrated = this.hasHydratedObserved;
    const session = useSessionStore.getState().sessions[this.serverId];
    if (!wasHydrated || !session?.hasHydratedAgents) {
      return this.commitChangesFull(entries, removals, deltas);
    }

    const { touchedIds, touchedEntries, removalsAsDeltas } = this.collectIncrementalInputs(
      entries,
      removals,
      deltas,
    );

    if (touchedIds.size === 0) {
      this.clearPendingCacheReads();
      return session.agents;
    }

    const reconciled = reconcileAgentDirectory({
      snapshot: Array.from(touchedEntries.values()),
      deltas: removalsAsDeltas.length > 0 ? [...removalsAsDeltas, ...deltas] : deltas,
    });
    const { agents: fetched } = buildAgentDirectoryState({
      serverId: this.serverId,
      entries: reconciled,
    });

    const { changedIds, removedIds } = this.applyIncrementalObserved(touchedIds, fetched);
    this.clearPendingCacheReads();
    this.syncMembersForTouched(touchedIds);

    this.withSuppressedProjectionSync(() => {
      if (changedIds.length > 0) {
        this.onObservedChange?.(changedIds);
      }
    });

    const effective = this.projectIncrementalChanges(changedIds, removedIds);
    this.persistTouched(touchedIds);
    return effective;
  }

  private commitChangesFull(
    entries: FetchAgentsEntry[],
    removals: readonly { id: string }[],
    deltas: readonly AgentDirectoryDelta[],
  ): Map<string, Agent> {
    const previous = this.observedAgents;
    const merged = new Map<string, FetchAgentsEntry>();
    for (const agent of previous.values()) {
      merged.set(agent.id, projectAgentDirectoryEntry(agent));
    }
    for (const entry of entries) merged.set(entry.agent.id, entry);
    const removalsAsDeltas: AgentDirectoryDelta[] = removals.map(({ id }) => ({
      kind: "remove",
      agentId: id,
    }));
    const agents = this.commitSnapshot(
      Array.from(merged.values()),
      [...removalsAsDeltas, ...deltas],
      false,
    );
    const touchedIds = new Set([
      ...entries.map((entry) => entry.agent.id),
      ...removals.map(({ id }) => id),
      ...deltas.map((delta) => (delta.kind === "remove" ? delta.agentId : delta.agent.id)),
    ]);
    this.persistTouched(touchedIds);
    return agents;
  }

  private collectIncrementalInputs(
    entries: FetchAgentsEntry[],
    removals: readonly { id: string }[],
    deltas: readonly AgentDirectoryDelta[],
  ): {
    touchedIds: Set<string>;
    touchedEntries: Map<string, FetchAgentsEntry>;
    removalsAsDeltas: AgentDirectoryDelta[];
  } {
    const touchedIds = new Set<string>();
    const touchedEntries = new Map<string, FetchAgentsEntry>();
    for (const entry of entries) {
      touchedIds.add(entry.agent.id);
      touchedEntries.set(entry.agent.id, entry);
    }
    const removedBySync = new Set<string>();
    const removalsAsDeltas: AgentDirectoryDelta[] = [];
    for (const { id } of removals) {
      touchedIds.add(id);
      removedBySync.add(id);
      removalsAsDeltas.push({ kind: "remove", agentId: id });
    }
    for (const delta of deltas) {
      const id = delta.kind === "remove" ? delta.agentId : delta.agent.id;
      touchedIds.add(id);
      if (delta.kind === "upsert" && !touchedEntries.has(id) && !removedBySync.has(id)) {
        const existing = this.observedAgents.get(id);
        if (existing) {
          touchedEntries.set(id, projectAgentDirectoryEntry(existing));
        }
      }
    }
    return { touchedIds, touchedEntries, removalsAsDeltas };
  }

  private applyIncrementalObserved(
    touchedIds: ReadonlySet<string>,
    fetched: ReadonlyMap<string, Agent>,
  ): { changedIds: string[]; removedIds: Set<string> } {
    const changedIds: string[] = [];
    const removedIds = new Set<string>();
    for (const [agentId, fetchedAgent] of fetched) {
      const existing = this.observedAgents.get(agentId);
      const merged = mergeSnapshotTurn(existing, fetchedAgent);
      const nextAgent = existing ? keepUnchangedFields(existing, merged) : merged;
      if (nextAgent !== existing) {
        this.observedAgents.set(agentId, nextAgent);
        changedIds.push(agentId);
      }
      if (this.observedDetails.has(agentId)) {
        this.observedDetails.delete(agentId);
      }
    }
    for (const agentId of touchedIds) {
      if (fetched.has(agentId)) continue;
      if (!this.observedAgents.has(agentId)) continue;
      this.observedAgents.delete(agentId);
      removedIds.add(agentId);
      changedIds.push(agentId);
      const detail = this.observedDetails.get(agentId);
      if (detail && detail.archivedAt == null) {
        this.observedDetails.delete(agentId);
      }
    }
    return { changedIds, removedIds };
  }

  private clearPendingCacheReads(): void {
    if (this.pendingCacheReads.size === 0) return;
    for (const agentId of this.pendingCacheReads) {
      if (!this.observedAgents.has(agentId)) this.advance(agentId);
    }
    this.pendingCacheReads.clear();
  }

  private syncMembersForTouched(touchedIds: ReadonlySet<string>): void {
    for (const agentId of touchedIds) {
      const hasNext = this.observedAgents.has(agentId);
      const hadMember = this.members.has(agentId);
      if (hasNext && !hadMember) {
        this.advance(agentId);
        this.members.add(agentId);
      } else if (!hasNext && hadMember) {
        this.advance(agentId);
        this.members.delete(agentId);
      }
    }
  }

  private projectIncrementalChanges(
    changedIds: readonly string[],
    removedIds: ReadonlySet<string>,
  ): Map<string, Agent> {
    if (changedIds.length > 64 && changedIds.length > this.observedAgents.size / 2) {
      const effective = this.replaceProjectedDirectory(true);
      for (const agentId of removedIds) {
        if (!effective.has(agentId) && !this.observedDetails.has(agentId)) {
          this.storeProjection.clearDirectorySideEffects(agentId);
        }
      }
      return effective;
    }
    for (const agentId of changedIds) {
      this.syncProjectedSingle(agentId, {
        cleanDirectorySideEffects: removedIds.has(agentId),
      });
    }
    return (
      useSessionStore.getState().sessions[this.serverId]?.agents ?? new Map(this.observedAgents)
    );
  }

  private persistTouched(touchedIds: ReadonlySet<string>): void {
    this.persist(
      Array.from(touchedIds, (id): DirectoryReplicaMutation => {
        const value = this.observedAgents.get(id);
        return value ? this.agentUpsert(value) : { kind: "agent", type: "delete", id };
      }),
    );
  }

  /** Commits an RPC-confirmed archive timestamp to authoritative observed state. */
  commitObservedArchived(agentId: string, archivedAt: string): void {
    this.advance(agentId);
    const parsedDate = new Date(archivedAt);
    if (Number.isNaN(parsedDate.getTime())) return;
    const obsActive = this.observedAgents.get(agentId);
    if (obsActive) {
      const archived: Agent = {
        ...obsActive,
        turn: { phase: "idle", cancellationRequestId: null },
        archivedAt: parsedDate,
      };
      this.observedAgents.set(agentId, archived);
      this.persist([this.agentUpsert(archived)]);
    } else {
      const obsDetail = this.observedDetails.get(agentId);
      if (obsDetail) {
        this.observedDetails.set(agentId, {
          ...obsDetail,
          turn: { phase: "idle", cancellationRequestId: null },
          archivedAt: parsedDate,
        });
      }
    }
    if (!this.suppressProjectionSync) {
      this.syncProjectedSingle(agentId);
    }
  }

  /** Commits an RPC-confirmed unarchive to authoritative observed state if not yet active. */
  commitObservedActive(agentId: string, fallbackAgent?: Agent): void {
    const obsActive = this.observedAgents.get(agentId);
    if (obsActive && obsActive.archivedAt == null) {
      if (!this.suppressProjectionSync) {
        this.syncProjectedSingle(agentId);
      }
      return;
    }
    const base = obsActive ?? this.observedDetails.get(agentId) ?? fallbackAgent;
    if (!base) return;
    const active: Agent = base.archivedAt === null ? base : { ...base, archivedAt: null };
    this.observedAgents.set(agentId, active);
    this.observedDetails.delete(agentId);
    this.members.add(agentId);
    this.persist([this.agentUpsert(active)]);
    if (!this.suppressProjectionSync) {
      this.syncProjectedSingle(agentId);
    }
  }

  archive(agentId: string, archivedAt: string): void {
    this.commitObservedArchived(agentId, archivedAt);
  }

  remove(agentId: string): void {
    this.members.delete(agentId);
    this.observedAgents.delete(agentId);
    this.observedDetails.delete(agentId);
    this.archiveOverlays.delete(agentId);
    this.advance(agentId);
    this.storeProjection.remove(agentId);
    this.persist([{ kind: "agent", type: "delete", id: agentId }]);
  }

  applyTurnLiveness(
    agentId: string,
    transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
  ): void {
    const agent = this.observedAgents.get(agentId);
    if (!agent) return;
    const transitions = Array.isArray(transition) ? transition : [transition];
    const turn = transitions.reduce(reduceTurnLiveness, agent.turn);
    if (turn === agent.turn) return;
    const accepted: Agent = { ...agent, turn };
    this.observedAgents.set(agentId, accepted);
    this.persist([this.agentUpsert(accepted)]);
    if (!this.suppressProjectionSync) {
      this.syncProjectedSingle(agentId);
    }
  }

  private acceptObserved(agent: Agent): Agent {
    const previous = this.observedAgents.get(agent.id);
    const winner = acceptAgentDirectoryUpdate(previous, mergeSnapshotTurn(previous, agent));
    const accepted = previous ? keepUnchangedFields(previous, winner) : winner;
    this.observedAgents.set(accepted.id, accepted);
    if (!accepted.archivedAt) {
      this.observedDetails.delete(accepted.id);
    }
    return accepted;
  }

  private resolveEffective(agentId: string): { active?: Agent; detail?: Agent } {
    const obsActive = this.observedAgents.get(agentId);
    const obsDetail = this.observedDetails.get(agentId);
    const overlay = this.archiveOverlays.get(agentId);
    if (!overlay) {
      return { active: obsActive, detail: obsDetail };
    }
    if (overlay.desired === "archived") {
      const archivedAt = overlay.archivedAt ?? new Date();
      return {
        active: projectArchivedAgent(obsActive, archivedAt),
        detail: projectArchivedAgent(obsDetail, archivedAt),
      };
    }
    if (!overlay.optimisticProjection) {
      return { active: obsActive, detail: obsDetail };
    }
    const base = obsActive ?? obsDetail ?? overlay.fallbackAgent;
    if (!base) {
      return { active: undefined, detail: undefined };
    }
    return {
      active: base.archivedAt === null ? base : { ...base, archivedAt: null },
      detail: undefined,
    };
  }

  private syncProjectedSingle(
    agentId: string,
    options?: { cleanDirectorySideEffects?: boolean },
  ): void {
    const projected = this.resolveEffective(agentId);
    this.storeProjection.projectSingle(agentId, projected, {
      cleanDirectorySideEffects:
        options?.cleanDirectorySideEffects && !projected.active && !projected.detail,
    });
  }

  private replaceProjectedDirectory(markHydrated: boolean): Map<string, Agent> {
    const effectiveAgents = new Map<string, Agent>();
    const effectiveDetails = new Map<string, Agent>();
    const pendingPermissions = new Map<string, PendingPermissionEntry>();

    const allIds = new Set<string>([
      ...this.observedAgents.keys(),
      ...this.observedDetails.keys(),
      ...this.archiveOverlays.keys(),
    ]);

    for (const agentId of allIds) {
      const projected = this.resolveEffective(agentId);
      if (projected.active) {
        effectiveAgents.set(agentId, projected.active);
        for (const request of projected.active.pendingPermissions) {
          const key = derivePendingPermissionKey(agentId, request);
          pendingPermissions.set(key, { key, agentId, request });
        }
      } else if (projected.detail) {
        effectiveDetails.set(agentId, projected.detail);
      }
    }

    this.storeProjection.replaceProjected({
      agents: effectiveAgents,
      details: effectiveDetails,
      pendingPermissions,
      markHydrated,
    });
    return effectiveAgents;
  }

  private withSuppressedProjectionSync(fn: () => void): void {
    const previous = this.suppressProjectionSync;
    this.suppressProjectionSync = true;
    try {
      fn();
    } finally {
      this.suppressProjectionSync = previous;
    }
  }

  private agentUpsert(agent: Agent): DirectoryReplicaMutation {
    return {
      kind: "agent",
      type: "upsert",
      id: agent.id,
      value: agent,
    };
  }

  private advance(agentId: string): void {
    this.lifecycleVersions.set(agentId, (this.lifecycleVersions.get(agentId) ?? 0) + 1);
  }
}

function projectArchivedAgent(agent: Agent | undefined, archivedAt: Date): Agent | undefined {
  if (!agent) return undefined;
  if (agent.archivedAt) return agent;
  return {
    ...agent,
    turn: { phase: "idle", cancellationRequestId: null },
    archivedAt,
  };
}
