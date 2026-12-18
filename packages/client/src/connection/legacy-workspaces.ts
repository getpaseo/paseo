import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import {
  deriveAgentStateBucket,
  getWorkspaceStateBucketPriority,
} from "@getpaseo/protocol/agent-state-bucket";

type AgentEntry = Extract<
  SessionOutboundMessage,
  { type: "fetch_agents_response" }
>["payload"]["entries"][number];
type Workspace = Extract<
  SessionOutboundMessage,
  { type: "fetch_workspaces_response" }
>["payload"]["entries"][number];
type WorkspaceUpdate = Extract<SessionOutboundMessage, { type: "workspace_update" }>;

// Preserve the pre-registry app's identity format. This is an opaque ID, never
// a filesystem path: converting C:\ to C: changes a drive root into a relative path.
function legacyWorkspaceId(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/\/+$/, "") || "/";
}

interface AgentRecord {
  entry: AgentEntry;
  workspaceId: string;
  order: number;
  status: Workspace["status"];
  priority: number;
}

interface WorkspaceRecord {
  workspace: Workspace;
  winner: AgentRecord;
  minOrder: number;
}

// COMPAT(legacyWorkspaceDaemon): restored in v0.8.0; remove after 2027-03-11 once daemon floor >= v0.1.97.
// The pre-registry app grouped agents by checkout path. Keep that representation
// at the client edge, including live updates, so app workflows need no version branch.
export class LegacyWorkspaces {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly agentsByWorkspace = new Map<string, Set<AgentRecord>>();
  private readonly workspaceCache = new Map<string, WorkspaceRecord>();
  // Insertion order of agents read without a project, kept for when their project returns.
  private readonly projectlessOrders = new Map<string, number>();
  private nextOrder = 0;

  constructor(private readonly parseAgentSnapshot: (value: unknown) => AgentSnapshotPayload) {}

  normalize(message: SessionOutboundMessage): SessionOutboundMessage {
    const stamp = (agent: AgentSnapshotPayload): AgentSnapshotPayload => ({
      ...agent,
      workspaceId: agent.workspaceId ?? legacyWorkspaceId(agent.cwd),
    });
    if (message.type === "fetch_agents_response")
      return {
        ...message,
        payload: {
          ...message.payload,
          entries: message.payload.entries.map((entry) => ({
            ...entry,
            agent: stamp(entry.agent),
          })),
        },
      };
    if (message.type === "agent_update" && message.payload.kind === "upsert")
      return {
        ...message,
        payload: { ...message.payload, agent: stamp(message.payload.agent) },
      };
    if (
      (message.type === "fetch_agent_response" ||
        message.type === "fetch_agent_timeline_response" ||
        message.type === "cancel_agent_response") &&
      message.payload.agent
    ) {
      return {
        ...message,
        payload: { ...message.payload, agent: stamp(message.payload.agent) },
      } as SessionOutboundMessage;
    }
    if (
      message.type === "status" &&
      (message.payload.status === "agent_created" || message.payload.status === "agent_resumed")
    ) {
      return {
        ...message,
        payload: {
          ...message.payload,
          agent: stamp(this.parseAgentSnapshot(message.payload.agent)),
        },
      };
    }
    return message;
  }

  read(entries: AgentEntry[], reset: boolean): Workspace[] {
    if (reset) {
      this.agents.clear();
      this.agentsByWorkspace.clear();
      this.workspaceCache.clear();
      this.projectlessOrders.clear();
      this.nextOrder = 0;
    }
    const pageIds = new Set<string>();
    const dirtyIds = new Set<string>();
    for (const entry of entries) {
      if (!entry.project) {
        // Projectless agents belong to no legacy workspace.
        pageIds.add(workspaceId(entry));
        const existing = this.agents.get(entry.agent.id);
        if (!this.projectlessOrders.has(entry.agent.id)) {
          this.projectlessOrders.set(entry.agent.id, existing?.order ?? this.nextOrder++);
        }
        if (existing) {
          this.agents.delete(entry.agent.id);
          this.detachMember(existing.workspaceId, existing);
          dirtyIds.add(existing.workspaceId);
        }
        continue;
      }
      const newWsId = workspaceId(entry);
      pageIds.add(newWsId);
      dirtyIds.add(newWsId);
      const status = deriveStatus(entry.agent);
      const priority = getWorkspaceStateBucketPriority(status);
      const existing = this.agents.get(entry.agent.id);
      if (existing) {
        const oldWsId = existing.workspaceId;
        if (oldWsId !== newWsId) {
          this.detachMember(oldWsId, existing);
          dirtyIds.add(oldWsId);
          this.getOrCreateWorkspaceMembers(newWsId).add(existing);
          existing.workspaceId = newWsId;
        }
        existing.entry = entry;
        existing.status = status;
        existing.priority = priority;
      } else {
        const record: AgentRecord = {
          entry,
          workspaceId: newWsId,
          order: this.takeOrder(entry.agent.id),
          status,
          priority,
        };
        this.agents.set(entry.agent.id, record);
        this.getOrCreateWorkspaceMembers(newWsId).add(record);
      }
    }

    for (const wsId of dirtyIds) {
      this.recomputeWorkspace(wsId);
    }

    const records: WorkspaceRecord[] = [];
    let sorted = true;
    let prevMinOrder = -1;
    for (const wsId of pageIds) {
      const cached = this.workspaceCache.get(wsId);
      if (!cached) continue;
      if (cached.minOrder < prevMinOrder) sorted = false;
      prevMinOrder = cached.minOrder;
      records.push(cached);
    }
    if (!sorted) {
      records.sort((a, b) => a.minOrder - b.minOrder);
    }
    return records.map((record) => record.workspace);
  }

