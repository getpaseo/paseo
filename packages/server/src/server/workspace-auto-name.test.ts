import pino from "pino";
import { expect, test, vi } from "vitest";
import { AgentManager } from "./agent/agent-manager.js";
import type { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { createNoopWorkspaceGitService } from "./test-utils/workspace-git-service-stub.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createPersistedWorkspaceRecord, type WorkspaceRegistry } from "./workspace-registry.js";
import {
  InactiveWorkspaceGitService,
  WORKSPACE_GIT_UNAVAILABLE_CODE,
} from "./workspace-git-service.js";

function createAgentManager(): AgentManager {
  return new AgentManager({ logger: pino({ level: "silent" }) });
}

function createProviderSnapshotManagerStub(): Pick<ProviderSnapshotManager, "listProviders"> {
  return { listProviders: async () => [] };
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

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
    agentManager: createAgentManager(),
    workspaceRegistry,
    workspaceGitService: createNoopWorkspaceGitService(),
    providerSnapshotManager: createProviderSnapshotManagerStub(),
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

test("rejects worktree auto-name before scheduling or mutating when Workspace Git is unavailable", () => {
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "workspace-auto-name-git-off",
    projectId: "project-auto-name-git-off",
    cwd: "/workspace",
    kind: "worktree",
    displayName: "workspace",
    branch: "placeholder-branch",
    worktreeRoot: "/workspace",
    isPaseoOwnedWorktree: true,
    createdAt: "2026-08-08T00:00:00.000Z",
    updatedAt: "2026-08-08T00:00:00.000Z",
  });
  const update = vi.fn();
  const notifyGitMutation = vi.fn();
  const emitWorkspaceUpdateForCwd = vi.fn();
  const emitWorkspaceUpdateForWorkspaceId = vi.fn();
  const generateWorkspaceName = vi.fn();
  const autoName = new WorkspaceAutoName({
    agentManager: createAgentManager(),
    workspaceRegistry: { update },
    workspaceGitService: new InactiveWorkspaceGitService(),
    providerSnapshotManager: createProviderSnapshotManagerStub(),
    readDaemonConfig: () => ({}),
    gitMutation: { notifyGitMutation },
    emitWorkspaceUpdateForCwd,
    emitWorkspaceUpdateForWorkspaceId,
    logger: pino({ level: "silent" }),
    generateWorkspaceName,
  });

  const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
  try {
    expect(() =>
      autoName.scheduleForWorktree({
        workspace,
        firstAgentContext: { prompt: "Name this worktree" },
      }),
    ).toThrow(
      expect.objectContaining({
        code: WORKSPACE_GIT_UNAVAILABLE_CODE,
        name: "WorkspaceGitUnavailableError",
      }),
    );
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  } finally {
    setTimeoutSpy.mockRestore();
  }
  expect(update).not.toHaveBeenCalled();
  expect(notifyGitMutation).not.toHaveBeenCalled();
  expect(emitWorkspaceUpdateForCwd).not.toHaveBeenCalled();
  expect(emitWorkspaceUpdateForWorkspaceId).not.toHaveBeenCalled();
  expect(generateWorkspaceName).not.toHaveBeenCalled();
});
