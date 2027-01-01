import { projectTestStoredAgent } from "./agent/test-utils/agent-projector.js";
import type { ManagedAgent } from "./agent/agent-manager.js";
import { Session as InspectorSession } from "node:inspector/promises";
import type { HeapProfiler } from "node:inspector";
import {
  createPersistedWorkspaceRecord,
  resolveWorkspaceDisplayName,
} from "./workspace-registry.js";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { TestAgentStorage as AgentStorage } from "./test-utils/agent-storage.js";
import { AgentDirectory } from "./agent/directory.js";
import { describe, expect, test } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createTestLogger } from "../test-utils/test-logger.js";
import type { AgentSnapshotPayload, WorkspaceDescriptorPayload } from "./messages.js";
import {
  createWorkspaceRootResolver,
  matchesWorkspaceFilterFields,
  prepareWorkspaceFilter,
  WorkspaceDirectory,
} from "./workspace-directory.js";
import type { PersistedProjectRecord, PersistedWorkspaceRecord } from "./workspace-registry.js";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import type { ProviderSubagentWorkspaceActivity } from "./workspace-directory.js";
import { createTestWorkspaceRegistry } from "./test-utils/workspace-registry.js";

const NOW = "2026-03-01T12:00:00.000Z";

function projectRegistry(projects: PersistedProjectRecord[], reads?: string[]) {
  return {
    list: async () => projects,
    get: async (id: string) => {
      reads?.push(id);
      return projects.find((project) => project.projectId === id) ?? null;
    },
  };
}

class WorkspaceStatus {
  private readonly project: PersistedProjectRecord = {
    projectId: "project-1",
    rootPath: "/workspace/project",
    kind: "git",
    displayName: "project",
    customName: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };

  private readonly workspace: PersistedWorkspaceRecord = {
    workspaceId: "workspace-1",
    projectId: this.project.projectId,
    cwd: this.project.rootPath,
    kind: "local_checkout",
    displayName: "main",
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };

  private readonly worktreeWorkspace: PersistedWorkspaceRecord = {
    workspaceId: "workspace-worktree",
    projectId: this.project.projectId,
    cwd: "/workspace/project/.paseo/worktrees/feature",
    kind: "worktree",
    displayName: "feature",
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };

  // Second workspace sharing the SAME cwd as `workspace`. Created later so the
  // deterministic-oldest fallback never attributes a stamped agent to it by cwd.
  private readonly sameCwdWorkspace: PersistedWorkspaceRecord = {
    workspaceId: "workspace-1-sibling",
    projectId: this.project.projectId,
    cwd: this.project.rootPath,
    kind: "local_checkout",
    displayName: "main-2",
    createdAt: "2026-03-02T12:00:00.000Z",
    updatedAt: "2026-03-02T12:00:00.000Z",
    archivedAt: null,
  };

  private readonly workspaces = [this.workspace];

  private readonly agents: AgentSnapshotPayload[] = [];
  private readonly providerSubagents: ProviderSubagentWorkspaceActivity[] = [];
  private readonly terminals: Array<{
    cwd: string;
    workspaceId?: string;
    activity: TerminalActivity | null;
  }> = [];
  private readonly directory = new WorkspaceDirectory({
    getArchivingAt: () => null,
    logger: createTestLogger(),
    projectRegistry: projectRegistry([this.project]),
    workspaceRegistry: {
      listActive: async () => this.workspaces.filter((w) => !w.archivedAt),
      get: async (id) => this.workspaces.find((w) => w.workspaceId === id) ?? null,
    },
    listAgentPayloads: async () => this.agents,
    archivedAgentUpdates: async () => [],
    workspaceLastUserMessageTimes: async () => {
      const times = new Map<string, string>();
      for (const agent of this.agents) {
        if (!agent.workspaceId || !agent.lastUserMessageAt) continue;
        const previous = times.get(agent.workspaceId);
        if (!previous || agent.lastUserMessageAt > previous)
          times.set(agent.workspaceId, agent.lastUserMessageAt);
      }
      return times;
    },
    listProviderSubagentActivity: async () => this.providerSubagents,
    listTerminalActivityContributions: async () => this.terminals,
    isProviderVisibleToClient: () => true,
    resolveWorkspaceName: (workspace) => resolveWorkspaceDisplayName(workspace),
    buildWorkspaceDescriptor: async ({ workspace }) => ({
      id: workspace.workspaceId,
      projectId: workspace.projectId,
      projectDisplayName: "project",
      projectCustomName: null,
      projectRootPath: this.project.rootPath,
      workspaceDirectory: workspace.cwd,
      projectKind: "git",
      workspaceKind: workspace.kind,
      background: workspace.background,
      name: workspace.displayName,
      archivingAt: null,
      status: "done",
      activityAt: null,
      diffStat: null,
      scripts: [],
      gitRuntime: null,
      githubRuntime: null,
    }),
  });

  hasRootAgent(input: AgentState): void {
    this.agents.push(
      createAgent({
        ...input,
        cwd: this.workspace.cwd,
        workspaceId: this.workspace.workspaceId,
      }),
    );
  }

  // A root agent whose parent this daemon cannot see, such as a parent on another host.
  hasRootAgentWithUnavailableParent(input: AgentState): void {
    this.agents.push(
      createAgent({
        ...input,
        cwd: this.workspace.cwd,
        workspaceId: this.workspace.workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: "agent-on-another-host" },
      }),
    );
  }

  hasSiblingWorkspaceSameCwd(): void {
    this.workspaces.push(this.sameCwdWorkspace);
  }

  archiveWorkspace(): void {
    this.workspaces[0] = { ...this.workspace, archivedAt: NOW };
  }

  unarchiveWorkspace(): void {
    this.workspaces[0] = this.workspace;
  }

  removeAgents(): void {
    this.agents.length = 0;
  }

  // A root agent owned by a specific workspace, even though both same-cwd
  // workspaces share the directory. Ownership follows workspaceId, and status is
  // computed per id: only the owning workspace reflects this agent's bucket.
  hasStampedRootAgent(input: AgentState & { workspaceId: string }): void {
    this.agents.push(
      createAgent({ ...input, cwd: this.workspace.cwd, workspaceId: input.workspaceId }),
    );
  }

  hasDelegatedAgent(input: AgentState): void {
    this.agents.push(
      createAgent({
        ...input,
        cwd: this.workspace.cwd,
        workspaceId: this.workspace.workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-agent" },
      }),
    );
  }

  hasProviderSubagent(input: ProviderSubagentWorkspaceActivity): void {
    this.providerSubagents.push(input);
  }

  hasWorktreeWorkspace(): void {
    this.workspaces.push(this.worktreeWorkspace);
  }

  hasDelegatedAgentInWorktree(input: AgentState): void {
    this.agents.push(
      createAgent({
        ...input,
        cwd: this.worktreeWorkspace.cwd,
        workspaceId: this.worktreeWorkspace.workspaceId,
        labels: { [PARENT_AGENT_ID_LABEL]: "parent-agent" },
      }),
    );
  }

  hasDetachedAgentInWorktree(input: AgentState): void {
    this.agents.push(
      createAgent({
        ...input,
        cwd: this.worktreeWorkspace.cwd,
        workspaceId: this.worktreeWorkspace.workspaceId,
      }),
    );
  }

  async workspaceStatus(): Promise<WorkspaceDescriptorPayload["status"]> {
    const entries = await this.directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "workspace-status",
    });
    return entries.entries[0]?.status ?? "done";
  }

  async workspaceStatuses(): Promise<Record<string, WorkspaceDescriptorPayload["status"]>> {
    const entries = await this.directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "workspace-statuses",
    });
    return Object.fromEntries(entries.entries.map((entry) => [entry.id, entry.status]));
  }

  hasWorkingTerminal(changedAt: number): void {
    this.terminals.push({
      cwd: this.workspace.cwd,
      workspaceId: this.workspace.workspaceId,
      activity: { state: "working", changedAt },
    });
  }

  // A working terminal owned by a specific same-cwd workspace. Ownership follows
  // workspaceId, and status is computed per id: only the owning workspace
  // reflects this terminal's activity.
  hasStampedWorkingTerminal(input: { workspaceId: string; changedAt: number }): void {
    this.terminals.push({
      cwd: this.workspace.cwd,
      workspaceId: input.workspaceId,
      activity: { state: "working", changedAt: input.changedAt },
    });
  }

  // A terminal opened in a subdirectory still carries the owning workspace's id
  // (stamped at creation); the subdir cwd is cosmetic, ownership is the id.
  hasWorkingTerminalInSubdirectory(changedAt: number): void {
    this.terminals.push({
      cwd: `${this.workspace.cwd}/packages/app`,
      workspaceId: this.workspace.workspaceId,
      activity: { state: "working", changedAt },
    });
  }

  hasIdleTerminal(changedAt: number): void {
    this.terminals.push({
      cwd: this.workspace.cwd,
      workspaceId: this.workspace.workspaceId,
      activity: { state: "idle", changedAt },
    });
  }

  hasFinishedTerminal(changedAt: number): void {
    this.terminals.push({
      cwd: this.workspace.cwd,
      workspaceId: this.workspace.workspaceId,
      activity: { state: "idle", attentionReason: "finished", changedAt },
    });
  }

  hasUnknownTerminal(): void {
    this.terminals.push({
      cwd: this.workspace.cwd,
      workspaceId: this.workspace.workspaceId,
      activity: null,
    });
  }

  async waitingOn(): Promise<number | undefined> {
    return (await this.workspaceDescriptor()).waitingOn;
  }

  async heartbeatCount(): Promise<number | undefined> {
    return (await this.workspaceDescriptor()).heartbeatCount;
  }

  async workspaceDescriptor(): Promise<WorkspaceDescriptorPayload> {
    const entries = await this.directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "workspace-descriptor",
    });
    const entry = entries.entries[0];
    if (!entry) {
      throw new Error("No workspace descriptor found");
    }
    return entry;
  }
}