  update(message: SessionOutboundMessage): WorkspaceUpdate[] {
    if (message.type !== "agent_update") return [];
    const update = message.payload;
    if (update.kind === "remove") {
      return this.removeAgent(update.agentId);
    }

    const existing = this.agents.get(update.agent.id);
    if (update.agent.archivedAt) {
      return this.removeAgent(update.agent.id);
    }

    const project = update.project ?? existing?.entry.project;
    if (!project) return [];

    const entry: AgentEntry = { agent: update.agent, project };
    const newWsId = workspaceId(entry);
    const status = deriveStatus(update.agent);
    const priority = getWorkspaceStateBucketPriority(status);

    if (!existing) {
      const record: AgentRecord = {
        entry,
        workspaceId: newWsId,
        order: this.takeOrder(update.agent.id),
        status,
        priority,
      };
      this.agents.set(update.agent.id, record);
      if (!this.addToWorkspace(newWsId, record)) return [];
      return [
        {
          type: "workspace_update",
          payload: {
            kind: "upsert",
            workspace: this.workspaceCache.get(newWsId)!.workspace,
          },
        },
      ];
    }

    const oldWsId = existing.workspaceId;
    if (oldWsId === newWsId) {
      const oldPriority = existing.priority;
      existing.entry = entry;
      existing.status = status;
      existing.priority = priority;
      if (!this.updateInWorkspace(oldWsId, existing, oldPriority)) return [];
      return [
        {
          type: "workspace_update",
          payload: {
            kind: "upsert",
            workspace: this.workspaceCache.get(oldWsId)!.workspace,
          },
        },
      ];
    }

    const { removed: oldRemoved, changed: oldChanged } = this.removeFromWorkspace(
      oldWsId,
      existing,
    );
    existing.entry = entry;
    existing.workspaceId = newWsId;
    existing.status = status;
    existing.priority = priority;
    const newChanged = this.addToWorkspace(newWsId, existing);

    const changes: WorkspaceUpdate[] = [];
    if (oldRemoved) {
      if (newChanged) {
        changes.push({
          type: "workspace_update",
          payload: {
            kind: "upsert",
            workspace: this.workspaceCache.get(newWsId)!.workspace,
          },
        });
      }
      changes.push({
        type: "workspace_update",
        payload: { kind: "remove", id: oldWsId },
      });
      return changes;
    }

    if (oldChanged && newChanged) {
      const oldRecord = this.workspaceCache.get(oldWsId)!;
      const newRecord = this.workspaceCache.get(newWsId)!;
      if (oldRecord.minOrder < newRecord.minOrder) {
        changes.push(
          {
            type: "workspace_update",
            payload: { kind: "upsert", workspace: oldRecord.workspace },
          },
          {
            type: "workspace_update",
            payload: { kind: "upsert", workspace: newRecord.workspace },
          },
        );
      } else {
        changes.push(
          {
            type: "workspace_update",
            payload: { kind: "upsert", workspace: newRecord.workspace },
          },
          {
            type: "workspace_update",
            payload: { kind: "upsert", workspace: oldRecord.workspace },
          },
        );
      }
      return changes;
    }

    if (oldChanged) {
      changes.push({
        type: "workspace_update",
        payload: {
          kind: "upsert",
          workspace: this.workspaceCache.get(oldWsId)!.workspace,
        },
      });
    } else if (newChanged) {
      changes.push({
        type: "workspace_update",
        payload: {
          kind: "upsert",
          workspace: this.workspaceCache.get(newWsId)!.workspace,
        },
      });
    }
    return changes;
  }

  private detachMember(wsId: string, record: AgentRecord): void {
    const members = this.agentsByWorkspace.get(wsId);
    if (!members) return;
    members.delete(record);
    if (members.size === 0) this.agentsByWorkspace.delete(wsId);
  }

