import { buildStoredAgentPayload } from "./agent/agent-projections.js";
import type { ManagedAgent } from "./agent/agent-manager.js";
import { Session as InspectorSession } from "node:inspector/promises";
import type { HeapProfiler } from "node:inspector";
import {
  FileBackedWorkspaceRegistry,
  createPersistedWorkspaceRecord,
  resolveWorkspaceDisplayName,
} from "./workspace-registry.js";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStorage } from "./agent/agent-storage.js";
import { AgentDirectory } from "./agent/directory.js";
import { describe, expect, test } from "vitest";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { createTestLogger } from "../test-utils/test-logger.js";
import type { AgentSnapshotPayload, WorkspaceDescriptorPayload } from "./messages.js";
import { WorkspaceDirectory } from "./workspace-directory.js";
import type { PersistedProjectRecord, PersistedWorkspaceRecord } from "./workspace-registry.js";
import type { TerminalActivity } from "@getpaseo/protocol/terminal-activity";
import type { ProviderSubagentWorkspaceActivity } from "./workspace-directory.js";

const NOW = "2026-03-01T12:00:00.000Z";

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
    projectRegistry: { list: async () => [this.project] },
    workspaceRegistry: {
      listActive: async () => this.workspaces.filter((w) => !w.archivedAt),
      get: async (id) => this.workspaces.find((w) => w.workspaceId === id) ?? null,
    },
    listAgentPayloads: async () => this.agents,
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

describe("WorkspaceDirectory empty projects", () => {
  function makeDirectory(input: {
    projects: PersistedProjectRecord[];
    workspaces: PersistedWorkspaceRecord[];
  }): WorkspaceDirectory {
    return new WorkspaceDirectory({
      getArchivingAt: () => null,
      logger: createTestLogger(),
      projectRegistry: { list: async () => input.projects },
      workspaceRegistry: {
        listActive: async () => input.workspaces.filter((w) => !w.archivedAt),
        get: async (id) => input.workspaces.find((w) => w.workspaceId === id) ?? null,
      },
      listAgentPayloads: async () => [],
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
      projectRegistry: { list: async () => projects },
      workspaceRegistry: {
        listActive: async () => workspaces.filter((w) => !w.archivedAt),
        get: async (id) => workspaces.find((w) => w.workspaceId === id) ?? null,
      },
      listAgentPayloads: async (workspaceIds) => {
        agentQueryWorkspaceIds.push(workspaceIds ? Array.from(workspaceIds) : undefined);
        return [];
      },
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
    projectRegistry: { list: async () => [project("active"), project("archived", NOW)] },
    workspaceRegistry: {
      get: async () => null,
      listActive: async () => [
        workspace("observed", "active"),
        workspace("hidden-project", "archived"),
      ],
    },
    listAgentPayloads: unexpectedHydration,
    workspaceLastUserMessageTimes: unexpectedHydration,
    listProviderSubagentActivity: unexpectedHydration,
    listTerminalActivityContributions: unexpectedHydration,
    resolveWorkspaceName: (w) => resolveWorkspaceDisplayName(w),
    buildWorkspaceDescriptor: unexpectedHydration,
    isProviderVisibleToClient: () => true,
  });
  expect(await directory.listObservationTargets()).toEqual([
    { id: "observed", workspaceDirectory: "/workspace/observed", workspaceKind: "local_checkout" },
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
      },
      workspaces: { get: async () => null },
      projectLive: unexpectedProjection,
      projectStored: unexpectedProjection,
      isProviderVisible: () => false,
      isStoredProviderAvailable: () => false,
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
    await writeFile(join(home, "workspaces.json"), JSON.stringify(records));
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
    const registry = new FileBackedWorkspaceRegistry(join(home, "workspaces.json"), logger);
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
      manager: { listAgents: () => [] },
      projectLive: async () => {
        throw new Error("Unexpected live projection");
      },
      projectStored: (record) =>
        buildStoredAgentPayload(record, ["codex"], (_provider, own) => own ?? {}),
      isProviderVisible: () => true,
      isStoredProviderAvailable: () => true,
    });
    const directory = new WorkspaceDirectory({
      getArchivingAt: () => null,
      logger,
      workspaceRegistry: registry,
      projectRegistry: {
        list: async () => [
          {
            projectId: "p",
            rootPath: home,
            kind: "non_git",
            displayName: "project",
            createdAt: NOW,
            updatedAt: NOW,
            archivedAt: null,
          },
        ],
      },
      listAgentPayloads: (workspaceIds) =>
        agents.list({ workspaceIds, includeBackground: true, includeAncestors: true }),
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