interface AgentState {
  id: string;
  status: AgentSnapshotPayload["status"];
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  pendingPermissionCount?: number;
  requiresAttention?: boolean;
  attentionReason?: AgentSnapshotPayload["attentionReason"];
  backgroundWork?: AgentSnapshotPayload["backgroundWork"];
  waitingOn?: number;
  background?: boolean;
}

function createAgent(
  input: AgentState & { cwd: string; labels?: Record<string, string>; workspaceId?: string },
) {
  const pendingPermissionCount = input.pendingPermissionCount ?? 0;
  return {
    id: input.id,
    provider: "codex",
    cwd: input.cwd,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.background ? { background: true } : {}),
    model: null,
    thinkingOptionId: null,
    effectiveThinkingOptionId: null,
    createdAt: NOW,
    updatedAt: NOW,
    lastUserMessageAt: input.lastUserMessageAt ?? null,
    status: input.status,
    backgroundWork: input.backgroundWork,
    waitingOn: input.waitingOn,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: Array.from({ length: pendingPermissionCount }, (_, index) => ({
      id: `permission-${input.id}-${index}`,
      provider: "codex",
      name: "tool",
      kind: "tool" as const,
    })),
    persistence: null,
    runtimeInfo: {
      provider: "codex",
      sessionId: null,
    },
    title: null,
    labels: input.labels ?? {},
    requiresAttention: input.requiresAttention ?? false,
    attentionReason: input.attentionReason ?? null,
    attentionTimestamp: null,
    archivedAt: input.archivedAt ?? null,
  } satisfies AgentSnapshotPayload;
}

describe("WorkspaceDirectory", () => {
  test("treats background work as waiting without changing foreground status", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({
      id: "root-agent",
      status: "idle",
      backgroundWork: { count: 1 },
      requiresAttention: true,
      attentionReason: "finished",
    });
    await expect(workspace.workspaceStatus()).resolves.toBe("waiting");
  });

  test("an agent that awaits other agents makes its workspace waiting", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({ id: "lead", status: "idle", waitingOn: 3 });
    await expect(workspace.workspaceStatus()).resolves.toBe("waiting");
    await expect(workspace.waitingOn()).resolves.toBe(3);
  });

  test("a workspace's waitingOn is the sum over its agents, a running one included", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({ id: "lead", status: "idle", waitingOn: 2 });
    workspace.hasRootAgent({ id: "builder", status: "running", waitingOn: 1 });
    workspace.hasDelegatedAgent({ id: "helper", status: "idle", waitingOn: 4 });
    await expect(workspace.workspaceStatus()).resolves.toBe("running");
    await expect(workspace.waitingOn()).resolves.toBe(7);
  });

  test("a background agent and an archived agent add nothing to waitingOn", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({ id: "lead", status: "idle", waitingOn: 1 });
    workspace.hasRootAgent({ id: "classifier", status: "idle", waitingOn: 5, background: true });
    workspace.hasRootAgent({
      id: "archived",
      status: "idle",
      waitingOn: 5,
      archivedAt: "2026-03-01T12:00:00.000Z",
    });
    await expect(workspace.waitingOn()).resolves.toBe(1);
  });

  test("a workspace's heartbeatCount is the sum of its agents' active heartbeats", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({
      id: "lead",
      status: "idle",
      backgroundWork: { count: 2, runningCount: 0, heartbeatCount: 2 },
      waitingOn: 0,
    });
    workspace.hasDelegatedAgent({
      id: "helper",
      status: "idle",
      backgroundWork: { count: 1, runningCount: 0, heartbeatCount: 1 },
      waitingOn: 0,
    });
    await expect(workspace.heartbeatCount()).resolves.toBe(3);
  });

  test("heartbeats leave a done workspace done and waiting on nothing", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({
      id: "lead",
      status: "idle",
      backgroundWork: { count: 1, runningCount: 0, heartbeatCount: 1 },
      waitingOn: 0,
    });
    await expect(workspace.workspaceStatus()).resolves.toBe("done");
    await expect(workspace.waitingOn()).resolves.toBe(0);
    await expect(workspace.heartbeatCount()).resolves.toBe(1);
  });

  test("a background agent and an archived agent add no heartbeats", async () => {
    const workspace = new WorkspaceStatus();
    const heartbeats = { count: 1, runningCount: 0, heartbeatCount: 1 };
    workspace.hasRootAgent({
      id: "classifier",
      status: "idle",
      backgroundWork: heartbeats,
      background: true,
    });
    workspace.hasRootAgent({
      id: "archived",
      status: "idle",
      backgroundWork: heartbeats,
      archivedAt: "2026-03-01T12:00:00.000Z",
    });
    await expect(workspace.heartbeatCount()).resolves.toBe(0);
  });

  test("a workspace with nothing to wait on has waitingOn 0", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({ id: "lead", status: "idle", waitingOn: 0 });
    await expect(workspace.waitingOn()).resolves.toBe(0);
  });

  test("an older daemon's agents count their counted background work", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({ id: "lead", status: "idle", backgroundWork: { count: 2 } });
    await expect(workspace.waitingOn()).resolves.toBe(2);
  });

  test("a running turn outranks background work in the same workspace", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({ id: "waiting-root", status: "idle", backgroundWork: { count: 1 } });
    workspace.hasRootAgent({ id: "running-root", status: "running" });
    await expect(workspace.workspaceStatus()).resolves.toBe("running");
  });

  test("same-workspace subagent with background work contributes waiting to its parent workspace", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasRootAgent({ id: "parent-agent", status: "idle" });
    workspace.hasDelegatedAgent({
      id: "child-agent",
      status: "idle",
      backgroundWork: { count: 1 },
    });

    await expect(workspace.workspaceStatus()).resolves.toBe("waiting");
  });
  test("keeps the workspace idle when root and delegated agents only have passive background work", async () => {
    const workspace = new WorkspaceStatus();
    const backgroundWork = { count: 1, runningCount: 0 };
    workspace.hasRootAgent({ id: "parent-agent", status: "idle", backgroundWork });
    workspace.hasDelegatedAgent({ id: "child-agent", status: "idle", backgroundWork });

    await expect(workspace.workspaceStatus()).resolves.toBe("done");
  });

  test("uses root agent activity, not delegated child activity, for workspace status", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasRootAgent({ id: "parent-agent", status: "running" });
    workspace.hasDelegatedAgent({
      id: "child-needs-input",
      status: "idle",
      pendingPermissionCount: 1,
    });
    workspace.hasDelegatedAgent({
      id: "child-error",
      status: "error",
      requiresAttention: true,
      attentionReason: "error",
    });

    await expect(workspace.workspaceStatus()).resolves.toBe("running");
  });

  test("an errored root agent shows failed only until its error is read", async () => {
    const unread = new WorkspaceStatus();
    unread.hasRootAgent({
      id: "root-agent",
      status: "error",
      requiresAttention: true,
      attentionReason: "error",
    });
    await expect(unread.workspaceStatus()).resolves.toBe("failed");

    const read = new WorkspaceStatus();
    read.hasRootAgent({ id: "root-agent", status: "error", requiresAttention: false });
    await expect(read.workspaceStatus()).resolves.toBe("done");
  });

  test("a running background agent does not make its workspace running", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasRootAgent({ id: "root-agent", status: "idle" });
    workspace.hasRootAgent({ id: "classifier", status: "running", background: true });

    await expect(workspace.workspaceStatus()).resolves.toBe("done");
  });

  test("same-cwd workspaces attribute agent status only to the owner", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasSiblingWorkspaceSameCwd();
    workspace.hasStampedRootAgent({
      id: "agent-a",
      status: "running",
      workspaceId: "workspace-1-sibling",
    });

    // The running agent belongs to the sibling; workspace-1 owns nothing active
    // and stays done. Status never fans out across same-cwd workspaces.
    await expect(workspace.workspaceStatuses()).resolves.toEqual({
      "workspace-1": "done",
      "workspace-1-sibling": "running",
    });
  });

  test("same-cwd workspaces attribute agent attention only to the owner", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasSiblingWorkspaceSameCwd();
    workspace.hasStampedRootAgent({
      id: "agent-a",
      status: "idle",
      pendingPermissionCount: 1,
      workspaceId: "workspace-1-sibling",
    });

    await expect(workspace.workspaceStatuses()).resolves.toEqual({
      "workspace-1": "done",
      "workspace-1-sibling": "needs_input",
    });
  });

  test("each same-cwd workspace reflects only its own agent", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasSiblingWorkspaceSameCwd();
    workspace.hasStampedRootAgent({
      id: "agent-a",
      status: "running",
      workspaceId: "workspace-1-sibling",
    });
    workspace.hasStampedRootAgent({
      id: "agent-b",
      status: "idle",
      pendingPermissionCount: 1,
      workspaceId: "workspace-1",
    });

    await expect(workspace.workspaceStatuses()).resolves.toEqual({
      "workspace-1": "needs_input",
      "workspace-1-sibling": "running",
    });
  });

  test("terminal status attributes only to the owning workspace", async () => {
    const workspace = new WorkspaceStatus();
    const changedAt = new Date(NOW).getTime();

    workspace.hasSiblingWorkspaceSameCwd();
    workspace.hasStampedWorkingTerminal({ workspaceId: "workspace-1-sibling", changedAt });

    await expect(workspace.workspaceStatuses()).resolves.toEqual({
      "workspace-1": "done",
      "workspace-1-sibling": "running",
    });
  });

  test("running same-workspace subagent contributes running to its parent workspace", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasRootAgent({ id: "parent-agent", status: "idle" });
    workspace.hasDelegatedAgent({ id: "child-agent", status: "running" });

    await expect(workspace.workspaceStatus()).resolves.toBe("running");
  });

  test("running same-workspace subagent contributes running when the root's parent is unavailable", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasRootAgentWithUnavailableParent({ id: "parent-agent", status: "idle" });
    workspace.hasDelegatedAgent({ id: "child-agent", status: "running" });

    await expect(workspace.workspaceStatus()).resolves.toBe("running");
  });

  test("root agent with an unavailable parent contributes its full status bucket", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasRootAgentWithUnavailableParent({
      id: "parent-agent",
      status: "idle",
      pendingPermissionCount: 1,
    });

    await expect(workspace.workspaceStatus()).resolves.toBe("needs_input");
  });

  test("provider subagent follows its cross-workspace parent", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasWorktreeWorkspace();
    workspace.hasRootAgent({ id: "parent-agent", status: "idle" });
    workspace.hasDelegatedAgentInWorktree({ id: "worktree-child", status: "idle" });
    workspace.hasProviderSubagent({
      parentAgentId: "worktree-child",
      status: "running",
      updatedAt: "2026-03-01T12:01:00.000Z",
    });

    await expect(workspace.workspaceStatuses()).resolves.toEqual({
      "workspace-1": "done",
      "workspace-worktree": "running",
    });
  });

  test("running provider subagent contributes running to its parent workspace", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasRootAgent({ id: "parent-agent", status: "idle" });
    workspace.hasProviderSubagent({
      parentAgentId: "parent-agent",
      status: "running",
      updatedAt: "2026-03-01T12:01:00.000Z",
    });

    await expect(workspace.workspaceDescriptor()).resolves.toMatchObject({
      status: "running",
      statusEnteredAt: "2026-03-01T12:01:00.000Z",
    });
  });

  test("running cross-workspace subagent contributes to its own workspace", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasWorktreeWorkspace();
    workspace.hasRootAgent({ id: "parent-agent", status: "idle" });
    workspace.hasDelegatedAgentInWorktree({ id: "child-agent", status: "running" });

    await expect(workspace.workspaceStatuses()).resolves.toEqual({
      "workspace-1": "done",
      "workspace-worktree": "running",
    });
  });

  test("cross-workspace subagent contributes its full status bucket to its own workspace", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasWorktreeWorkspace();
    workspace.hasRootAgent({ id: "parent-agent", status: "idle" });
    workspace.hasDelegatedAgentInWorktree({
      id: "child-agent",
      status: "idle",
      pendingPermissionCount: 1,
    });

    await expect(workspace.workspaceStatuses()).resolves.toEqual({
      "workspace-1": "done",
      "workspace-worktree": "needs_input",
    });
  });

  test("running detached child contributes running to its own workspace", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasWorktreeWorkspace();
    workspace.hasRootAgent({ id: "parent-agent", status: "idle" });
    workspace.hasDetachedAgentInWorktree({ id: "child-agent", status: "running" });

    await expect(workspace.workspaceStatuses()).resolves.toEqual({
      "workspace-1": "done",
      "workspace-worktree": "running",
    });
  });

  test("working terminal contributes running status, beating done", async () => {
    const workspace = new WorkspaceStatus();
    const changedAt = new Date(NOW).getTime();

    workspace.hasWorkingTerminal(changedAt);

    await expect(workspace.workspaceStatus()).resolves.toBe("running");
  });

  test("working terminal in a subdirectory contributes to the parent workspace", async () => {
    const workspace = new WorkspaceStatus();
    const changedAt = new Date(NOW).getTime();

    workspace.hasWorkingTerminalInSubdirectory(changedAt);

    await expect(workspace.workspaceStatus()).resolves.toBe("running");
  });

  test("finished terminal contributes attention to workspace status", async () => {
    const workspace = new WorkspaceStatus();
    const changedAt = new Date(NOW).getTime();

    workspace.hasFinishedTerminal(changedAt);

    await expect(workspace.workspaceStatus()).resolves.toBe("attention");
  });

  test("idle terminal contributes nothing to workspace status", async () => {
    const workspace = new WorkspaceStatus();
    const changedAt = new Date(NOW).getTime();

    workspace.hasIdleTerminal(changedAt);

    await expect(workspace.workspaceStatus()).resolves.toBe("done");
  });

  test("unknown terminal contributes nothing to workspace status", async () => {
    const workspace = new WorkspaceStatus();

    workspace.hasUnknownTerminal();

    await expect(workspace.workspaceStatus()).resolves.toBe("done");
  });

  test("working terminal does not override a higher-priority needs_input agent", async () => {
    const workspace = new WorkspaceStatus();
    const changedAt = new Date(NOW).getTime();

    workspace.hasRootAgent({ id: "agent-needs-input", status: "idle", pendingPermissionCount: 1 });
    workspace.hasWorkingTerminal(changedAt);

    await expect(workspace.workspaceStatus()).resolves.toBe("needs_input");
  });

  test("working terminal statusEnteredAt uses terminal changedAt", async () => {
    const workspace = new WorkspaceStatus();
    const changedAt = new Date("2026-05-01T10:00:00.000Z").getTime();

    workspace.hasWorkingTerminal(changedAt);

    const descriptor = await workspace.workspaceDescriptor();
    expect(descriptor.status).toBe("running");
    expect(descriptor.statusEnteredAt).toBe("2026-05-01T10:00:00.000Z");
  });

  test("statusEnteredAt picks the newest between agent updatedAt and terminal changedAt", async () => {
    const workspace = new WorkspaceStatus();
    // The createAgent helper uses NOW for updatedAt; use a terminal timestamp
    // that is newer to confirm it wins.
    const terminalChangedAt = new Date("2027-01-01T00:00:00.000Z").getTime();

    workspace.hasRootAgent({ id: "running-agent", status: "running" });
    workspace.hasWorkingTerminal(terminalChangedAt);

    const descriptor = await workspace.workspaceDescriptor();
    expect(descriptor.status).toBe("running");
    // terminal timestamp (2027) is newer than agent updatedAt (NOW = 2026-03-01)
    expect(descriptor.statusEnteredAt).toBe("2027-01-01T00:00:00.000Z");
  });
});