  private getOrCreateWorkspaceMembers(wsId: string): Set<AgentRecord> {
    let members = this.agentsByWorkspace.get(wsId);
    if (!members) {
      members = new Set<AgentRecord>();
      this.agentsByWorkspace.set(wsId, members);
    }
    return members;
  }

  private takeOrder(agentId: string): number {
    const order = this.projectlessOrders.get(agentId);
    if (order === undefined) return this.nextOrder++;
    this.projectlessOrders.delete(agentId);
    return order;
  }

  private removeAgent(agentId: string): WorkspaceUpdate[] {
    this.projectlessOrders.delete(agentId);
    const existing = this.agents.get(agentId);
    if (!existing) return [];
    this.agents.delete(agentId);
    const wsId = existing.workspaceId;
    const { removed, changed } = this.removeFromWorkspace(wsId, existing);
    if (removed) return [{ type: "workspace_update", payload: { kind: "remove", id: wsId } }];
    if (changed) {
      return [
        {
          type: "workspace_update",
          payload: {
            kind: "upsert",
            workspace: this.workspaceCache.get(wsId)!.workspace,
          },
        },
      ];
    }
    return [];
  }

  private recomputeWorkspace(wsId: string): void {
    const members = this.agentsByWorkspace.get(wsId);
    if (!members || members.size === 0) {
      this.agentsByWorkspace.delete(wsId);
      this.workspaceCache.delete(wsId);
      return;
    }
    let winner: AgentRecord | undefined;
    let minOrder = Number.POSITIVE_INFINITY;
    for (const member of members) {
      if (member.order < minOrder) minOrder = member.order;
      if (!winner || isHigherPriority(member, winner)) winner = member;
    }
    this.workspaceCache.set(wsId, {
      workspace: buildWorkspace(wsId, winner!.entry, winner!.status),
      winner: winner!,
      minOrder,
    });
  }

  private addToWorkspace(wsId: string, record: AgentRecord): boolean {
    let members = this.agentsByWorkspace.get(wsId);
    if (!members) {
      members = new Set<AgentRecord>();
      this.agentsByWorkspace.set(wsId, members);
      members.add(record);
      this.workspaceCache.set(wsId, {
        workspace: buildWorkspace(wsId, record.entry, record.status),
        winner: record,
        minOrder: record.order,
      });
      return true;
    }
    members.add(record);
    const cached = this.workspaceCache.get(wsId)!;
    if (record.order < cached.minOrder) cached.minOrder = record.order;
    if (!isHigherPriority(record, cached.winner)) return false;
    const nextWorkspace = buildWorkspace(wsId, record.entry, record.status);
    const changed = !workspacesEqual(cached.workspace, nextWorkspace);
    cached.winner = record;
    if (changed) cached.workspace = nextWorkspace;
    return changed;
  }

  private removeFromWorkspace(
    wsId: string,
    record: AgentRecord,
  ): { removed: boolean; changed: boolean } {
    const members = this.agentsByWorkspace.get(wsId);
    if (!members) return { removed: false, changed: false };
    members.delete(record);
    if (members.size === 0) {
      this.agentsByWorkspace.delete(wsId);
      const existed = this.workspaceCache.delete(wsId);
      return { removed: existed, changed: false };
    }
    const cached = this.workspaceCache.get(wsId)!;
    if (cached.winner !== record) {
      if (record.order === cached.minOrder) {
        let minOrder = Number.POSITIVE_INFINITY;
        for (const member of members) {
          if (member.order < minOrder) minOrder = member.order;
        }
        cached.minOrder = minOrder;
      }
      return { removed: false, changed: false };
    }
    let winner: AgentRecord | undefined;
    let minOrder = Number.POSITIVE_INFINITY;
    for (const member of members) {
      if (member.order < minOrder) minOrder = member.order;
      if (!winner || isHigherPriority(member, winner)) winner = member;
    }
    const nextWorkspace = buildWorkspace(wsId, winner!.entry, winner!.status);
    const changed = !workspacesEqual(cached.workspace, nextWorkspace);
    cached.winner = winner!;
    cached.minOrder = minOrder;
    if (changed) cached.workspace = nextWorkspace;
    return { removed: false, changed };
  }

  private updateInWorkspace(wsId: string, record: AgentRecord, oldPriority: number): boolean {
    const cached = this.workspaceCache.get(wsId)!;
    if (cached.winner !== record) {
      if (!isHigherPriority(record, cached.winner)) return false;
      const nextWorkspace = buildWorkspace(wsId, record.entry, record.status);
      const changed = !workspacesEqual(cached.workspace, nextWorkspace);
      cached.winner = record;
      if (changed) cached.workspace = nextWorkspace;
      return changed;
    }
    if (record.priority <= oldPriority) {
      const nextWorkspace = buildWorkspace(wsId, record.entry, record.status);
      const changed = !workspacesEqual(cached.workspace, nextWorkspace);
      if (changed) cached.workspace = nextWorkspace;
      return changed;
    }
    const members = this.agentsByWorkspace.get(wsId)!;
    let winner: AgentRecord | undefined;
    for (const member of members) {
      if (!winner || isHigherPriority(member, winner)) winner = member;
    }
    const nextWorkspace = buildWorkspace(wsId, winner!.entry, winner!.status);
    const changed = !workspacesEqual(cached.workspace, nextWorkspace);
    cached.winner = winner!;
    if (changed) cached.workspace = nextWorkspace;
    return changed;
  }
}

