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
  minOrder: number;
}

// COMPAT(legacyWorkspaceDaemon): restored in v0.8.0; remove after 2027-03-11 once daemon floor >= v0.1.97.
// The pre-registry app grouped agents by checkout path. Keep that representation
// at the client edge, including live updates, so app workflows need no version branch.
export class LegacyWorkspaces {
  private readonly agents = new Map<string, AgentRecord>();
  private readonly agentsByWorkspace = new Map<string, Set<AgentRecord>>();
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
      this.nextOrder = 0;
    }
    const pageIds = new Set<string>();
    for (const entry of entries) {
      pageIds.add(workspaceId(entry));
      this.replaceAgent(entry.agent.id, entry);
    }
    return this.project(pageIds).map((record) => record.workspace);
  }

  update(message: SessionOutboundMessage): WorkspaceUpdate[] {
    if (message.type !== "agent_update") return [];
    const update = message.payload;
    const id = update.kind === "remove" ? update.agentId : update.agent.id;
    const previous = this.agents.get(id);
    let next: AgentEntry | undefined;
    if (update.kind === "upsert" && !update.agent.archivedAt) {
      const project = update.project ?? previous?.entry.project;
      if (!project) return [];
      next = { agent: update.agent, project };
    }

    const affected = new Set<string>();
    if (previous?.entry.project) affected.add(previous.workspaceId);
    if (next) affected.add(workspaceId(next));
    const before = new Map(
      this.project(affected).map(({ workspace }) => [workspace.id, workspace]),
    );
    this.replaceAgent(id, next);
    const changes: WorkspaceUpdate[] = [];
    for (const { workspace } of this.project(affected)) {
      const old = before.get(workspace.id);
      if (!old || !workspacesEqual(old, workspace)) {
        changes.push({ type: "workspace_update", payload: { kind: "upsert", workspace } });
      }
      before.delete(workspace.id);
    }
    for (const removed of before.keys()) {
      changes.push({ type: "workspace_update", payload: { kind: "remove", id: removed } });
    }
    return changes;
  }

  private replaceAgent(id: string, entry: AgentEntry | undefined): void {
    const previous = this.agents.get(id);
    if (previous?.entry.project) {
      const members = this.agentsByWorkspace.get(previous.workspaceId)!;
      members.delete(previous);
      if (!members.size) this.agentsByWorkspace.delete(previous.workspaceId);
    }
    if (!entry) {
      this.agents.delete(id);
      return;
    }
    const status = deriveStatus(entry.agent);
    const record = {
      entry,
      workspaceId: workspaceId(entry),
      order: previous?.order ?? this.nextOrder++,
      status,
      priority: getWorkspaceStateBucketPriority(status),
    };
    this.agents.set(id, record);
    // Keep insertion order even while an agent has no project.
    if (!entry.project) return;
    let members = this.agentsByWorkspace.get(record.workspaceId);
    if (!members) {
      members = new Set();
      this.agentsByWorkspace.set(record.workspaceId, members);
    }
    members.add(record);
  }

  private project(ids: Set<string>): WorkspaceRecord[] {
    const records: WorkspaceRecord[] = [];
    for (const id of ids) {
      const members = this.agentsByWorkspace.get(id);
      if (!members) continue;
      let winner: AgentRecord | undefined;
      let minOrder = Infinity;
      for (const member of members) {
        minOrder = Math.min(minOrder, member.order);
        if (!winner || isHigherPriority(member, winner)) winner = member;
      }
      if (winner)
        records.push({ workspace: buildWorkspace(id, winner.entry, winner.status), minOrder });
    }
    return records.sort((a, b) => a.minOrder - b.minOrder);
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