describe("WorkspaceDirectory status history", () => {
  test("a workspace comes back from archive with no status history from before", async () => {
    const workspace = new WorkspaceStatus();
    workspace.hasRootAgent({ id: "running-agent", status: "running" });
    expect((await workspace.workspaceDescriptor()).status).toBe("running");

    workspace.archiveWorkspace();
    workspace.removeAgents();
    expect(await workspace.workspaceStatuses()).toEqual({});
    workspace.unarchiveWorkspace();

    const fresh = await new WorkspaceStatus().workspaceDescriptor();
    const restored = await workspace.workspaceDescriptor();
    expect(restored.status).toBe("done");
    expect(restored.statusEnteredAt).toBe(fresh.statusEnteredAt);
  });
});

describe("WorkspaceDirectory empty projects", () => {
  test("scoped updates keep workspaces with missing or absent projects", async () => {
    const workspaces = ["missing", "missing", null].map((projectId, index) =>
      createPersistedWorkspaceRecord({
        workspaceId: String(index),
        projectId,
        cwd: "/workspace/" + index,
        kind: "directory",
        displayName: String(index),
        createdAt: NOW,
        updatedAt: NOW,
      }),
    );
    const reads: string[] = [];
    const directory = makeDirectory({ projects: [], workspaces, reads });
    const result = await directory.buildDescriptorMap({
      workspaceIds: ["0", "1", "2"],
      includeGitData: false,
    });
    expect([...result.values()].map((item) => item.projectId)).toEqual([
      "missing",
      "missing",
      null,
    ]);
    expect(reads).toEqual(["missing"]);
  });

  function makeDirectory(input: {
    reads?: string[];
    projects: PersistedProjectRecord[];
    workspaces: PersistedWorkspaceRecord[];
  }): WorkspaceDirectory {
    return new WorkspaceDirectory({
      getArchivingAt: () => null,
      logger: createTestLogger(),
      projectRegistry: projectRegistry(input.projects, input.reads),
      workspaceRegistry: {
        listActive: async () => input.workspaces.filter((w) => !w.archivedAt),
        get: async (id) => input.workspaces.find((w) => w.workspaceId === id) ?? null,
      },
      listAgentPayloads: async () => [],
      archivedAgentUpdates: async () => [],
      workspaceLastUserMessageTimes: async () => new Map(),
      listProviderSubagentActivity: async () => [],
      listTerminalActivityContributions: async () => [],
      isProviderVisibleToClient: () => true,
      resolveWorkspaceName: (workspace) => resolveWorkspaceDisplayName(workspace),
      buildWorkspaceDescriptor: async ({ workspace }) => ({
        id: workspace.workspaceId,
        projectId: workspace.projectId,
        projectDisplayName: "project",
        projectCustomName: null,
        projectRootPath: "/workspace/project",
        workspaceDirectory: workspace.cwd,
        projectKind: "non_git",
        workspaceKind: workspace.kind,
        background: workspace.background,
        name: workspace.displayName,
        ...(workspace.internal ? { background: true } : {}),
        archivingAt: null,
        status: "done",
        activityAt: null,
        diffStat: null,
        gitRuntime: null,
        githubRuntime: null,
      }),
    });
  }

  function project(input: Partial<PersistedProjectRecord> & { projectId: string }) {
    return {
      rootPath: `/workspace/${input.projectId}`,
      kind: "non_git",
      displayName: input.projectId,
      customName: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      pinnedAt: null,
      ...input,
    } satisfies PersistedProjectRecord;
  }

  test("surfaces a project with no active workspaces through the compatibility projection", async () => {
    const directory = makeDirectory({
      projects: [project({ projectId: "empty", customName: "Renamed" })],
      workspaces: [],
    });

    const result = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r1",
    });

    expect(result.entries).toEqual([]);
    expect(result.emptyProjects).toEqual([
      {
        projectId: "empty",
        projectDisplayName: "Renamed",
        projectCustomName: "Renamed",
        projectCustomIconRevision: null,
        projectRootPath: "/workspace/empty",
        projectKind: "non_git",
      },
    ]);
  });

  test("excludes projects that still have an active workspace", async () => {
    const directory = makeDirectory({
      projects: [project({ projectId: "with-ws" }), project({ projectId: "empty" })],
      workspaces: [
        {
          workspaceId: "ws-1",
          projectId: "with-ws",
          cwd: "/workspace/with-ws",
          kind: "directory",
          displayName: "main",
          createdAt: NOW,
          updatedAt: NOW,
          archivedAt: null,
        },
      ],
    });

    const result = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r1",
    });

    expect(result.emptyProjects.map((p) => p.projectId)).toEqual(["empty"]);
  });

  test("hides background workspaces and counts their project as empty unless includeBackground", async () => {
    const directory = makeDirectory({
      projects: [project({ projectId: "hidden-only" })],
      workspaces: [
        {
          workspaceId: "ws-internal",
          projectId: "hidden-only",
          cwd: "/workspace/hidden-only",
          kind: "directory",
          displayName: "helper",
          createdAt: NOW,
          updatedAt: NOW,
          archivedAt: null,
          background: true,
        },
      ],
    });

    const hidden = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r1",
      filter: { query: "helper" },
    });
    expect(hidden.entries).toEqual([]);
    expect(hidden.emptyProjects.map((p) => p.projectId)).toEqual(["hidden-only"]);

    const shown = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r2",
      filter: { includeBackground: true },
    });
    expect(shown.entries.map((entry) => entry.id)).toEqual(["ws-internal"]);
    expect(shown.emptyProjects).toEqual([]);
  });

  test("pre-filters active persisted records before building descriptors on single-id, projectId, and default listings", async () => {
    const builtWorkspaceIds: string[] = [];
    const agentQueryWorkspaceIds: Array<string[] | undefined> = [];
    const promptQueryWorkspaceIds: Array<string[] | undefined> = [];
    const projects = [
      project({ projectId: "prj_alpha" }),
      project({ projectId: "prj_beta" }),
      project({ projectId: "prj_empty" }),
    ];
    const workspaces: PersistedWorkspaceRecord[] = [
      createPersistedWorkspaceRecord({
        workspaceId: "wks_alpha_1",
        projectId: "prj_alpha",
        cwd: "/workspace/alpha-1",
        kind: "local_checkout",
        displayName: "main",
        title: "Payments API",
        createdAt: NOW,
        updatedAt: NOW,
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_alpha_bg",
        projectId: "prj_alpha",
        cwd: "/workspace/alpha-bg",
        kind: "directory",
        displayName: "helper-bg",
        createdAt: NOW,
        updatedAt: NOW,
        background: true,
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_alpha_bg_sub",
        projectId: "prj_alpha",
        cwd: "/workspace/alpha-bg-sub",
        kind: "directory",
        displayName: "helper-bg-sub",
        createdAt: NOW,
        updatedAt: NOW,
        background: true,
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_beta_1",
        projectId: "prj_beta",
        cwd: "/workspace/beta-1",
        kind: "local_checkout",
        displayName: "feature/search",
        createdAt: NOW,
        updatedAt: NOW,
      }),
    ];

    const directory = new WorkspaceDirectory({
      getArchivingAt: () => null,
      logger: createTestLogger(),
      projectRegistry: projectRegistry(projects),
      workspaceRegistry: {
        listActive: async () => workspaces.filter((w) => !w.archivedAt),
        get: async (id) => workspaces.find((w) => w.workspaceId === id) ?? null,
      },
      listAgentPayloads: async (workspaceIds) => {
        agentQueryWorkspaceIds.push(workspaceIds ? Array.from(workspaceIds) : undefined);
        return [];
      },
      archivedAgentUpdates: async () => [],
      workspaceLastUserMessageTimes: async (workspaceIds) => {
        promptQueryWorkspaceIds.push(workspaceIds ? Array.from(workspaceIds) : undefined);
        return new Map();
      },
      listProviderSubagentActivity: async () => [],
      listTerminalActivityContributions: async () => [],
      isProviderVisibleToClient: () => true,
      resolveWorkspaceName: (workspace) => resolveWorkspaceDisplayName(workspace),
      buildWorkspaceDescriptor: async ({ workspace }) => {
        builtWorkspaceIds.push(workspace.workspaceId);
        return {
          id: workspace.workspaceId,
          projectId: workspace.projectId,
          projectDisplayName: workspace.projectId,
          projectCustomName: null,
          projectRootPath: `/workspace/${workspace.projectId}`,
          workspaceDirectory: workspace.cwd,
          projectKind: "git",
          workspaceKind: workspace.kind,
          background: workspace.background,
          name: resolveWorkspaceDisplayName(workspace),
          archivingAt: null,
          status: "done",
          activityAt: null,
          diffStat: null,
          gitRuntime: null,
          githubRuntime: null,
        };
      },
    });

    // 1. Single-ID lookup (with includeBackground): builds ONLY the matching workspace.
    builtWorkspaceIds.length = 0;
    agentQueryWorkspaceIds.length = 0;
    promptQueryWorkspaceIds.length = 0;
    const single = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-single",
      filter: { query: "wks_beta_1", includeBackground: true },
    });
    expect(single.entries.map((e) => e.id)).toEqual(["wks_beta_1"]);
    expect(builtWorkspaceIds).toEqual(["wks_beta_1"]);
    expect(agentQueryWorkspaceIds).toEqual([["wks_beta_1"]]);
    expect(promptQueryWorkspaceIds).toEqual([["wks_beta_1"]]);

    // 2. Exact background workspace ID lookup without includeBackground:
    // builds ONLY that exact background workspace (excludes wks_alpha_bg_sub).
    builtWorkspaceIds.length = 0;
    const exactBg = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-exact-bg",
      filter: { query: "wks_alpha_bg" },
    });
    expect(exactBg.entries.map((e) => e.id)).toEqual(["wks_alpha_bg"]);
    expect(builtWorkspaceIds).toEqual(["wks_alpha_bg"]);

    // 3. projectId filter: builds ONLY visible workspaces in that project and scopes emptyProjects.
    builtWorkspaceIds.length = 0;
    const byProject = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-project",
      filter: { projectId: "prj_alpha" },
    });
    expect(byProject.entries.map((e) => e.id)).toEqual(["wks_alpha_1"]);
    expect(builtWorkspaceIds).toEqual(["wks_alpha_1"]);
    expect(byProject.emptyProjects).toEqual([]);

    // 4. Default listing (no includeBackground): skips building hidden background workspaces.
    builtWorkspaceIds.length = 0;
    const visibleOnly = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-default",
    });
    expect(visibleOnly.entries.map((e) => e.id).sort()).toEqual(["wks_alpha_1", "wks_beta_1"]);
    expect(builtWorkspaceIds.sort()).toEqual(["wks_alpha_1", "wks_beta_1"]);
    expect(visibleOnly.emptyProjects.map((p) => p.projectId)).toEqual(["prj_empty"]);

    // 5. Substring search by title, displayName, and projectId (case-insensitive, trimmed).
    builtWorkspaceIds.length = 0;
    const byTitle = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-title",
      filter: { query: "  PAYMENTS  " },
    });
    expect(byTitle.entries.map((e) => e.id)).toEqual(["wks_alpha_1"]);
    expect(builtWorkspaceIds).toEqual(["wks_alpha_1"]);

    builtWorkspaceIds.length = 0;
    const byProjectIdQuery = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-prj-query",
      filter: { query: "BETA" },
    });
    expect(byProjectIdQuery.entries.map((e) => e.id)).toEqual(["wks_beta_1"]);
    expect(builtWorkspaceIds).toEqual(["wks_beta_1"]);

    // 6. Unmatched query builds zero descriptors.
    builtWorkspaceIds.length = 0;
    const none = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-none",
      filter: { query: "wks_does_not_exist" },
    });
    expect(none.entries).toEqual([]);
    expect(builtWorkspaceIds).toEqual([]);

    // 7. Pagination & sorting remain intact across pre-filtered results.
    const page1 = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-page-1",
      sort: [{ key: "name", direction: "asc" }],
      page: { limit: 1 },
    });
    expect(page1.entries.map((e) => e.id)).toEqual(["wks_beta_1"]);
    expect(page1.pageInfo.hasMore).toBe(true);
    expect(page1.emptyProjects.map((p) => p.projectId)).toEqual(["prj_empty"]);

    const page2 = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "r-page-2",
      sort: [{ key: "name", direction: "asc" }],
      page: { limit: 1, cursor: page1.pageInfo.nextCursor! },
    });
    expect(page2.entries.map((e) => e.id)).toEqual(["wks_alpha_1"]);
    expect(page2.pageInfo.hasMore).toBe(false);
    expect(page2.emptyProjects).toEqual([]);
  });
});

