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

test.each([
  {
    scenario: "the user chose a branch",
    invokeCallback: false,
    title: "Generated",
    updates: 1,
    expected: ["attempt", "generate"],
  },
  {
    scenario: "branch name generation failed",
    invokeCallback: true,
    title: null,
    updates: 0,
    expected: ["attempt", "generate", null],
  },
])("worktree naming generates once when $scenario", async (scenario) => {
  const { invokeCallback, title, updates, expected } = scenario;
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
  const firstAgentContext = { prompt: "Name this workspace" };
  const steps: (string | null)[] = [];
  const emitWorkspaceUpdateForCwd = vi.fn(async () => {});
  const notifyGitMutation = vi.fn(async () => {});
  const autoName = new WorkspaceAutoName({
    agentManager: {} as AgentManager,
    workspaceRegistry: {
      update: async (_id, updater) => {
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
    logger: pino({ level: "silent" }),
    generateWorkspaceName: async () => {
      steps.push("generate");
      return title ? { title, branch: "suggested" } : null;
    },
    attemptBranchAutoName: async ({ cwd, generateBranchNameFromContext }) => {
      steps.push("attempt");
      if (invokeCallback) {
        steps.push(await generateBranchNameFromContext({ cwd, firstAgentContext }));
      }
      return { attempted: true, renamed: false, branchName: null };
    },
  });

  vi.useFakeTimers();
  try {
    autoName.scheduleForWorktree({ workspace, firstAgentContext });
    await vi.runAllTimersAsync();
    expect(steps).toEqual(expected);
    expect(workspace).toMatchObject({ title, branch: "original" });
    expect(emitWorkspaceUpdateForCwd).toHaveBeenCalledTimes(updates);
    expect(notifyGitMutation).not.toHaveBeenCalled();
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
