import pino from "pino";
import { expect, test, vi } from "vitest";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent/agent-storage.js";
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

function createAutoNameHarness(input: {
  workspaceTitle: string;
  agentTitle: string;
  prompt: string;
  generatedTitle: string;
  extraAgents?: Array<{ id: string; title: string; createdAt: string }>;
  onEmitted?: () => void;
}) {
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "workspace-title-sync",
    projectId: "project-title-sync",
    cwd: "/workspace",
    kind: "directory",
    displayName: "workspace",
    title: input.workspaceTitle,
    createdAt: "2026-08-08T00:00:00.000Z",
    updatedAt: "2026-08-08T00:00:00.000Z",
  });
  let stored = workspace;
  const setTitle = vi.fn(async () => {});
  const agents: StoredAgentRecord[] = [
    {
      id: "agent-first",
      workspaceId: workspace.workspaceId,
      title: input.agentTitle,
      createdAt: "2026-08-08T00:00:00.000Z",
      archivedAt: null,
      internal: false,
    } as StoredAgentRecord,
    ...(input.extraAgents ?? []).map(
      (extra) =>
        ({
          id: extra.id,
          workspaceId: workspace.workspaceId,
          title: extra.title,
          createdAt: extra.createdAt,
          archivedAt: null,
          internal: false,
        }) as StoredAgentRecord,
    ),
  ];
  const agentStorage: Pick<AgentStorage, "listByWorkspace"> = {
    listByWorkspace: async (workspaceId) => (workspaceId === workspace.workspaceId ? agents : []),
  };
  const autoName = new WorkspaceAutoName({
    agentManager: { setTitle } as AgentManager,
    agentStorage,
    workspaceRegistry: {
      update: async (_workspaceId, updater) => {
        stored = updater(stored);
        return stored;
      },
    },
    workspaceGitService: {} as WorkspaceGitService,
    projectConfigStore: createTestProjectConfigStore(),
    providerSnapshotManager: {} as ProviderSnapshotManager,
    readDaemonConfig: () => ({}),
    gitMutation: { notifyGitMutation: async () => {} },
    emitWorkspaceUpdateForCwd: async () => {},
    emitWorkspaceUpdateForWorkspaceId: async () => input.onEmitted?.(),
    logger: pino({ level: "silent" }),
    generateWorkspaceName: async () => ({ title: input.generatedTitle, branch: null }),
  });
  return { autoName, workspace, stored: () => stored, setTitle };
}

test("auto-name applies the generated title to the first agent still showing the prompt title", async () => {
  const harness = createAutoNameHarness({
    workspaceTitle: "Fix login bug",
    agentTitle: "Fix login bug",
    prompt: "Fix login bug",
    generatedTitle: "Generated login fix",
  });

  harness.autoName.scheduleForDirectory({
    workspaceId: harness.workspace.workspaceId,
    cwd: harness.workspace.cwd,
    firstAgentContext: { prompt: "Fix login bug" },
  });

  await vi.waitFor(() =>
    expect(harness.setTitle).toHaveBeenCalledWith("agent-first", "Generated login fix"),
  );
  expect(harness.stored().title).toBe("Generated login fix");
});

test("auto-name preserves an explicit first-agent title equal to the prompt title", async () => {
  const settled = deferred();
  const harness = createAutoNameHarness({
    workspaceTitle: "Fix login bug",
    agentTitle: "Fix login bug",
    prompt: "Fix login bug",
    generatedTitle: "Generated login fix",
    onEmitted: () => settled.resolve(),
  });

  harness.autoName.scheduleForDirectory(
    {
      workspaceId: harness.workspace.workspaceId,
      cwd: harness.workspace.cwd,
      firstAgentContext: { prompt: "Fix login bug" },
    },
    { firstAgentTitleIsExplicit: true },
  );

  await settled.promise;
  expect(harness.stored().title).toBe("Generated login fix");
  expect(harness.setTitle).not.toHaveBeenCalled();
});

test("auto-name keeps a manually renamed agent title", async () => {
  const settled = deferred();
  const harness = createAutoNameHarness({
    workspaceTitle: "Fix login bug",
    agentTitle: "User rename",
    prompt: "Fix login bug",
    generatedTitle: "Generated login fix",
    onEmitted: () => settled.resolve(),
  });

  harness.autoName.scheduleForDirectory({
    workspaceId: harness.workspace.workspaceId,
    cwd: harness.workspace.cwd,
    firstAgentContext: { prompt: "Fix login bug" },
  });

  await settled.promise;
  expect(harness.stored().title).toBe("Generated login fix");
  expect(harness.setTitle).not.toHaveBeenCalled();
});

test("auto-name only renames the first agent when a later agent shares the prompt title", async () => {
  const settled = deferred();
  const harness = createAutoNameHarness({
    workspaceTitle: "Fix login bug",
    agentTitle: "Fix login bug",
    prompt: "Fix login bug",
    generatedTitle: "Generated login fix",
    extraAgents: [
      { id: "agent-second", title: "Fix login bug", createdAt: "2026-08-08T00:01:00.000Z" },
    ],
    onEmitted: () => settled.resolve(),
  });

  harness.autoName.scheduleForDirectory(
    {
      workspaceId: harness.workspace.workspaceId,
      cwd: harness.workspace.cwd,
      firstAgentContext: { prompt: "Fix login bug" },
    },
    { firstAgentId: "agent-first" },
  );

  await settled.promise;
  expect(harness.setTitle).toHaveBeenCalledTimes(1);
  expect(harness.setTitle).toHaveBeenCalledWith("agent-first", "Generated login fix");
});
