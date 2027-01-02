import pino from "pino";
import { expect, test, vi } from "vitest";
import type { AgentManager } from "./agent/agent-manager.js";
import type { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createPersistedWorkspaceRecord, type WorkspaceRegistry } from "./workspace-registry.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

type WorktreeAutoNameOptions = ConstructorParameters<typeof WorkspaceAutoName>[0];

function createWorktreeAutoNameHarness(options: {
  generateWorkspaceName: WorktreeAutoNameOptions["generateWorkspaceName"];
  attemptBranchAutoName: WorktreeAutoNameOptions["attemptBranchAutoName"];
  logger?: pino.Logger;
}) {
  let workspace = createPersistedWorkspaceRecord({
    workspaceId: "workspace-auto-name",
    projectId: "project-auto-name",
    cwd: "/workspace",
    kind: "worktree",
    displayName: "workspace",
    branch: "original",
    createdAt: "2026-08-08T00:00:00.000Z",
    updatedAt: "2026-08-08T00:00:00.000Z",
  });
  const updateCalls = vi.fn();
  const emitWorkspaceUpdateForCwd = vi.fn(async () => {});
  const notifyGitMutation = vi.fn(async () => {});
  const autoName = new WorkspaceAutoName({
    agentManager: {} as AgentManager,
    workspaceRegistry: {
      update: async (_id, updater) => {
        updateCalls();
        workspace = updater(workspace);
        return workspace;
      },
    },
    workspaceGitService: {} as WorkspaceGitService,
    projectConfigStore: createTestProjectConfigStore(),
    providerSnapshotManager: {} as ProviderSnapshotManager,
    readDaemonConfig: () => ({}),
    gitMutation: { notifyGitMutation },
    emitWorkspaceUpdateForCwd,
    emitWorkspaceUpdateForWorkspaceId: async () => {},
    logger: options.logger ?? pino({ level: "silent" }),
    generateWorkspaceName: options.generateWorkspaceName,
    attemptBranchAutoName: options.attemptBranchAutoName,
  });

  return {
    autoName,
    getWorkspace: () => workspace,
    updateCalls,
    emitWorkspaceUpdateForCwd,
    notifyGitMutation,
  };
}