test("Git observation targets exclude archived records without hydrating app descriptors", async () => {
  const workspace = (
    id: string,
    projectId: string,
    archivedAt: string | null = null,
  ): PersistedWorkspaceRecord => ({
    workspaceId: id,
    projectId,
    cwd: `/workspace/${id}`,
    kind: "local_checkout",
    displayName: id,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt,
  });
  const project = (id: string, archivedAt: string | null = null): PersistedProjectRecord => ({
    projectId: id,
    rootPath: `/workspace/${id}`,
    kind: "git",
    displayName: id,
    customName: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt,
  });
  const unexpectedHydration = async (): Promise<never> => {
    throw new Error("Watcher reconciliation hydrated app data");
  };
  const directory = new WorkspaceDirectory({
    getArchivingAt: () => null,
    logger: createTestLogger(),
    projectRegistry: projectRegistry([project("active"), project("archived", NOW)]),
    workspaceRegistry: {
      get: async () => null,
      listActive: async () => [
        workspace("observed", "active"),
        workspace("hidden-project", "archived"),
      ],
    },
    listAgentPayloads: unexpectedHydration,
    archivedAgentUpdates: async () => [],
    workspaceLastUserMessageTimes: unexpectedHydration,
    listProviderSubagentActivity: unexpectedHydration,
    listTerminalActivityContributions: unexpectedHydration,
    resolveWorkspaceName: (w) => resolveWorkspaceDisplayName(w),
    buildWorkspaceDescriptor: unexpectedHydration,
    isProviderVisibleToClient: () => true,
  });
  expect(await directory.listObservationTargets()).toEqual([
    {
      id: "observed",
      workspaceDirectory: "/workspace/observed",
      workspaceKind: "local_checkout",
      background: false,
      pinnedAt: null,
      createdAt: NOW,
      updatedAt: NOW,
    },
  ]);
});