function deriveStatus(agent: AgentSnapshotPayload): Workspace["status"] {
  return deriveAgentStateBucket({
    status: agent.status,
    pendingPermissionCount: agent.pendingPermissions.length,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    backgroundWork: agent.backgroundWork,
  });
}

function isHigherPriority(candidate: AgentRecord, current: AgentRecord): boolean {
  return (
    candidate.priority < current.priority ||
    (candidate.priority === current.priority && candidate.order < current.order)
  );
}

function buildWorkspace(id: string, entry: AgentEntry, status: Workspace["status"]): Workspace {
  const { agent } = entry;
  const project = entry.project!;
  const { checkout } = project;
  return {
    id,
    projectId: project.projectKey,
    projectDisplayName: project.projectName,
    projectCustomName: null,
    projectRootPath: checkout.mainRepoRoot ?? checkout.worktreeRoot ?? checkout.cwd,
    workspaceDirectory: checkout.cwd,
    projectKind: checkout.isGit ? "git" : "non_git",
    workspaceKind: workspaceKind(checkout),
    name: workspaceName(entry, id),
    title: null,
    status,
    statusEnteredAt: agent.attentionTimestamp ?? agent.updatedAt,
    activityAt: agent.updatedAt,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    gitRuntime: gitRuntime(checkout),
    githubRuntime: null,
    project,
  };
}

function projectsEqual(a: AgentProject, b: AgentProject): boolean {
  if (a === b) return true;
  if (
    a.projectKey !== b.projectKey ||
    a.projectName !== b.projectName ||
    a.workspaceName !== b.workspaceName
  ) {
    return false;
  }
  const ac = a.checkout;
  const bc = b.checkout;
  if (ac === bc) return true;
  return (
    ac.cwd === bc.cwd &&
    ac.isGit === bc.isGit &&
    ac.currentBranch === bc.currentBranch &&
    ac.remoteUrl === bc.remoteUrl &&
    ac.worktreeRoot === bc.worktreeRoot &&
    ac.isPaseoOwnedWorktree === bc.isPaseoOwnedWorktree &&
    ac.mainRepoRoot === bc.mainRepoRoot
  );
}

function workspacesEqual(a: Workspace, b: Workspace): boolean {
  if (a === b) return true;
  if (
    a.status !== b.status ||
    a.activityAt !== b.activityAt ||
    a.statusEnteredAt !== b.statusEnteredAt ||
    a.name !== b.name ||
    a.projectId !== b.projectId ||
    a.projectDisplayName !== b.projectDisplayName ||
    a.projectRootPath !== b.projectRootPath ||
    a.workspaceDirectory !== b.workspaceDirectory ||
    a.projectKind !== b.projectKind ||
    a.workspaceKind !== b.workspaceKind
  ) {
    return false;
  }
  if (a.project === b.project) return true;
  if (!a.project || !b.project) return false;
  return projectsEqual(a.project, b.project);
}

type AgentProject = NonNullable<AgentEntry["project"]>;

function workspaceId(entry: AgentEntry): string {
  return (
    entry.agent.workspaceId ?? legacyWorkspaceId(entry.project?.checkout.cwd ?? entry.agent.cwd)
  );
}

function workspaceKind(checkout: AgentProject["checkout"]): Workspace["workspaceKind"] {
  if (!checkout.isGit) return "directory";
  if (checkout.isPaseoOwnedWorktree) return "worktree";
  return "checkout";
}

function workspaceName(entry: AgentEntry, id: string): string {
  const name = entry.project?.workspaceName?.trim();
  if (name) return name;
  const branch = entry.project?.checkout.currentBranch?.trim();
  if (branch && branch !== "HEAD") return branch;
  return id.slice(id.lastIndexOf("/") + 1);
}

function gitRuntime(checkout: AgentProject["checkout"]): Workspace["gitRuntime"] {
  if (!checkout.isGit) return null;
  return {
    currentBranch: checkout.currentBranch,
    remoteUrl: checkout.remoteUrl,
    isPaseoOwnedWorktree: checkout.isPaseoOwnedWorktree,
    isDirty: null,
    aheadBehind: null,
    aheadOfOrigin: null,
    behindOfOrigin: null,
  };
}