test("worktree auto-name preserves null from branch generation without calling generator again", async () => {
  const firstAgentContext = { prompt: "Name this workspace" };
  const steps: (string | null)[] = [];
  let generateCalls = 0;
  const harness = createWorktreeAutoNameHarness({
    generateWorkspaceName: async () => {
      generateCalls += 1;
      steps.push(`generate:${generateCalls}`);
      // A second invocation would succeed; it must never happen after a null result.
      return generateCalls === 1 ? null : { title: "Unexpected Retry", branch: "retry/branch" };
    },
    attemptBranchAutoName: async ({ cwd, generateBranchNameFromContext }) => {
      steps.push("attempt");
      steps.push(await generateBranchNameFromContext({ cwd, firstAgentContext }));
      return { attempted: true, renamed: false, branchName: null };
    },
  });

  vi.useFakeTimers();
  try {
    harness.autoName.scheduleForWorktree({
      workspace: harness.getWorkspace(),
      firstAgentContext,
    });
    await vi.runAllTimersAsync();
    expect(generateCalls).toBe(1);
    expect(steps).toEqual(["attempt", "generate:1", null]);
    expect(harness.getWorkspace()).toMatchObject({ title: null, branch: "original" });
    expect(harness.updateCalls).not.toHaveBeenCalled();
    expect(harness.emitWorkspaceUpdateForCwd).not.toHaveBeenCalled();
    expect(harness.notifyGitMutation).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("worktree auto-name generates title once when branch naming skips generation", async () => {
  const firstAgentContext = { prompt: "Name this workspace" };
  const steps: string[] = [];
  const harness = createWorktreeAutoNameHarness({
    generateWorkspaceName: async () => {
      steps.push("generate");
      return { title: "Generated", branch: "suggested" };
    },
    attemptBranchAutoName: async () => {
      steps.push("attempt");
      return { attempted: true, renamed: false, branchName: null };
    },
  });

  vi.useFakeTimers();
  try {
    harness.autoName.scheduleForWorktree({
      workspace: harness.getWorkspace(),
      firstAgentContext,
    });
    await vi.runAllTimersAsync();
    expect(steps).toEqual(["attempt", "generate"]);
    expect(harness.getWorkspace()).toMatchObject({ title: "Generated", branch: "original" });
    expect(harness.updateCalls).toHaveBeenCalledTimes(1);
    expect(harness.emitWorkspaceUpdateForCwd).toHaveBeenCalledTimes(1);
    expect(harness.notifyGitMutation).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("worktree auto-name reuses the single generation result when branch rename succeeds", async () => {
  const firstAgentContext = { prompt: "Name this workspace" };
  let generateCalls = 0;
  const harness = createWorktreeAutoNameHarness({
    generateWorkspaceName: async () => {
      generateCalls += 1;
      return { title: "Fix worktree naming", branch: "fix/worktree-naming" };
    },
    attemptBranchAutoName: async ({ cwd, generateBranchNameFromContext }) => {
      const branchName = await generateBranchNameFromContext({ cwd, firstAgentContext });
      return { attempted: true, renamed: true, branchName };
    },
  });

  vi.useFakeTimers();
  try {
    harness.autoName.scheduleForWorktree({
      workspace: harness.getWorkspace(),
      firstAgentContext,
    });
    await vi.runAllTimersAsync();
    expect(generateCalls).toBe(1);
    expect(harness.getWorkspace()).toMatchObject({
      title: "Fix worktree naming",
      branch: "fix/worktree-naming",
    });
    expect(harness.updateCalls).toHaveBeenCalledTimes(1);
    expect(harness.emitWorkspaceUpdateForCwd).toHaveBeenCalledTimes(1);
    expect(harness.notifyGitMutation).toHaveBeenCalledWith("/workspace", "rename-branch");
  } finally {
    vi.useRealTimers();
  }
});

test("worktree auto-name does not retry when generator rejects", async () => {
  const firstAgentContext = { prompt: "Name this workspace" };
  let generateCalls = 0;
  const logger = pino({ level: "silent" });
  const warn = vi.spyOn(logger, "warn");
  const harness = createWorktreeAutoNameHarness({
    logger,
    generateWorkspaceName: async () => {
      generateCalls += 1;
      throw new Error("generator boom");
    },
    attemptBranchAutoName: async ({ cwd, generateBranchNameFromContext }) => {
      await generateBranchNameFromContext({ cwd, firstAgentContext });
      return { attempted: true, renamed: false, branchName: null };
    },
  });

  vi.useFakeTimers();
  try {
    harness.autoName.scheduleForWorktree({
      workspace: harness.getWorkspace(),
      firstAgentContext,
    });
    await vi.runAllTimersAsync();
    expect(generateCalls).toBe(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(harness.getWorkspace()).toMatchObject({ title: null, branch: "original" });
    expect(harness.updateCalls).not.toHaveBeenCalled();
    expect(harness.emitWorkspaceUpdateForCwd).not.toHaveBeenCalled();
    expect(harness.notifyGitMutation).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

test("auto-name preserves workspace archival that lands during its metadata write", async () => {
  let workspace = createPersistedWorkspaceRecord({
    workspaceId: "workspace-auto-name",
    projectId: "project-auto-name",
    cwd: "/workspace",
    kind: "directory",
    displayName: "workspace",
    createdAt: "2026-08-08T00:00:00.000Z",
    updatedAt: "2026-08-08T00:00:00.000Z",
  });
  const mutationStarted = deferred();
  const allowMutation = deferred();
  const updateEmitted = deferred();
  const workspaceRegistry = {
    update: async (_workspaceId, updater) => {
      mutationStarted.resolve();
      await allowMutation.promise;
      workspace = updater(workspace);
      return workspace;
    },
  } satisfies Pick<WorkspaceRegistry, "update">;
  const autoName = new WorkspaceAutoName({
    agentManager: {} as AgentManager,
    workspaceRegistry,
    workspaceGitService: {} as WorkspaceGitService,
    projectConfigStore: createTestProjectConfigStore(),
    providerSnapshotManager: {} as ProviderSnapshotManager,
    readDaemonConfig: () => ({}),
    gitMutation: { notifyGitMutation: async () => {} },
    emitWorkspaceUpdateForCwd: async () => {},
    emitWorkspaceUpdateForWorkspaceId: async () => updateEmitted.resolve(),
    logger: pino({ level: "silent" }),
    generateWorkspaceName: async () => ({ title: "generated", branch: null }),
  });

  autoName.scheduleForDirectory({
    workspaceId: workspace.workspaceId,
    cwd: workspace.cwd,
    firstAgentContext: { prompt: "Name this workspace" },
  });
  await mutationStarted.promise;
  const archivedAt = "2026-08-08T00:01:00.000Z";
  workspace = { ...workspace, updatedAt: archivedAt, archivedAt };
  allowMutation.resolve();
  await updateEmitted.promise;

  expect(workspace).toMatchObject({
    title: "generated",
    archivedAt,
  });
});