test("listObservationTargets orders non-background, pinned, and most recently updated workspaces first without hydrating app data", async () => {
  const workspace = (
    id: string,
    overrides: Partial<PersistedWorkspaceRecord> = {},
  ): PersistedWorkspaceRecord => ({
    workspaceId: id,
    projectId: "active",
    cwd: `/workspace/${id}`,
    kind: "worktree",
    title: null,
    branch: id,
    worktreeRoot: `/workspace/${id}`,
    baseBranch: "main",
    isPaseoOwnedWorktree: true,
    mainRepoRoot: "/workspace/active",
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    archivedAt: null,
    autoArchivedChangeRequestUrl: null,
    pinnedAt: null,
    metadata: {},
    background: false,
    ...overrides,
  });
  const project: PersistedProjectRecord = {
    projectId: "active",
    rootPath: "/workspace/active",
    kind: "git",
    displayName: "active",
    customName: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
  const unexpectedHydration = async (): Promise<never> => {
    throw new Error("Watcher reconciliation hydrated app data");
  };
  const directory = new WorkspaceDirectory({
    getArchivingAt: () => null,
    logger: createTestLogger(),
    projectRegistry: projectRegistry([project]),
    workspaceRegistry: {
      get: async () => null,
      // Registry order is oldest-first creation order.
      listActive: async () => [
        workspace("oldest", {
          createdAt: "2026-08-01T00:00:00.000Z",
          updatedAt: "2026-08-01T00:00:00.000Z",
        }),
        workspace("bg-newest-pinned", {
          background: true,
          pinnedAt: "2026-12-07T00:00:00.000Z",
          createdAt: "2026-12-07T00:00:00.000Z",
          updatedAt: "2026-12-07T00:00:00.000Z",
        }),
        workspace("pinned-older", {
          pinnedAt: "2026-09-01T00:00:00.000Z",
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-01T00:00:00.000Z",
        }),
        workspace("middle", {
          createdAt: "2026-10-01T00:00:00.000Z",
          updatedAt: "2026-10-01T00:00:00.000Z",
        }),
        workspace("newest", {
          createdAt: "2026-12-06T00:00:00.000Z",
          updatedAt: "2026-12-06T00:00:00.000Z",
        }),
      ],
    },
    listAgentPayloads: unexpectedHydration,
    archivedAgentUpdates: async () => [],
    workspaceLastUserMessageTimes: unexpectedHydration,
    listProviderSubagentActivity: unexpectedHydration,
    listTerminalActivityContributions: unexpectedHydration,
    resolveWorkspaceName: (w) => resolveWorkspaceDisplayName(w),
    buildWorkspaceDescriptor: unexpectedHydration,
    isProviderVisibleToClient: () => true,
  });

  expect((await directory.listObservationTargets()).map((target) => target.id)).toEqual([
    "pinned-older",
    "newest",
    "middle",
    "oldest",
    "bg-newest-pinned",
  ]);
});

test("workspace sort times retain the latest human prompt after its agent is archived", async () => {
  const scenario = new WorkspaceStatus();
  scenario.hasRootAgent({
    id: "older",
    status: "idle",
    lastUserMessageAt: "2026-03-03T12:00:00.000Z",
  });
  scenario.hasRootAgent({
    id: "archived",
    status: "idle",
    lastUserMessageAt: "2026-03-04T12:00:00.000Z",
    archivedAt: "2026-03-05T12:00:00.000Z",
  });
  scenario.hasRootAgent({ id: "output-only", status: "running" });
  expect(await scenario.workspaceDescriptor()).toMatchObject({
    createdAt: NOW,
    lastUserMessageAt: "2026-03-04T12:00:00.000Z",
    status: "running",
  });
});

test("prompt recency reads archived records without projecting agents or exposing internal prompts", async () => {
  const home = await mkdtemp(join(tmpdir(), "workspace-prompt-times-"));
  const storage = new AgentStorage(home, createTestLogger());
  try {
    const base = {
      provider: "unavailable",
      cwd: home,
      workspaceId: "w",
      createdAt: NOW,
      updatedAt: NOW,
      labels: {},
      lastStatus: "closed" as const,
    };
    await storage.upsert({
      ...base,
      id: "archived",
      archivedAt: NOW,
      lastUserMessageAt: "2026-03-04T00:00:00.000Z",
    });
    await storage.upsert({
      ...base,
      id: "internal",
      internal: true,
      lastUserMessageAt: "2026-03-05T00:00:00.000Z",
    });
    await storage.upsert({ ...base, id: "output", lastActivityAt: "2026-03-06T00:00:00.000Z" });
    await storage.upsert({ ...base, id: "live", lastUserMessageAt: "2026-03-09T00:00:00.000Z" });
    const unexpectedProjection = (): never => {
      throw new Error("Prompt sorting projected an agent payload");
    };
    const directory = new AgentDirectory({
      storage,
      manager: {
        listAgents: () => [
          {
            id: "live",
            workspaceId: "w",
            lastUserMessageAt: new Date("2026-03-02T00:00:00.000Z"),
          } as ManagedAgent,
        ],
        listBusyAgentIds: () => [],
      },
      workspaces: {
        get: async () => null,
        listMetadataByIds: async () => new Map(),
        listWorkspaceIdsByFilter: async () => [],
      },
      projectLive: unexpectedProjection,
      projectStored: unexpectedProjection,
      isProviderVisible: () => false,
      registeredProviders: () => [],
    });
    expect(await directory.workspaceLastUserMessageTimes()).toEqual(
      new Map([["w", "2026-03-04T00:00:00.000Z"]]),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("scoped descriptor builds allocate independently of archived history", async () => {
  const home = await mkdtemp(join(tmpdir(), "descriptor-history-"));
  try {
    const logger = createTestLogger();
    const agentsPath = join(home, "agents");
    await mkdir(agentsPath);
    const records = Array.from({ length: 10001 }, (_, i) =>
      createPersistedWorkspaceRecord({
        workspaceId: `w${i}`,
        projectId: "p",
        cwd: home,
        kind: "directory",
        displayName: "workspace",
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: i ? NOW : null,
      }),
    );
    await mkdir(join(home, "projects"));
    await writeFile(join(home, "projects", "workspaces.json"), JSON.stringify(records));
    for (let offset = 0; offset < 10000; offset += 100)
      await Promise.all(
        Array.from({ length: 100 }, (_, i) => {
          const id = `a${offset + i}`;
          return writeFile(
            join(agentsPath, `${id}.json`),
            JSON.stringify({
              id,
              provider: "codex",
              cwd: home,
              workspaceId: "w1",
              createdAt: NOW,
              updatedAt: NOW,
              labels: {},
              archivedAt: NOW,
              lastUserMessageAt: NOW,
            }),
          );
        }),
      );
    const storage = new AgentStorage(agentsPath, logger);
    const registry = createTestWorkspaceRegistry({ paseoHome: home, logger });
    await storage.initialize();
    await storage.upsert({
      id: "parent",
      provider: "codex",
      cwd: home,
      workspaceId: "w2",
      createdAt: NOW,
      updatedAt: NOW,
    });
    await storage.upsert({
      id: "child",
      provider: "codex",
      cwd: home,
      workspaceId: "w0",
      createdAt: NOW,
      updatedAt: NOW,
      lastStatus: "running",
      labels: { "paseo.parent-agent-id": "parent" },
    });
    await registry.initialize();
    const agents = new AgentDirectory({
      storage,
      workspaces: registry,
      manager: { listAgents: () => [], listBusyAgentIds: () => [] },
      projectLive: async () => {
        throw new Error("Unexpected live projection");
      },
      projectStored: (record) => projectTestStoredAgent(record, { validProviders: ["codex"] }),
      isProviderVisible: () => true,
      registeredProviders: () => ["codex"],
    });
    const directory = new WorkspaceDirectory({
      getArchivingAt: () => null,
      logger,
      workspaceRegistry: registry,
      projectRegistry: projectRegistry([
        {
          projectId: "p",
          rootPath: home,
          kind: "non_git",
          displayName: "project",
          createdAt: NOW,
          updatedAt: NOW,
          archivedAt: null,
        },
      ]),
      listAgentPayloads: (workspaceIds) =>
        agents.list({ workspaceIds, includeBackground: true, includeAncestors: true }),
      archivedAgentUpdates: async () => [],
      workspaceLastUserMessageTimes: (workspaceIds) =>
        agents.workspaceLastUserMessageTimes(workspaceIds),
      listProviderSubagentActivity: async () => [],
      listTerminalActivityContributions: async () => [],
      isProviderVisibleToClient: () => true,
      resolveWorkspaceName: (workspace) => resolveWorkspaceDisplayName(workspace),
      buildWorkspaceDescriptor: async ({ workspace }) => ({
        id: workspace.workspaceId,
        projectId: "p",
        projectDisplayName: "project",
        projectRootPath: home,
        projectKind: "non_git",
        workspaceDirectory: home,
        workspaceKind: "directory",
        name: "workspace",
        status: "done",
        activityAt: null,
        diffStat: null,
        scripts: [],
        gitRuntime: null,
        githubRuntime: null,
      }),
    });
    const scoped = await directory.buildDescriptorMap({
      workspaceIds: new Set(["w0"]).values(),
      includeGitData: false,
    });
    expect(scoped.get("w0")?.status).toBe("running");
    const inspector = new InspectorSession();
    inspector.connect();
    let bytes = 0;
    try {
      await inspector.post("HeapProfiler.startSampling", {
        samplingInterval: 16384,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      for (let i = 0; i < 100; i++)
        await directory.buildDescriptorMap({
          workspaceIds: new Set(["w0"]).values(),
          includeGitData: false,
        });
      const { profile } = await inspector.post("HeapProfiler.stopSampling");
      function sum(node: HeapProfiler.SamplingHeapProfileNode): number {
        return node.selfSize + node.children.reduce((total, child) => total + sum(child), 0);
      }
      bytes = sum(profile.head);
    } finally {
      inspector.disconnect();
    }
    expect(bytes).toBeLessThan(8 * 1024 * 1024);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 30000);

describe("WorkspaceDirectory.queryWorkspaces and getWorkspace", () => {
  function makeQueryWorkspaceHarness(input: {
    projects: PersistedProjectRecord[];
    workspaces: PersistedWorkspaceRecord[];
    agents?: AgentSnapshotPayload[];
    lastUserMessageTimes?: ReadonlyMap<string, string>;
    liveBranchByWorkspaceId?: ReadonlyMap<string, string>;
    onBuildDescriptor?: (workspaceId: string) => void;
    onListActive?: () => void;
    onListAgents?: (workspaceIds: string[] | undefined) => void;
  }) {
    const directory = new WorkspaceDirectory({
      getArchivingAt: () => null,
      logger: createTestLogger(),
      projectRegistry: projectRegistry(input.projects),
      workspaceRegistry: {
        listActive: async () => {
          input.onListActive?.();
          return input.workspaces.filter((w) => !w.archivedAt);
        },
        get: async (id) => input.workspaces.find((w) => w.workspaceId === id) ?? null,
      },
      listAgentPayloads: async (workspaceIds) => {
        input.onListAgents?.(workspaceIds ? Array.from(workspaceIds) : undefined);
        const allowed = workspaceIds ? new Set(workspaceIds) : null;
        return (input.agents ?? []).filter(
          (agent) => !allowed || (agent.workspaceId != null && allowed.has(agent.workspaceId)),
        );
      },
      archivedAgentUpdates: async () => [],
      workspaceLastUserMessageTimes: async (workspaceIds) => {
        const result = new Map<string, string>();
        const allowed = workspaceIds ? new Set(workspaceIds) : null;
        for (const [wsId, at] of input.lastUserMessageTimes ?? []) {
          if (!allowed || allowed.has(wsId)) result.set(wsId, at);
        }
        return result;
      },
      listProviderSubagentActivity: async () => [],
      listTerminalActivityContributions: async () => [],
      isProviderVisibleToClient: () => true,
      resolveWorkspaceName: (workspace) =>
        workspace.title ??
        input.liveBranchByWorkspaceId?.get(workspace.workspaceId) ??
        resolveWorkspaceDisplayName(workspace),
      resolveWorkspaceBranch: (workspace) =>
        input.liveBranchByWorkspaceId?.get(workspace.workspaceId) ?? workspace.branch ?? null,
      buildWorkspaceDescriptor: async ({ workspace, projectRecord }) => {
        input.onBuildDescriptor?.(workspace.workspaceId);
        return {
          id: workspace.workspaceId,
          projectId: workspace.projectId,
          projectDisplayName:
            projectRecord?.customName ?? projectRecord?.displayName ?? workspace.projectId,
          projectCustomName: projectRecord?.customName ?? null,
          projectRootPath: projectRecord?.rootPath ?? workspace.cwd,
          workspaceDirectory: workspace.cwd,
          projectKind: "git",
          workspaceKind: workspace.kind,
          background: workspace.background,
          name:
            workspace.title ??
            input.liveBranchByWorkspaceId?.get(workspace.workspaceId) ??
            resolveWorkspaceDisplayName(workspace),
          title: workspace.title,
          branch:
            input.liveBranchByWorkspaceId?.get(workspace.workspaceId) ?? workspace.branch ?? null,
          baseBranch: workspace.baseBranch ?? null,
          labels: workspace.labels,
          metadata: workspace.metadata,
          archivingAt: null,
          status: "done",
          activityAt: null,
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
          diffStat: null,
          scripts: [],
          gitRuntime: null,
          githubRuntime: null,
        };
      },
    });
    return directory;
  }

  const prjAlpha: PersistedProjectRecord = {
    projectId: "prj_alpha",
    rootPath: "/repo/alpha",
    kind: "git",
    displayName: "Alpha Core",
    customName: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
  const prjBeta: PersistedProjectRecord = {
    projectId: "prj_beta",
    rootPath: "/repo/beta",
    kind: "git",
    displayName: "Billing Service",
    customName: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };

  test("ranks matches by match class then recency and slices before hydrating descriptors", async () => {
    const builtIds: string[] = [];
    const agentQueryIds: Array<string[] | undefined> = [];
    const workspaces = [
      createPersistedWorkspaceRecord({
        workspaceId: "wks_scattered",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/wt-1",
        kind: "worktree",
        displayName: "billing",
        title: "b-i-l-l-i-n-g-notes",
        // Wait: make sure no field contains "billing" as a substring — only scattered subsequence "b...i...l...l"
        branch: "chore/blg-x",
        createdAt: "2026-06-05T10:00:00.000Z",
        updatedAt: "2026-06-05T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_inside_newer",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/wt-2",
        kind: "worktree",
        displayName: "unbilled-usage",
        branch: "feat/unbilled-usage",
        createdAt: "2026-06-04T10:00:00.000Z",
        updatedAt: "2026-06-04T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_word_older",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/wt-3",
        kind: "worktree",
        displayName: "bill-fix",
        branch: "fix/bill-retry",
        createdAt: "2026-06-01T10:00:00.000Z",
        updatedAt: "2026-06-01T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_word_newer_prompt",
        projectId: prjBeta.projectId,
        cwd: "/repo/beta/wt-4",
        kind: "worktree",
        displayName: "invoices",
        title: "Invoices",
        branch: "feat/invoices",
        createdAt: "2026-06-02T10:00:00.000Z",
        updatedAt: "2026-06-02T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_unrelated",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/wt-5",
        kind: "worktree",
        displayName: "terminal",
        createdAt: "2026-06-06T10:00:00.000Z",
        updatedAt: "2026-06-06T10:00:00.000Z",
      }),
    ];
    // Give wks_scattered an actual scattered match on displayName ("b...i...l...l") without word/substring match:
    workspaces[0] = {
      ...workspaces[0],
      displayName: "bxixlxl",
      title: null,
      branch: "chore/other",
    };

    const directory = makeQueryWorkspaceHarness({
      projects: [prjAlpha, prjBeta],
      workspaces,
      lastUserMessageTimes: new Map([["wks_word_newer_prompt", "2026-06-05T12:00:00.000Z"]]),
      onBuildDescriptor: (id) => builtIds.push(id),
      onListAgents: (ids) => agentQueryIds.push(ids),
    });

    const page = await directory.queryWorkspaces({ query: "bill", limit: 2 });
    expect(page.totalCount).toBe(4);
    expect(page.hasMore).toBe(true);
    // Word matches first (wks_word_newer_prompt via projectDisplayName "Billing Service" + newer prompt,
    // then wks_word_older via "bill-fix"), before inside-word ("unbilled-usage") and scattered ("bxixlxl").
    expect(page.workspaces.map((w) => w.id)).toEqual(["wks_word_newer_prompt", "wks_word_older"]);
    expect(builtIds).toEqual(["wks_word_newer_prompt", "wks_word_older"]);
    expect(agentQueryIds).toEqual([["wks_word_newer_prompt", "wks_word_older"]]);
  });

  test("matches across title, live branch, labels, metadata.issues, and cwd", async () => {
    const home = homedir();
    const workspaces = [
      createPersistedWorkspaceRecord({
        workspaceId: "wks_meta",
        projectId: prjAlpha.projectId,
        cwd: join(home, "dev", "paseo", "wt-meta"),
        kind: "worktree",
        displayName: "wt-meta",
        title: "Auth Cleanup",
        labels: ["security", "p0"],
        metadata: { issues: ["#412", "https://github.com/org/repo/issues/412"] },
        createdAt: "2026-06-01T10:00:00.000Z",
        updatedAt: "2026-06-01T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_live_branch",
        projectId: prjAlpha.projectId,
        cwd: join(home, "dev", "paseo-other"),
        kind: "worktree",
        displayName: "persisted",
        title: "Titled Workspace",
        createdAt: "2026-06-02T10:00:00.000Z",
        updatedAt: "2026-06-02T10:00:00.000Z",
      }),
    ];

    const directory = makeQueryWorkspaceHarness({
      projects: [prjAlpha],
      workspaces,
      liveBranchByWorkspaceId: new Map([["wks_live_branch", "feat/live-branch-match"]]),
    });

    // Metadata issue match
    expect(
      (await directory.queryWorkspaces({ query: "#412" })).workspaces.map((w) => w.id),
    ).toEqual(["wks_meta"]);
    // Label match
    expect(
      (await directory.queryWorkspaces({ query: "security" })).workspaces.map((w) => w.id),
    ).toEqual(["wks_meta"]);
    // Live branch match even when title is set
    expect(
      (await directory.queryWorkspaces({ query: "live-branch-match" })).workspaces.map((w) => w.id),
    ).toEqual(["wks_live_branch"]);
    // Normalized cwd match expanding ~/ while avoiding sibling prefix match (paseo vs paseo-other)
    expect(
      (await directory.queryWorkspaces({ cwd: "~/dev/paseo" })).workspaces.map((w) => w.id),
    ).toEqual(["wks_meta"]);
    // fetch_workspaces_request also honors filter.cwd and populates pageInfo.totalCount
    const rpc = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "req-cwd",
      filter: { cwd: "~/dev/paseo/" },
      page: { limit: 10 },
    });
    expect(rpc.entries.map((e) => e.id)).toEqual(["wks_meta"]);
    expect(rpc.pageInfo.totalCount).toBe(1);
    expect(rpc.pageInfo.hasMore).toBe(false);
  });

  test.runIf(process.platform === "win32")(
    "expands ~\\ backslash home prefix in Windows workspace cwd filters",
    async () => {
      const home = homedir();
      const directory = makeQueryWorkspaceHarness({
        projects: [prjAlpha],
        workspaces: [
          createPersistedWorkspaceRecord({
            workspaceId: "wks_win_meta",
            projectId: prjAlpha.projectId,
            cwd: join(home, "dev", "paseo", "wt-meta"),
            kind: "worktree",
            displayName: "wt-meta",
            createdAt: "2026-06-01T10:00:00.000Z",
            updatedAt: "2026-06-01T10:00:00.000Z",
          }),
          createPersistedWorkspaceRecord({
            workspaceId: "wks_win_other",
            projectId: prjAlpha.projectId,
            cwd: join(home, "dev", "paseo-other"),
            kind: "worktree",
            displayName: "other",
            createdAt: "2026-06-02T10:00:00.000Z",
            updatedAt: "2026-06-02T10:00:00.000Z",
          }),
        ],
      });

      const matched = await directory.queryWorkspaces({ cwd: "~\\dev\\paseo" });
      expect(matched.workspaces.map((w) => w.id)).toEqual(["wks_win_meta"]);
    },
  );

  test("listFetchEntries preserves query match-class order across cursor pages and hydrates only the requested page", async () => {
    const builtIds: string[] = [];
    const workspaces = [
      createPersistedWorkspaceRecord({
        workspaceId: "wks_older_word",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/relay",
        kind: "worktree",
        displayName: "relay",
        branch: "feat/relay",
        createdAt: "2026-06-01T10:00:00.000Z",
        updatedAt: "2026-06-01T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_newer_inside",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/unrelayed",
        kind: "worktree",
        displayName: "unrelayed",
        branch: "feat/unrelayed",
        createdAt: "2026-06-05T10:00:00.000Z",
        updatedAt: "2026-06-05T10:00:00.000Z",
      }),
    ];

    const directory = makeQueryWorkspaceHarness({
      projects: [prjAlpha],
      workspaces,
      onBuildDescriptor: (id) => builtIds.push(id),
    });

    const page1 = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "req-ws-page-1",
      filter: { query: "relay" },
      page: { limit: 1 },
    });
    expect(page1.entries.map((e) => e.id)).toEqual(["wks_older_word"]);
    expect(page1.pageInfo.totalCount).toBe(2);
    expect(page1.pageInfo.hasMore).toBe(true);
    expect(page1.pageInfo.nextCursor).toBeTypeOf("string");
    expect(builtIds).toEqual(["wks_older_word"]);

    builtIds.length = 0;
    const page2 = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "req-ws-page-2",
      filter: { query: "relay" },
      page: { limit: 1, cursor: page1.pageInfo.nextCursor! },
    });
    expect(page2.entries.map((e) => e.id)).toEqual(["wks_newer_inside"]);
    expect(page2.pageInfo.totalCount).toBe(2);
    expect(page2.pageInfo.hasMore).toBe(false);
    expect(page2.pageInfo.nextCursor).toBeNull();
    expect(builtIds).toEqual(["wks_newer_inside"]);
  });

  test("getWorkspace hydrates only the requested workspace and returns null when missing or archived", async () => {
    const builtIds: string[] = [];
    let listActiveCalls = 0;
    const workspaces = [
      createPersistedWorkspaceRecord({
        workspaceId: "wks_active",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha",
        kind: "local_checkout",
        displayName: "main",
        background: true,
        metadata: { issues: ["#99"] },
        createdAt: NOW,
        updatedAt: NOW,
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_archived",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/old",
        kind: "worktree",
        displayName: "old",
        createdAt: NOW,
        updatedAt: NOW,
        archivedAt: NOW,
      }),
    ];

    const directory = makeQueryWorkspaceHarness({
      projects: [prjAlpha],
      workspaces,
      onBuildDescriptor: (id) => builtIds.push(id),
      onListActive: () => {
        listActiveCalls += 1;
      },
    });

    const found = await directory.getWorkspace("wks_active");
    expect(found?.id).toBe("wks_active");
    expect(found?.metadata).toEqual({ issues: ["#99"] });
    expect(builtIds).toEqual(["wks_active"]);
    expect(listActiveCalls).toBe(0);

    expect(await directory.getWorkspace("wks_archived")).toBeNull();
    expect(await directory.getWorkspace("wks_missing")).toBeNull();
  });

  test("sorted fetch pages without status_priority slice before hydrating descriptors", async () => {
    const builtIds: string[] = [];
    const workspaces = [
      createPersistedWorkspaceRecord({
        workspaceId: "wks_oldest",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/oldest",
        kind: "worktree",
        displayName: "oldest",
        createdAt: "2026-06-01T10:00:00.000Z",
        updatedAt: "2026-06-01T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_middle",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/middle",
        kind: "worktree",
        displayName: "middle",
        createdAt: "2026-06-02T10:00:00.000Z",
        updatedAt: "2026-06-02T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_newest",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/newest",
        kind: "worktree",
        displayName: "newest",
        createdAt: "2026-06-03T10:00:00.000Z",
        updatedAt: "2026-06-03T10:00:00.000Z",
      }),
    ];

    const directory = makeQueryWorkspaceHarness({
      projects: [prjAlpha],
      workspaces,
      onBuildDescriptor: (id) => builtIds.push(id),
    });

    const page1 = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "req-sorted-p1",
      sort: [{ key: "activity_at", direction: "desc" }],
      page: { limit: 1 },
    });
    expect(page1.entries.map((e) => e.id)).toEqual(["wks_newest"]);
    expect(page1.pageInfo).toMatchObject({ hasMore: true, totalCount: 3 });
    expect(builtIds).toEqual(["wks_newest"]);

    builtIds.length = 0;
    const page2 = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "req-sorted-p2",
      sort: [{ key: "activity_at", direction: "desc" }],
      page: { limit: 1, cursor: page1.pageInfo.nextCursor! },
    });
    expect(page2.entries.map((e) => e.id)).toEqual(["wks_middle"]);
    expect(page2.pageInfo).toMatchObject({ hasMore: true, totalCount: 3 });
    expect(builtIds).toEqual(["wks_middle"]);
  });

  test("sorted fetch pages with status_priority slice before hydrating descriptors", async () => {
    const builtIds: string[] = [];
    const workspaces = [
      createPersistedWorkspaceRecord({
        workspaceId: "wks_done",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/done",
        kind: "worktree",
        displayName: "done-ws",
        createdAt: "2026-06-03T10:00:00.000Z",
        updatedAt: "2026-06-03T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_running",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/running",
        kind: "worktree",
        displayName: "running-ws",
        createdAt: "2026-06-01T10:00:00.000Z",
        updatedAt: "2026-06-01T10:00:00.000Z",
      }),
      createPersistedWorkspaceRecord({
        workspaceId: "wks_attention",
        projectId: prjAlpha.projectId,
        cwd: "/repo/alpha/attention",
        kind: "worktree",
        displayName: "attention-ws",
        createdAt: "2026-06-02T10:00:00.000Z",
        updatedAt: "2026-06-02T10:00:00.000Z",
      }),
    ];
    const baseAgent = {
      provider: "codex",
      createdAt: NOW,
      updatedAt: NOW,
    };
    const directory = makeQueryWorkspaceHarness({
      projects: [prjAlpha],
      workspaces,
      agents: [
        {
          ...baseAgent,
          id: "ag-run",
          cwd: "/repo/alpha/running",
          workspaceId: "wks_running",
          status: "running",
        } as AgentSnapshotPayload,
        {
          ...baseAgent,
          id: "ag-attn",
          cwd: "/repo/alpha/attention",
          workspaceId: "wks_attention",
          status: "idle",
          requiresAttention: true,
          attentionReason: "permission",
        } as AgentSnapshotPayload,
      ],
      onBuildDescriptor: (id) => builtIds.push(id),
    });

    const page1 = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "req-status-p1",
      sort: [{ key: "status_priority", direction: "asc" }],
      page: { limit: 1 },
    });
    expect(page1.entries.map((e) => e.id)).toEqual(["wks_attention"]);
    expect(page1.pageInfo).toMatchObject({ hasMore: true, totalCount: 3 });
    expect(builtIds).toEqual(["wks_attention"]);

    builtIds.length = 0;
    const page2 = await directory.listFetchEntries({
      type: "fetch_workspaces_request",
      requestId: "req-status-p2",
      sort: [{ key: "status_priority", direction: "asc" }],
      page: { limit: 1, cursor: page1.pageInfo.nextCursor! },
    });
    expect(page2.entries.map((e) => e.id)).toEqual(["wks_running"]);
    expect(page2.pageInfo).toMatchObject({ hasMore: true, totalCount: 3 });
    expect(builtIds).toEqual(["wks_running"]);
  });

  test("prepareWorkspaceFilter matches matchesWorkspaceFilterFields across query, cwd, project, and background filters", () => {
    const home = homedir();
    const rows = [
      {
        id: "wks_word",
        projectId: "prj_alpha",
        cwd: join(home, "dev", "paseo", "relay"),
        background: false,
        fields: ["relay-worker", "feat/relay", "alpha", "wks_word"],
      },
      {
        id: "wks_inside",
        projectId: "prj_alpha",
        cwd: join(home, "dev", "paseo", "sub", "unrelayed"),
        background: false,
        fields: ["unrelayed-job", "feat/unrelayed", "alpha", "wks_inside"],
      },
      {
        id: "wks_scattered",
        projectId: "prj_alpha",
        cwd: join(home, "dev", "paseo"),
        background: false,
        fields: ["r-e-l-a-y-x", "alpha", "wks_scattered"],
      },
      {
        id: "wks_bg_exact",
        projectId: "prj_alpha",
        cwd: join(home, "dev", "paseo", "bg"),
        background: true,
        fields: ["background-task", "wks_bg_exact"],
      },
      {
        id: "wks_sibling_cwd",
        projectId: "prj_alpha",
        cwd: join(home, "dev", "paseo-other", "relay"),
        background: false,
        fields: ["relay", "wks_sibling_cwd"],
      },
      {
        id: "wks_other_project",
        projectId: "prj_beta",
        cwd: join(home, "dev", "paseo", "relay"),
        background: false,
        fields: ["relay", "wks_other_project"],
      },
    ];

    const filters = [
      undefined,
      { query: "relay" },
      { query: "  relay  ", cwd: "~/dev/paseo" },
      { query: "wks_bg_exact" },
      { query: "relay", projectId: "prj_alpha", cwd: "~/dev/paseo" },
      { includeBackground: true, cwd: "~/dev/paseo" },
      { projectId: "prj_beta" },
      { cwd: "   " },
    ];

    for (const filter of filters) {
      const prepared = prepareWorkspaceFilter(filter);
      for (const row of rows) {
        const baseline = matchesWorkspaceFilterFields({
          id: row.id,
          projectId: row.projectId,
          cwd: row.cwd,
          background: row.background,
          searchFields: () => row.fields,
          filter,
        });
        const optimized = matchesWorkspaceFilterFields({
          id: row.id,
          projectId: row.projectId,
          cwd: row.cwd,
          background: row.background,
          searchFields: () => row.fields,
          filter,
          preparedFilter: prepared,
        });
        expect(optimized).toEqual(baseline);
      }
    }
  });

  test("queryFromLoadedRecords cursor paging preserves exact order, totalCount, hasMore, and tie-breaking across ties and query classes", async () => {
    const timestamps = [
      "2026-06-01T10:00:00.000Z",
      "2026-06-02T10:00:00.000Z",
      "2026-06-03T10:00:00.000Z",
      "2026-06-04T10:00:00.000Z",
    ];
    const names = ["relay-core", "unrelayed-task", "r1e2l3a4y5", "unrelated-other"];
    const workspaces: PersistedWorkspaceRecord[] = [];
    const lastUserMessageTimes = new Map<string, string>();
    for (let i = 0; i < 48; i++) {
      const id = `wks_${String((i * 17) % 48).padStart(2, "0")}_${i % 2 === 0 ? "a" : "B"}`;
      const ts = timestamps[i % timestamps.length]!;
      workspaces.push(
        createPersistedWorkspaceRecord({
          workspaceId: id,
          projectId: prjAlpha.projectId,
          cwd: i % 5 === 0 ? "/repo/alpha-other/wt" : `/repo/alpha/wt-${i}`,
          kind: "worktree",
          displayName: names[i % names.length]!,
          background: i % 11 === 0,
          createdAt: ts,
          updatedAt: ts,
        }),
      );
      if (i % 3 === 0) {
        lastUserMessageTimes.set(id, timestamps[(i + 1) % timestamps.length]!);
      }
    }

    const directory = makeQueryWorkspaceHarness({
      projects: [prjAlpha],
      workspaces,
      lastUserMessageTimes,
    });

    const cases = [
      { filter: undefined, limits: [1, 5, 13, 48, 60] },
      { filter: { query: "relay" }, limits: [1, 4, 10, 50] },
      { filter: { query: "relay", cwd: "/repo/alpha" }, limits: [1, 3, 7, 40] },
      { filter: { cwd: "/repo/alpha", includeBackground: true }, limits: [1, 6, 40] },
    ];

    for (const { filter, limits } of cases) {
      const fullResult = await directory.queryWorkspaces({
        query: filter?.query,
        cwd: filter?.cwd,
        includeBackground: filter?.includeBackground,
      });
      const expectedIds = fullResult.workspaces.map((w) => w.id);
      expect(fullResult.totalCount).toBe(expectedIds.length);
      expect(fullResult.hasMore).toBe(false);

      // Verify limit = 0 edge case
      const zeroPage = await directory.listFetchEntries({
        type: "fetch_workspaces_request",
        requestId: "req-zero",
        filter,
        page: { limit: 0 },
      });
      expect(zeroPage.entries).toEqual([]);
      expect(zeroPage.pageInfo.totalCount).toBe(expectedIds.length);
      expect(zeroPage.pageInfo.hasMore).toBe(expectedIds.length > 0);
      expect(zeroPage.pageInfo.nextCursor).toBeNull();

      for (const limit of limits) {
        const collectedIds: string[] = [];
        let cursor: string | undefined;
        let offset = 0;
        while (true) {
          const page = await directory.listFetchEntries({
            type: "fetch_workspaces_request",
            requestId: `req-limit-${limit}-${offset}`,
            filter,
            page: { limit, cursor },
          });
          const expectedSlice = expectedIds.slice(offset, offset + limit);
          const expectedHasMore = offset + expectedSlice.length < expectedIds.length;
          expect(page.entries.map((e) => e.id)).toEqual(expectedSlice);
          expect(page.pageInfo.totalCount).toBe(expectedIds.length);
          expect(page.pageInfo.hasMore).toBe(expectedHasMore);
          expect(page.pageInfo.nextCursor !== null).toBe(expectedHasMore);
          collectedIds.push(...page.entries.map((e) => e.id));
          offset += expectedSlice.length;
          if (!page.pageInfo.hasMore) break;
          cursor = page.pageInfo.nextCursor!;
        }
        expect(collectedIds).toEqual(expectedIds);
      }
    }
  });

  test("listSortedRecordsPage cursor paging preserves exact order across single and multi-key sorts with ties", async () => {
    const prjSortedBeta: PersistedProjectRecord = {
      projectId: "prj_beta",
      rootPath: "/repo/beta",
      kind: "git",
      displayName: "Beta",
      customName: null,
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
    };
    const timestamps = [
      "2026-06-01T10:00:00.000Z",
      "2026-06-02T10:00:00.000Z",
      "2026-06-03T10:00:00.000Z",
    ];
    const displayNames = ["alpha", "Beta", "alpha", "gamma", "delta"];
    const workspaces: PersistedWorkspaceRecord[] = [];
    const agents: AgentSnapshotPayload[] = [];
    for (let i = 0; i < 36; i++) {
      const id = `wks_s_${String((i * 13) % 36).padStart(2, "0")}`;
      const project = i % 2 === 0 ? prjAlpha : prjSortedBeta;
      const ts = timestamps[i % timestamps.length]!;
      workspaces.push(
        createPersistedWorkspaceRecord({
          workspaceId: id,
          projectId: project.projectId,
          cwd: `${project.rootPath}/wt-${i}`,
          kind: "worktree",
          displayName: displayNames[i % displayNames.length]!,
          createdAt: ts,
          updatedAt: ts,
        }),
      );
      if (i % 4 === 0) {
        agents.push({
          id: `ag_${id}`,
          provider: "codex",
          cwd: `${project.rootPath}/wt-${i}`,
          workspaceId: id,
          status: i % 8 === 0 ? "running" : "idle",
          requiresAttention: i % 8 !== 0,
          attentionReason: i % 8 !== 0 ? "permission" : null,
          createdAt: NOW,
          updatedAt: NOW,
        } as AgentSnapshotPayload);
      }
    }

    const directory = makeQueryWorkspaceHarness({
      projects: [prjAlpha, prjSortedBeta],
      workspaces,
      agents,
    });

    const sorts: Array<
      Array<{
        key: "status_priority" | "activity_at" | "name" | "project_id";
        direction: "asc" | "desc";
      }>
    > = [
      [{ key: "activity_at", direction: "desc" }],
      [{ key: "name", direction: "asc" }],
      [{ key: "project_id", direction: "desc" }],
      [
        { key: "status_priority", direction: "asc" },
        { key: "activity_at", direction: "desc" },
      ],
      [
        { key: "project_id", direction: "asc" },
        { key: "name", direction: "asc" },
      ],
    ];

    for (const sort of sorts) {
      const fullPage = await directory.listFetchEntries({
        type: "fetch_workspaces_request",
        requestId: "req-sorted-full",
        sort,
        page: { limit: 100 },
      });
      const expectedIds = fullPage.entries.map((e) => e.id);
      expect(expectedIds).toHaveLength(workspaces.length);
      expect(fullPage.pageInfo.hasMore).toBe(false);

      for (const limit of [1, 5, 11, 36]) {
        const collected: string[] = [];
        let cursor: string | undefined;
        let offset = 0;
        while (true) {
          const page = await directory.listFetchEntries({
            type: "fetch_workspaces_request",
            requestId: `req-sorted-${limit}-${offset}`,
            sort,
            page: { limit, cursor },
          });
          const expectedSlice = expectedIds.slice(offset, offset + limit);
          const expectedHasMore = offset + expectedSlice.length < expectedIds.length;
          expect(page.entries.map((e) => e.id)).toEqual(expectedSlice);
          expect(page.pageInfo.totalCount).toBe(expectedIds.length);
          expect(page.pageInfo.hasMore).toBe(expectedHasMore);
          expect(page.pageInfo.nextCursor !== null).toBe(expectedHasMore);
          collected.push(...page.entries.map((e) => e.id));
          offset += expectedSlice.length;
          if (!page.pageInfo.hasMore) break;
          cursor = page.pageInfo.nextCursor!;
        }
        expect(collected).toEqual(expectedIds);
      }
    }
  });
});

