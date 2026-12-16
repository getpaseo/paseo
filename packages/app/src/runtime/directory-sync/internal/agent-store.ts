import equal from "fast-deep-equal";
import type { FetchAgentsEntry } from "@getpaseo/client/internal/daemon-client";
import { useSessionStore, type Agent } from "@/stores/session-store";
import type { PendingPermission } from "@/types/shared";
import { acceptAgentDirectoryUpdate } from "@/utils/agent-directory-update-policy";
import { buildAgentDirectoryState, type AgentDirectoryDelta } from "@/utils/agent-directory-sync";
import { derivePendingPermissionKey, normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import { resolveProjectPlacement } from "@/utils/project-placement";
import { buildDraftStoreKey } from "@/stores/draft-keys";
import { useDraftStore } from "@/stores/draft-store";
import { getInitDeferred, getInitKey, rejectInitDeferred } from "@/utils/agent-initialization";
import { reduceTurnLiveness, type TurnLivenessTransition } from "@/timeline/turn-liveness";

export type PendingPermissionEntry = PendingPermission;

function withoutAgent(agentId: string) {
  return <T>(current: Map<string, T>): Map<string, T> => {
    if (!current.has(agentId)) return current;
    const next = new Map(current);
    next.delete(agentId);
    return next;
  };
}

/**
 * Every update arrives as a whole new agent, so each nested value (capabilities, modes, labels) is
 * a new object even when it did not change. Keep the stored value for every field that is equal,
 * and the stored agent when nothing changed, so a reader of one field sees a new value only when
 * that field changes.
 */
export function keepUnchangedFields(stored: Agent, incoming: Agent): Agent {
  const next = { ...incoming };
  let changed = Object.keys(stored).length !== Object.keys(next).length;
  for (const key of Object.keys(next) as (keyof Agent)[]) {
    if (next[key] === stored[key]) continue;
    if (key in stored && equal(next[key], stored[key])) {
      Object.assign(next, { [key]: stored[key] });
    } else {
      changed = true;
    }
  }
  return changed ? next : stored;
}

export function mergeSnapshotTurn(previous: Agent | undefined, incoming: Agent): Agent {
  if (!previous) return incoming;
  const activeTurn =
    incoming.turn.phase === "open"
      ? { turnId: incoming.turn.turnId, startedAt: incoming.turn.startedAt }
      : null;
  const turn = reduceTurnLiveness(previous.turn, {
    type: "snapshot",
    activeTurn,
    ...(incoming.turn.phase === "pending_next" ? { nextTurnPending: true } : {}),
  });
  return turn === incoming.turn ? incoming : { ...incoming, turn };
}

export class AgentStoreProjection {
  constructor(private readonly serverId: string) {}

  snapshot(): Map<string, Agent> {
    return useSessionStore.getState().sessions[this.serverId]?.agents ?? new Map();
  }

  get(agentId: string): Agent | undefined {
    const session = useSessionStore.getState().sessions[this.serverId];
    return session?.agents.get(agentId) ?? session?.agentDetails.get(agentId);
  }

  commitCached(agents: Map<string, Agent>): Map<string, Agent> {
    const merged = new Map(agents);
    for (const [agentId, agent] of this.snapshot()) merged.set(agentId, agent);
    for (const agent of merged.values()) this.publishActivity(agent);
    useSessionStore.getState().setAgents(this.serverId, merged);
    return merged;
  }

  publishActivity(agent: Agent): void {
    useSessionStore.getState().setAgentLastActivity(agent.id, agent.lastActivityAt);
  }

  accept(agent: Agent): Agent {
    let accepted = agent;
    const store = useSessionStore.getState();
    store.setAgents(this.serverId, (current) => {
      const previous = current.get(agent.id);
      const winner = acceptAgentDirectoryUpdate(previous, mergeSnapshotTurn(previous, agent));
      accepted = previous ? keepUnchangedFields(previous, winner) : winner;
      if (accepted === previous) return current;
      const next = new Map(current);
      next.set(agent.id, accepted);
      return next;
    });
    if (!accepted.archivedAt) {
      store.setAgentDetails(this.serverId, withoutAgent(accepted.id));
    }
    return accepted;
  }

  /** Keeps an agent the active directory does not hold, such as an archived one opened for its history. */
  holdDetail(agent: Agent): void {
    useSessionStore.getState().setAgentDetails(this.serverId, (current) => {
      if (current.get(agent.id) === agent) return current;
      const next = new Map(current);
      next.set(agent.id, agent);
      return next;
    });
  }

  /** Projects a single agent's effective active/detail slots into `useSessionStore`. */
  projectSingle(
    agentId: string,
    projected: { active?: Agent; detail?: Agent },
    options?: { cleanDirectorySideEffects?: boolean },
  ): void {
    const store = useSessionStore.getState();
    store.setAgents(this.serverId, (current) => {
      const previous = current.get(agentId);
      if (projected.active) {
        if (previous === projected.active) return current;
        const next = new Map(current);
        next.set(agentId, projected.active);
        return next;
      }
      if (!previous) return current;
      const next = new Map(current);
      next.delete(agentId);
      return next;
    });

    store.setAgentDetails(this.serverId, (current) => {
      const previous = current.get(agentId);
      if (projected.detail) {
        if (previous === projected.detail) return current;
        const next = new Map(current);
        next.set(agentId, projected.detail);
        return next;
      }
      if (!previous) return current;
      const next = new Map(current);
      next.delete(agentId);
      return next;
    });

    if (projected.active) {
      this.replacePendingPermissions(projected.active);
      this.publishActivity(projected.active);
      return;
    }

    if (projected.detail) {
      this.replacePendingPermissions(projected.detail);
    }

    if (options?.cleanDirectorySideEffects) {
      this.clearDirectorySideEffects(agentId);
    }
  }

  /** Replaces the entire projected directory state in `useSessionStore`. */
  replaceProjected(input: {
    agents: Map<string, Agent>;
    details: Map<string, Agent>;
    pendingPermissions: Map<string, PendingPermissionEntry>;
    markHydrated: boolean;
  }): void {
    const store = useSessionStore.getState();
    store.setAgents(this.serverId, input.agents);
    store.setAgentDetails(this.serverId, input.details);
    store.setAgentLastActivityBatch(
      new Map(Array.from(input.agents.values(), (agent) => [agent.id, agent.lastActivityAt])),
    );
    store.setPendingPermissions(this.serverId, input.pendingPermissions);
    if (input.markHydrated) {
      store.setHasHydratedAgents(this.serverId, true);
    }
  }

  applyDelta(delta: AgentDirectoryDelta): {
    agentId: string;
    agent?: Agent;
  } {
    if (delta.kind === "remove") {
      this.removeFromDirectory(delta.agentId);
      return { agentId: delta.agentId };
    }
    const normalized = normalizeAgentSnapshot(delta.agent, this.serverId);
    const session = useSessionStore.getState().sessions[this.serverId];
    const previous = session?.agents.get(normalized.id) ?? session?.agentDetails.get(normalized.id);
    const legacyWorkspaceId =
      previous?.workspaceId ??
      Array.from(session?.workspaces.values() ?? []).find(
        (workspace) =>
          session?.serverInfo?.features?.workspaceMultiplicity !== true &&
          workspace.workspaceDirectory === normalized.cwd,
      )?.id;
    const accepted = this.accept({
      ...normalized,
      workspaceId: normalized.workspaceId ?? legacyWorkspaceId,
      // An update without a project keeps the one already known; null means no project.
      projectPlacement: resolveProjectPlacement({
        projectPlacement: delta.project === undefined ? previous?.projectPlacement : delta.project,
        cwd: normalized.cwd,
      }),
    });
    this.replacePendingPermissions(accepted);
    useSessionStore.getState().setAgentLastActivity(accepted.id, accepted.lastActivityAt);
    return {
      agentId: accepted.id,
      agent: accepted,
    };
  }

  replaceFetched(entries: FetchAgentsEntry[]): Map<string, Agent> {
    const { agents: fetched, pendingPermissions } = buildAgentDirectoryState({
      serverId: this.serverId,
      entries,
    });
    const store = useSessionStore.getState();
    const current = store.sessions[this.serverId]?.agents ?? new Map<string, Agent>();
    const agents = new Map<string, Agent>();
    for (const [agentId, fetchedAgent] of fetched) {
      const existing = current.get(agentId);
      const merged = mergeSnapshotTurn(existing, fetchedAgent);
      agents.set(agentId, existing ? keepUnchangedFields(existing, merged) : merged);
    }
    store.setAgents(this.serverId, agents);
    store.setAgentDetails(this.serverId, (previous) => {
      let next: Map<string, Agent> | null = null;
      for (const agentId of agents.keys()) {
        if (!previous.has(agentId)) continue;
        next ??= new Map(previous);
        next.delete(agentId);
      }
      return next ?? previous;
    });
    store.setAgentLastActivityBatch(
      new Map(Array.from(agents.values(), (agent) => [agent.id, agent.lastActivityAt])),
    );
    store.setPendingPermissions(this.serverId, new Map(pendingPermissions));
    store.setHasHydratedAgents(this.serverId, true);
    return agents;
  }

  /** Most agent updates carry the same permissions; those leave the store untouched. */
  replacePendingPermissions(agent: Agent): void {
    useSessionStore.getState().setPendingPermissions(this.serverId, (current) => {
      if (holdsExactly(current, agent)) return current;
      const pending = new Map(current);
      for (const [key, entry] of pending) if (entry.agentId === agent.id) pending.delete(key);
      for (const request of agent.pendingPermissions) {
        const key = derivePendingPermissionKey(agent.id, request);
        pending.set(key, { key, agentId: agent.id, request });
      }
      return pending;
    });
  }

  clearDirectorySideEffects(agentId: string): void {
    const store = useSessionStore.getState();
    const removeKey = withoutAgent(agentId);
    store.setInitializingAgents(this.serverId, removeKey);
    store.setPendingPermissions(this.serverId, (current) => {
      const next = new Map(current);
      for (const [key, pending] of next) if (pending.agentId === agentId) next.delete(key);
      return next.size === current.size ? current : next;
    });
    useSessionStore.setState((state) => {
      if (!state.agentLastActivity.has(agentId)) return state;
      const agentLastActivity = new Map(state.agentLastActivity);
      agentLastActivity.delete(agentId);
      return { ...state, agentLastActivity };
    });
    const initKey = getInitKey(this.serverId, agentId);
    if (getInitDeferred(initKey)) {
      rejectInitDeferred(initKey, new Error("Agent was removed during initialization"));
    }
  }

  removeFromDirectory(agentId: string): void {
    const store = useSessionStore.getState();
    const removeKey = withoutAgent(agentId);
    store.setAgents(this.serverId, removeKey);
    // Leaving the active directory (for example an archived agent loaded for history) must not
    // wipe an archived detail snapshot that an open pane is currently displaying.
    store.setAgentDetails(this.serverId, (current) => {
      const existing = current.get(agentId);
      if (!existing || existing.archivedAt != null) return current;
      const next = new Map(current);
      next.delete(agentId);
      return next;
    });
    this.clearDirectorySideEffects(agentId);
  }

  remove(agentId: string): void {
    this.removeFromDirectory(agentId);
    useSessionStore.getState().setAgentDetails(this.serverId, withoutAgent(agentId));
    useDraftStore.getState().clearDraftInput({
      draftKey: buildDraftStoreKey({ serverId: this.serverId, agentId }),
      lifecycle: "abandoned",
    });
    // Leaving the active list does not release the transcript: an archived chat open in
    // History stays readable. The viewed timeline owner releases it once nobody shows it.
    useSessionStore.getState().releaseAgentTimeline(this.serverId, agentId);
  }

  archive(agentId: string, archivedAt: string): Agent | null {
    let archived: Agent | null = null;
    useSessionStore.getState().setAgents(this.serverId, (current) => {
      const agent = current.get(agentId);
      if (!agent) return current;
      archived = {
        ...agent,
        turn: { phase: "idle", cancellationRequestId: null },
        archivedAt: new Date(archivedAt),
      };
      const next = new Map(current);
      next.set(agentId, archived);
      return next;
    });
    return archived;
  }

  applyTurn(
    agentId: string,
    transition: TurnLivenessTransition | readonly TurnLivenessTransition[],
  ): Agent | null {
    const transitions = Array.isArray(transition) ? transition : [transition];
    let accepted: Agent | null = null;
    useSessionStore.getState().setAgents(this.serverId, (current) => {
      const agent = current.get(agentId);
      if (!agent) return current;
      const turn = transitions.reduce(reduceTurnLiveness, agent.turn);
      if (turn === agent.turn) return current;
      accepted = { ...agent, turn };
      const next = new Map(current);
      next.set(agentId, accepted);
      return next;
    });
    return accepted;
  }
}

/** Whether the store's pending permissions for the agent are exactly the ones it carries. */
function holdsExactly(pending: ReadonlyMap<string, PendingPermission>, agent: Agent): boolean {
  let held = 0;
  for (const entry of pending.values()) if (entry.agentId === agent.id) held += 1;
  if (held !== agent.pendingPermissions.length) return false;
  return agent.pendingPermissions.every((request) =>
    equal(pending.get(derivePendingPermissionKey(agent.id, request))?.request, request),
  );
}