function ancestryAgent(id: string, parent?: string) {
  return createAgent({
    id,
    cwd: "/repo",
    workspaceId: "workspace",
    status: "idle",
    labels: parent ? { [PARENT_AGENT_ID_LABEL]: parent } : {},
  });
}

test("memoized workspace ancestry keeps cycles unresolved", () => {
  const first = ancestryAgent("first", "second");
  const second = ancestryAgent("second", "first");
  const descendant = ancestryAgent("descendant", "second");
  const agents = new Map([first, second, descendant].map((agent) => [agent.id, agent]));
  const resolve = createWorkspaceRootResolver((id) => agents.get(id));
  expect(resolve(first)).toBeNull();
  expect(resolve(second)).toBeNull();
  expect(resolve(descendant)).toBeNull();
});

test("resolving a deep workspace chain reads each parent once", () => {
  const agents = Array.from({ length: 64 }, (_, index) =>
    ancestryAgent(String(index), index ? String(index - 1) : undefined),
  );
  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  let reads = 0;
  const resolve = createWorkspaceRootResolver((id) => {
    reads++;
    return byId.get(id);
  });
  for (const agent of agents.toReversed()) {
    expect(resolve(agent)).toBe(agents[0]);
  }
  expect(reads).toBe(agents.length - 1);
});

test("a new snapshot follows a changed parent", () => {
  const a = ancestryAgent("a");
  const b = ancestryAgent("b");
  function resolveChild(parent: string) {
    const child = ancestryAgent("child", parent);
    const agents = new Map([a, b, child].map((agent) => [agent.id, agent]));
    return createWorkspaceRootResolver((id) => agents.get(id))(child);
  }
  expect(resolveChild("a")).toBe(a);
  expect(resolveChild("b")).toBe(b);
});
