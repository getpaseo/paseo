import { execFileSync } from "node:child_process";
import { mkdirSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import pino, { type Logger } from "pino";

import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "./messages.js";
import {
  createPaseoWorktreeWorkflow,
  handlePaseoWorktreeArchiveRequest,
  handlePaseoWorktreeListRequest,
  runWorktreeSetupInBackground,
  handleCreatePaseoWorktreeRequest,
  handleWorkspaceSetupStatusRequest,
  handleWorkspaceSetupRunRequest,
} from "./worktree-session.js";
import {
  createWorktree as createWorktreePrimitive,
  type CreateWorktreeOptions,
  type WorktreeConfig,
} from "../utils/worktree.js";
import type { TerminalManager } from "../terminal/terminal-manager.js";
import type { TerminalSession } from "../terminal/terminal.js";
import type { AgentStorage, StoredAgentRecord } from "./agent/agent-storage.js";
import {
  createPersistedProjectRecord,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type ProjectRegistry,
  type WorkspaceRegistry,
} from "./workspace-registry.js";
import type { ForgeService } from "../services/forge-service.js";
import { areEquivalentPaths } from "../utils/path.js";
import {
  createPaseoWorktree as createPaseoWorktreeService,
  type CreatePaseoWorktreeFn,
} from "./paseo-worktree-service.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";
import { isPlatform } from "../test-utils/platform.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { deletePaseoWorktree } from "../utils/worktree.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  WorkspaceAutomationBlockedError,
} from "./workspace-automation-gate.js";
import { spawnWorkspaceScript } from "./worktree-bootstrap.js";
import { createWorkspaceScriptsService } from "./session/workspace-scripts/workspace-scripts-service.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { workspaceReadsFromListAll } from "./test-utils/workspace-reads.js";

interface LegacyCreateWorktreeTestOptions {
  branchName: string;
  cwd: string;
  baseBranch: string;
  worktreeSlug: string;

  paseoHome?: string;
}

function createLegacyWorktreeForTest(
  options: CreateWorktreeOptions | LegacyCreateWorktreeTestOptions,
): Promise<WorktreeConfig> {
  if ("source" in options) {
    return createWorktreePrimitive(options);
  }

  return createWorktreePrimitive({
    cwd: options.cwd,
    worktreeSlug: options.worktreeSlug,
    source: {
      kind: "branch-off",
      baseBranch: options.baseBranch,
      branchName: options.branchName,
    },

    paseoHome: options.paseoHome,
  });
}

function createLogger(): Logger {
  const logger = pino({ level: "silent" });
  vi.spyOn(logger, "info").mockImplementation(() => undefined);
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  return logger;
}

function createWorkflowForRequestTest(options: {
  paseoHome: string;
  createPaseoWorktree?: CreatePaseoWorktreeFn;
  warmWorkspaceGitData?: (workspace: PersistedWorkspaceRecord) => Promise<void>;
  onSetupStarted?: (input: {
    requestCwd: string;
    repoRoot: string;
    workspaceId: string;
    worktree: WorktreeConfig;
    shouldBootstrap: boolean;
  }) => void;
}) {
  return async (input: Parameters<CreatePaseoWorktreeFn>[0]) => {
    const createPaseoWorktree =
      options.createPaseoWorktree ?? createPaseoWorktreeForTest({ paseoHome: options.paseoHome });
    return createPaseoWorktreeWorkflow(
      {
        paseoHome: options.paseoHome,
        createPaseoWorktree,
        warmWorkspaceGitData: options.warmWorkspaceGitData ?? (async () => {}),
        autoNameWorkspaceBranchForFirstAgent: () => {},
        emitWorkspaceUpdateForWorkspaceId: async () => {},
        cacheWorkspaceSetupSnapshot: () => {},
        emit: () => {},
        sessionLogger: createLogger(),
        terminalManager: null,
        scriptRuntimeStore: null,
        projectConfigStore: createTestProjectConfigStore(),
        getDaemonTcpPort: null,
        getDaemonTcpHost: null,
        onScriptsChanged: null,
      },
      input,
    ).then((result) => {
      options.onSetupStarted?.({
        requestCwd: input.cwd,
        repoRoot: result.repoRoot,
        workspaceId: result.workspace.workspaceId,
        worktree: result.worktree,
        shouldBootstrap: result.created,
      });
      return result;
    });
  };
}

function createGitHubServiceStub(): ForgeService {
  return {
    listPullRequests: async () => [],
    listIssues: async () => [],
    searchIssuesAndPrs: async () => ({
      items: [],
      featuresEnabled: true,
      githubFeaturesEnabled: true,
    }),
    getPullRequest: async ({ number }) => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/repo/pull/${number}`,
      state: "OPEN",
      body: null,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      labels: [],
    }),
    getPullRequestHeadRef: async ({ number }) => `pr-${number}`,
    defaultCheckoutRefs: ({ changeRequestNumber }) => [
      { remoteName: "origin", remoteRef: `refs/pull/${changeRequestNumber}/head` },
    ],
    buildPrLocalBranchName: ({ headRef, checkoutTarget }) => {
      const normalized = checkoutTarget.headOwnerLogin?.trim().toLowerCase() ?? "";
      const owner =
        checkoutTarget.isCrossRepository && /^[a-z0-9-]+$/.test(normalized) ? normalized : null;
      return owner ? `${owner}/${headRef}` : headRef;
    },
    supportsCrossRepoCheckoutWithoutRefs: true,
    getPullRequestCheckoutTarget: async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
      headTrust: { trusted: true },
    }),
    getCurrentPullRequestStatus: async () => null,
    createPullRequest: async () => ({
      number: 1,
      url: "https://github.com/acme/repo/pull/1",
    }),
    mergePullRequest: async () => ({ success: true }),
    isAuthenticated: async () => true,
    invalidate: () => {},
  };
}

function createTerminalManagerStub(options?: {
  createTerminal?: (input: {
    cwd: string;
    name?: string;
    env?: Record<string, string>;
  }) => Promise<TerminalSession>;
}) {
  const terminals: Array<{
    id: string;
    cwd: string;
    name: string | undefined;
    env: Record<string, string> | undefined;
    sent: string[];
  }> = [];

  return {
    terminals,
    manager: {
      registerCwdEnv: vi.fn(),
      createTerminal: vi.fn(
        async (input: { cwd: string; name?: string; env?: Record<string, string> }) => {
          if (options?.createTerminal) {
            return options.createTerminal(input);
          }
          const sent: string[] = [];
          const terminal = {
            id: `terminal-${terminals.length + 1}`,
            name: input.name ?? "Terminal",
            cwd: input.cwd,
            hasOutput: () => true,
            subscribe: () => () => {},
            onExit: () => () => {},
            onCommandFinished: () => () => {},
            onTitleChange: () => () => {},
            onActivityChange: () => () => {},
            send: (message: { type: string; data: string }) => {
              if (message.type === "input") {
                sent.push(message.data);
              }
            },
            kill: () => {},
            killAndWait: async () => {},
            getSize: () => ({ rows: 1, cols: 1 }),
            getTitle: () => undefined,
            getActivity: () => null,
            setActivity: () => {},
            getExitInfo: () => null,
          } satisfies TerminalSession;
          terminals.push({
            id: terminal.id,
            cwd: input.cwd,
            name: input.name,
            env: input.env,
            sent,
          });
          return terminal;
        },
      ),
      validateTerminalActivityToken: vi.fn(() => "unknown"),
      getTerminals: vi.fn(async () => []),
      getTerminal: vi.fn(() => undefined),
      killTerminal: vi.fn(),
      killTerminalAndWait: vi.fn(async () => {}),
      setTerminalTitle: vi.fn(),
      setTerminalActivity: vi.fn(async () => false),
      getTerminalState: vi.fn(async () => null),
      captureTerminal: vi.fn(async () => ({ lines: [], totalLines: 0 })),
      listDirectories: vi.fn(() => []),
      killAll: vi.fn(),
      subscribeTerminalsChanged: vi.fn(() => () => {}),
      subscribeTerminalActivity: vi.fn(() => () => {}),
      subscribeTerminalWorkspaceContributionChanged: vi.fn(() => () => {}),
    } satisfies TerminalManager,
  };
}

function createWorkspaceDescriptor(input: {
  workspace: PersistedWorkspaceRecord;
  repoDir: string;
}): WorkspaceDescriptorPayload {
  return {
    id: input.workspace.workspaceId,
    projectId: input.workspace.projectId,
    projectDisplayName: path.basename(input.repoDir),
    projectRootPath: input.repoDir,
    workspaceDirectory: input.workspace.cwd,
    workspaceKind: "worktree",
    projectKind: "git",
    name: input.workspace.displayName,
    status: "done",
    activityAt: null,
    diffStat: null,
    scripts: [],
    gitRuntime: null,
    githubRuntime: null,
  };
}

function createPaseoWorktreeForTest(options: {
  paseoHome: string;
  events?: string[];
  github?: ForgeService;
  workspaces?: Map<string, PersistedWorkspaceRecord>;
}): CreatePaseoWorktreeFn {
  const projects = new Map<string, PersistedProjectRecord>();
  const workspaces = options.workspaces ?? new Map<string, PersistedWorkspaceRecord>();
  const github = options.github ?? createGitHubServiceStub();
  const workspaceGitService = new WorkspaceGitServiceImpl({
    logger: createLogger(),
    paseoHome: options.paseoHome,
    deps: {
      forgeOverrides: { github },
    },
  });
  const projectRegistry: ProjectRegistry = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => Array.from(projects.values()),
    get: async (projectId) => projects.get(projectId) ?? null,
    getOrCreateActiveByRoot: async (allocation) => {
      const existing = Array.from(projects.values()).find(
        (project) =>
          areEquivalentPaths(project.rootPath, allocation.rootPath) && !project.archivedAt,
      );
      if (existing) return existing;
      const project = createPersistedProjectRecord({
        projectId: `prj_test_${projects.size + 1}`,
        rootPath: allocation.rootPath,
        kind: allocation.kind,
        displayName: allocation.displayName,
        createdAt: allocation.timestamp,
        updatedAt: allocation.timestamp,
      });
      projects.set(project.projectId, project);
      return project;
    },
    upsert: async (record) => {
      options.events?.push(`project:${record.projectId}`);
      projects.set(record.projectId, record);
    },
    archive: async (projectId, archivedAt) => {
      const project = projects.get(projectId);
      if (project) projects.set(projectId, { ...project, archivedAt });
    },
    remove: async (projectId) => {
      projects.delete(projectId);
    },
  };
  const workspaceRegistry: WorkspaceRegistry = {
    initialize: async () => {},
    hasPersistedState: async () => true,
    ...workspaceReadsFromListAll,
    listAll: async () => Array.from(workspaces.values()),
    listActive: async () => Array.from(workspaces.values()).filter((w) => !w.archivedAt),
    get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
    update: async (workspaceId, updater) => {
      const workspace = workspaces.get(workspaceId);
      if (!workspace) return null;
      const updated = updater(workspace);
      workspaces.set(workspaceId, updated);
      return updated;
    },
    upsert: async (record) => {
      options.events?.push(`workspace:${record.workspaceId}`);
      workspaces.set(record.workspaceId, record);
    },
    archive: async (workspaceId, archivedAt) => {
      const workspace = workspaces.get(workspaceId);
      if (workspace) workspaces.set(workspaceId, { ...workspace, archivedAt });
    },
    remove: async (workspaceId) => {
      workspaces.delete(workspaceId);
    },
  };
  const workspaceProvisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async () => true,
    logger: createLogger(),
  });

  return (input) => {
    return createPaseoWorktreeService(input, {
      github,
      workspaceGitService,
      workspaceProvisioning,
    });
  };
}

describe("handlePaseoWorktreeListRequest", () => {
  test("lists worktrees through the workspace git service", async () => {
    const emitted: SessionOutboundMessage[] = [];
    const workspaceGitService = {
      listWorktrees: vi.fn().mockResolvedValue([
        {
          path: "/tmp/paseo-home/worktrees/repo/feature",
          createdAt: "2026-04-12T00:00:00.000Z",
          branchName: "feature",
          head: "abc123",
        },
      ]),
    };

    await handlePaseoWorktreeListRequest(
      {
        emit: (message) => emitted.push(message),
        paseoHome: "/tmp/paseo-home",
        workspaceGitService: workspaceGitService as unknown as WorkspaceGitService,
      },
      {
        type: "paseo_worktree_list_request",
        cwd: "/tmp/repo",
        requestId: "request-worktrees",
      },
    );

    expect(workspaceGitService.listWorktrees).toHaveBeenCalledTimes(1);
    expect(workspaceGitService.listWorktrees).toHaveBeenCalledWith("/tmp/repo");
    expect(emitted).toContainEqual({
      type: "paseo_worktree_list_response",
      payload: {
        worktrees: [
          {
            worktreePath: "/tmp/paseo-home/worktrees/repo/feature",
            createdAt: "2026-04-12T00:00:00.000Z",
            branchName: "feature",
            head: "abc123",
          },
        ],
        error: null,
        requestId: "request-worktrees",
      },
    });
  });
});

describe("create-agent worktree setup boundary", () => {
  test("blocked worktrees keep their workspace but skip setup and automatic terminals", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const setupMarker = path.join(tempDir, "setup-ran");
    const emitted: SessionOutboundMessage[] = [];
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: [`node -e "require('fs').writeFileSync('${setupMarker}', 'ran')"`],
          terminals: [{ command: "unsafe-terminal" }],
        },
      }),
    );

    await createPaseoWorktreeWorkflow(
      {
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForTest({ paseoHome }),
        warmWorkspaceGitData: async () => {},
        autoNameWorkspaceBranchForFirstAgent: () => {},
        assertWorkspaceAutomationAllowed: async () => {
          throw new WorkspaceAutomationBlockedError({
            kind: "change_request",
            forge: "github",
            number: 42,
            headRepository: "contributor/paseo",
          });
        },
        emitWorkspaceUpdateForWorkspaceId: async () => {},
        cacheWorkspaceSetupSnapshot: () => {},
        emit: (message) => emitted.push(message),
        sessionLogger: createLogger(),
        terminalManager: createTerminalManagerStub().manager,
        scriptRuntimeStore: null,
        projectConfigStore: createTestProjectConfigStore(),
        getDaemonTcpPort: null,
        getDaemonTcpHost: null,
        onScriptsChanged: null,
      },
      { cwd: repoDir, worktreeSlug: "blocked-fork", paseoHome },
    );

    expect(existsSync(setupMarker)).toBe(false);
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "workspace_setup_progress",
        payload: expect.objectContaining({ status: "blocked" }),
      }),
    );
  });

  test("runs no setup, script or teardown for an untrusted pull-ref head of the base repository", async () => {
    const setupMarker = "setup-ran";
    const teardownMarker = "teardown-ran";
    const writeMarker = (name: string) =>
      `node -e "require('fs').writeFileSync(require('path').join(process.env.PASEO_SOURCE_CHECKOUT_PATH, '${name}'), 'ran')"`;
    const { tempDir, repoDir } = createGitRepo({
      paseoConfig: {
        worktree: { setup: [writeMarker(setupMarker)], teardown: [writeMarker(teardownMarker)] },
        scripts: { app: { command: "echo app" } },
      },
    });
    const paseoHome = path.join(tempDir, ".paseo");
    const remoteDir = path.join(tempDir, "origin.git");
    execFileSync("git", ["clone", "--bare", repoDir, remoteDir], { stdio: "pipe" });
    execFileSync("git", [`--git-dir=${remoteDir}`, "update-ref", "refs/pull/123/head", "main"], {
      stdio: "pipe",
    });
    execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir, stdio: "pipe" });
    const github: ForgeService = {
      ...createGitHubServiceStub(),
      getPullRequestCheckoutTarget: async ({ number }) => ({
        number,
        baseRefName: "main",
        headRefName: `refs/pull/${number}/head`,
        headOwnerLogin: null,
        headRepositorySshUrl: null,
        headRepositoryUrl: null,
        isCrossRepository: false,
        headRefKind: "pull-ref",
        headTrust: { trusted: false, headRepository: "owner/repo" },
      }),
      buildPrLocalBranchName: ({ checkoutTarget }) => `pr-${checkoutTarget.number}`,
    };
    const workspaces = new Map<string, PersistedWorkspaceRecord>();
    const assertAutomationAllowed = (workspaceId: string) =>
      assertWorkspaceAutomationAllowedForWorkspace(
        { get: async (id) => workspaces.get(id) ?? null },
        workspaceId,
      );
    const setupPromises: Promise<void>[] = [];
    const terminals = createTerminalManagerStub();

    const checkout = await createPaseoWorktreeWorkflow(
      {
        paseoHome,
        createPaseoWorktree: createPaseoWorktreeForTest({ paseoHome, github, workspaces }),
        warmWorkspaceGitData: async () => {},
        autoNameWorkspaceBranchForFirstAgent: () => {},
        assertWorkspaceAutomationAllowed: assertAutomationAllowed,
        startWorkspaceSetup: (_workspaceId, operation) => {
          setupPromises.push(operation(new AbortController().signal));
        },
        emitWorkspaceUpdateForWorkspaceId: async () => {},
        cacheWorkspaceSetupSnapshot: () => {},
        emit: () => {},
        sessionLogger: createLogger(),
        terminalManager: terminals.manager,
        scriptRuntimeStore: null,
        projectConfigStore: createTestProjectConfigStore(),
        getDaemonTcpPort: null,
        getDaemonTcpHost: null,
        onScriptsChanged: null,
      },
      { cwd: repoDir, action: "checkout", githubPrNumber: 123, paseoHome },
    );
    // The workflow starts setup from a zero-delay timer; let it fire, then drain what it started.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await Promise.all(setupPromises);
    expect(setupPromises).toHaveLength(0);
    expect(existsSync(path.join(repoDir, setupMarker))).toBe(false);

    const scripts = createWorkspaceScriptsService({
      scriptRuntimeStore: new WorkspaceScriptRuntimeStore(),
      terminalManager: terminals.manager,
      projectConfigStore: createTestProjectConfigStore(),
      workspaceRegistry: { get: async (id) => workspaces.get(id) ?? null },
      workspaceRuntimeStore: { get: () => null },
      getDaemonTcpHost: null,
      resolveScriptHealth: null,
      getGlobalServicePorts: async () => undefined,
      lifecycle: null,
      logger: createLogger(),
      emit: () => {},
      publishStatusUpdate: () => {},
      spawnWorkspaceScript,
      assertAutomationAllowed,
    });
    await expect(
      scripts.launch({ workspaceId: checkout.workspace.workspaceId, scriptName: "app" }),
    ).rejects.toBeInstanceOf(WorkspaceAutomationBlockedError);
    expect(terminals.terminals).toEqual([]);

    const { workspaceId, untrustedSource } = checkout.workspace;
    const { worktreePath } = checkout.worktree;
    const activeWorkspaces = [
      {
        workspaceId,
        cwd: worktreePath,
        kind: "worktree" as const,
        worktreeRoot: worktreePath,
        isPaseoOwnedWorktree: true,
        mainRepoRoot: repoDir,
        untrustedSource,
      },
    ];
    await handlePaseoWorktreeArchiveRequest(
      {
        paseoHome,
        github,
        workspaceGitService: {
          listWorktrees: async () => [],
          invalidateWorktrees: () => {},
          scheduleRefreshForCwd: () => {},
        },
        agentManager: {
          listAgents: () => [],
          archiveAgent: async () => ({ archivedAt: new Date().toISOString() }),
          archiveSnapshot: async () => ({}),
        },
        agentStorage: createAgentStorageStub(),
        findWorkspaceIdForCwd: async () => workspaceId,
        listActiveWorkspaces: async () => activeWorkspaces,
        archiveWorkspaceRecord: createArchiveWorkspaceRecordMutator(activeWorkspaces, []),
        emit: () => {},
        emitWorkspaceUpdatesForWorkspaceIds: async () => {},
        markWorkspaceArchiving: () => {},
        clearWorkspaceArchiving: () => {},
        killTerminalsForWorkspace: async () => {},
        assertWorkspaceAutomationAllowed: assertAutomationAllowed,
        isCheckoutUntrusted: async () => false,
        projectConfigStore: createTestProjectConfigStore(),
        sessionLogger: createLogger(),
      },
      { type: "paseo_worktree_archive_request", requestId: "req-archive", worktreePath },
    );
    expect(existsSync(worktreePath)).toBe(false);
    expect(existsSync(path.join(repoDir, teardownMarker))).toBe(false);
  });

  test("blocks automatic setup when checking out or branching off a retained fork PR branch", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const setupMarker = path.join(tempDir, "setup-ran.txt");
    const setupScript = `node -e "require('fs').appendFileSync('${setupMarker.replace(/\\/g, "\\\\")}', process.cwd() + '\\n')"`;
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: [setupScript],
        },
      }),
    );
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "add paseo.json"], {
      cwd: repoDir,
      stdio: "pipe",
    });

    const forkRemoteDir = path.join(tempDir, "fork.git");
    const forkCommitTree = execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
      cwd: repoDir,
      stdio: "pipe",
    })
      .toString()
      .trim();
    const forkHead = execFileSync(
      "git",
      ["commit-tree", forkCommitTree, "-p", "HEAD", "-m", "fork commit"],
      { cwd: repoDir, stdio: "pipe" },
    )
      .toString()
      .trim();
    execFileSync("git", ["clone", "--bare", repoDir, forkRemoteDir], { stdio: "pipe" });
    execFileSync("git", ["push", forkRemoteDir, `${forkHead}:refs/heads/fork-pr`], {
      cwd: repoDir,
      stdio: "pipe",
    });

    const originRemoteDir = path.join(tempDir, "origin.git");
    execFileSync("git", ["clone", "--bare", repoDir, originRemoteDir], { stdio: "pipe" });
    execFileSync("git", ["push", originRemoteDir, `${forkHead}:refs/pull/526/head`], {
      cwd: repoDir,
      stdio: "pipe",
    });
    execFileSync("git", ["remote", "add", "origin", originRemoteDir], {
      cwd: repoDir,
      stdio: "pipe",
    });
    execFileSync("git", ["fetch", "origin"], { cwd: repoDir, stdio: "pipe" });

    const workspaces = new Map<string, PersistedWorkspaceRecord>();
    const projects = new Map<string, PersistedProjectRecord>();
    const github: ForgeService = {
      ...createGitHubServiceStub(),
      getPullRequestCheckoutTarget: async () => ({
        number: 526,
        baseRefName: "main",
        headRefName: "fork-pr",
        headOwnerLogin: "contributor",
        headRepositorySshUrl: forkRemoteDir,
        headRepositoryUrl: forkRemoteDir,
        isCrossRepository: true,
        headTrust: { trusted: false, headRepository: "contributor/fork" },
        checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/pull/526/head" }],
      }),
    };
    const workspaceGitService = new WorkspaceGitServiceImpl({
      logger: createLogger(),
      paseoHome,
      deps: { forgeOverrides: { github } },
    });
    const workspaceRegistry: WorkspaceRegistry = {
      initialize: async () => {},
      hasPersistedState: async () => true,
      ...workspaceReadsFromListAll,
      listAll: async () => Array.from(workspaces.values()),
      listActive: async () => Array.from(workspaces.values()).filter((w) => !w.archivedAt),
      get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
      update: async (workspaceId, updater) => {
        const current = workspaces.get(workspaceId);
        if (!current) return null;
        const next = updater(current);
        workspaces.set(workspaceId, next);
        return next;
      },
      upsert: async (record) => {
        workspaces.set(record.workspaceId, record);
      },
      archive: async (workspaceId, archivedAt) => {
        const current = workspaces.get(workspaceId);
        if (current) workspaces.set(workspaceId, { ...current, archivedAt });
      },
      remove: async (workspaceId) => {
        workspaces.delete(workspaceId);
      },
    };
    const projectRegistry: ProjectRegistry = {
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => Array.from(projects.values()),
      get: async (projectId) => projects.get(projectId) ?? null,
      getOrCreateActiveByRoot: async (allocation) => {
        const existing = Array.from(projects.values()).find((p) =>
          areEquivalentPaths(p.rootPath, allocation.rootPath),
        );
        if (existing) return existing;
        const created = createPersistedProjectRecord({
          projectId: `prj_${projects.size + 1}`,
          rootPath: allocation.rootPath,
          kind: allocation.kind,
          displayName: allocation.displayName,
          createdAt: allocation.timestamp,
          updatedAt: allocation.timestamp,
        });
        projects.set(created.projectId, created);
        return created;
      },
      upsert: async (record) => {
        projects.set(record.projectId, record);
      },
      archive: async () => {},
      remove: async () => {},
    };
    const workspaceProvisioning = createWorkspaceProvisioningService({
      unarchiveWorkspaceAgents: async () => {},
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      isDirectory: async () => true,
      logger: createLogger(),
    });
    const emitted: SessionOutboundMessage[] = [];
    const setupPromises: Promise<void>[] = [];

    const runWorkflow = (input: Parameters<typeof createPaseoWorktreeWorkflow>[1]) =>
      createPaseoWorktreeWorkflow(
        {
          paseoHome,
          createPaseoWorktree: (workflowInput) =>
            createPaseoWorktreeService(workflowInput, {
              github,
              workspaceGitService,
              workspaceProvisioning,
            }),
          warmWorkspaceGitData: async () => {},
          autoNameWorkspaceBranchForFirstAgent: () => {},
          assertWorkspaceAutomationAllowed: (workspaceId) =>
            assertWorkspaceAutomationAllowedForWorkspace(workspaceRegistry, workspaceId),
          startWorkspaceSetup: (_workspaceId, operation) => {
            setupPromises.push(operation(new AbortController().signal));
          },
          emitWorkspaceUpdateForWorkspaceId: async () => {},
          cacheWorkspaceSetupSnapshot: () => {},
          emit: (message) => emitted.push(message),
          sessionLogger: createLogger(),
          terminalManager: createTerminalManagerStub().manager,
          scriptRuntimeStore: null,
          projectConfigStore: createTestProjectConfigStore(),
          getDaemonTcpPort: null,
          getDaemonTcpHost: null,
          onScriptsChanged: null,
          lifecycle: null,
        },
        input,
      );

    const prCheckout = await runWorkflow({
      cwd: repoDir,
      action: "checkout",
      githubPrNumber: 526,
      paseoHome,
    });
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "workspace_setup_progress",
        payload: expect.objectContaining({
          workspaceId: prCheckout.workspace.workspaceId,
          status: "blocked",
        }),
      }),
    );
    expect(setupPromises).toHaveLength(0);
    expect(existsSync(setupMarker)).toBe(false);

    // Remove PR worktree, retaining contributor/fork-pr local branch.
    await deletePaseoWorktree({
      cwd: repoDir,
      worktreePath: prCheckout.worktree.worktreePath,
      paseoHome,
      untrusted: true,
      projectConfigStore: createTestProjectConfigStore(),
    });

    const rechecked = await runWorkflow({
      cwd: repoDir,
      action: "checkout",
      refName: "contributor/fork-pr",
      worktreeSlug: "rechecked-fork-pr",
      paseoHome,
    });
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "workspace_setup_progress",
        payload: expect.objectContaining({
          workspaceId: rechecked.workspace.workspaceId,
          status: "blocked",
        }),
      }),
    );
    expect(setupPromises).toHaveLength(0);
    expect(existsSync(setupMarker)).toBe(false);
    expect(rechecked.workspace.untrustedSource).toBeDefined();

    const branchedOff = await runWorkflow({
      cwd: repoDir,
      action: "branch-off",
      refName: "contributor/fork-pr",
      branchName: "fork-followup",
      worktreeSlug: "fork-followup",
      paseoHome,
    });
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "workspace_setup_progress",
        payload: expect.objectContaining({
          workspaceId: branchedOff.workspace.workspaceId,
          status: "blocked",
        }),
      }),
    );
    expect(setupPromises).toHaveLength(0);
    expect(existsSync(setupMarker)).toBe(false);
    expect(branchedOff.workspace.untrustedSource).toBeDefined();

    // Ordinary non-fork local branch runs worktree.setup normally.
    execFileSync("git", ["branch", "trusted-branch", "main"], { cwd: repoDir, stdio: "pipe" });
    const trusted = await runWorkflow({
      cwd: repoDir,
      action: "checkout",
      refName: "trusted-branch",
      worktreeSlug: "trusted-branch",
      paseoHome,
    });
    await expect.poll(() => existsSync(setupMarker), { timeout: 5000 }).toBe(true);
    await Promise.all(setupPromises.splice(0));
    expect(trusted.workspace.untrustedSource).toBeUndefined();
    expect(readFileSync(setupMarker, "utf8")).toContain("trusted-branch");
  });
});

function createAgentStorageStub(): Pick<AgentStorage, "listAll"> {
  return {
    listAll: async (): Promise<StoredAgentRecord[]> => [],
  };
}

function createArchiveWorkspaceRecordMutator(
  activeWorkspaces: Array<{
    workspaceId: string;
    cwd: string;
    kind: "worktree" | "local_checkout" | "directory";
  }>,
  archivedWorkspaceRecords: string[],
) {
  return async (id: string) => {
    archivedWorkspaceRecords.push(id);
    const index = activeWorkspaces.findIndex((workspace) => workspace.workspaceId === id);
    if (index !== -1) {
      activeWorkspaces.splice(index, 1);
    }
  };
}

function createGitRepo(options?: { paseoConfig?: Record<string, unknown> }) {
  const tempDir = createTempDirSync("worktree-session-test-");
  const repoDir = path.join(tempDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  if (options?.paseoConfig) {
    writeFileSync(path.join(repoDir, "paseo.json"), JSON.stringify(options.paseoConfig, null, 2));
  }
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  return { tempDir, repoDir };
}

function createGitHubPrRemoteRepo() {
  const { tempDir, repoDir } = createGitRepo();
  const featureBranch = "feature/review-pr";
  execFileSync("git", ["checkout", "-b", featureBranch], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "review branch\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "review branch"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  const featureSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, stdio: "pipe" })
    .toString()
    .trim();
  execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["branch", "-D", featureBranch], { cwd: repoDir, stdio: "pipe" });

  const remoteDir = path.join(tempDir, "remote.git");
  execFileSync("git", ["clone", "--bare", repoDir, remoteDir], {
    stdio: "pipe",
  });
  execFileSync("git", [`--git-dir=${remoteDir}`, "update-ref", "refs/pull/123/head", featureSha], {
    stdio: "pipe",
  });
  execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["fetch", "origin"], { cwd: repoDir, stdio: "pipe" });

  return { tempDir, repoDir };
}

describe("runWorktreeSetupInBackground", () => {
  const cleanupPaths: string[] = [];
  let stopSetup: (() => Promise<void>) | undefined;

  afterEach(async () => {
    await stopSetup?.();
    stopSetup = undefined;
    for (const target of cleanupPaths.splice(0)) {
      removeTempDirSync(target);
    }
  });

  function startSubdirectorySetup(command: string) {
    const tempDir = createTempDirSync("worktree-setup-test-", { cleanup: "manual" });
    cleanupPaths.push(tempDir);
    const repoDir = path.join(tempDir, "source");
    const sourceWorkspaceCwd = path.join(repoDir, "packages", "app");
    const worktree: WorktreeConfig = {
      branchName: "feature-subdirectory-setup",
      worktreePath: path.join(tempDir, "worktree"),
    };
    const workspaceCwd = path.join(worktree.worktreePath, "packages", "app");
    // Setup consumes an existing workspace. Git creation is covered by the workflow tests.
    mkdirSync(sourceWorkspaceCwd, { recursive: true });
    mkdirSync(workspaceCwd, { recursive: true });
    execFileSync("git", ["init", "-b", worktree.branchName], {
      cwd: worktree.worktreePath,
      stdio: "pipe",
    });
    writeFileSync(
      path.join(workspaceCwd, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: [command],
        },
      }),
    );
    const paseoHome = path.join(tempDir, ".paseo");

    const controller = new AbortController();
    const completion = runWorktreeSetupInBackground(
      {
        paseoHome,
        emitWorkspaceUpdateForWorkspaceId: async () => {},
        cacheWorkspaceSetupSnapshot: () => {},
        emit: () => {},
        sessionLogger: createLogger(),
        terminalManager: null,
        projectConfigStore: createTestProjectConfigStore(),
      },
      {
        requestCwd: sourceWorkspaceCwd,
        repoRoot: repoDir,
        workspaceId: "ws-subdirectory-setup",
        worktree,
        shouldBootstrap: true,
        slug: "feature-subdirectory-setup",
        worktreePath: worktree.worktreePath,
        workspaceCwd,
      },
      controller.signal,
    );
    const stop = async () => {
      controller.abort();
      await completion;
    };
    stopSetup = stop;
    return { tempDir, workspaceCwd, worktreePath: worktree.worktreePath, completion, stop };
  }

  test("runs setup from an exact workspace subdirectory", async () => {
    const setup = startSubdirectorySetup("pwd > setup-cwd.txt");
    await setup.completion;

    expect(existsSync(path.join(setup.workspaceCwd, "setup-cwd.txt"))).toBe(true);
    expect(existsSync(path.join(setup.worktreePath, "setup-cwd.txt"))).toBe(false);
  });

  test("teardown stops unfinished setup before removing its workspace", async ({
    onTestFinished,
  }) => {
    const setup = startSubdirectorySetup(
      `node -e "require('fs').writeFileSync('setup-pid.txt', String(process.pid)); setInterval(()=>{},1000)"`,
    );
    let pid = 0;
    const probeChild = () => process.kill(pid, 0);
    onTestFinished(async () => {
      try {
        expect(pid).toBeGreaterThan(0);
        expect(existsSync(setup.tempDir)).toBe(false);
        expect(probeChild).toThrow(expect.objectContaining({ code: "ESRCH" }));
      } finally {
        // Keep a failing cleanup regression from leaking its deliberately live child.
        await setup.stop();
      }
    });
    await expect
      .poll(
        () => {
          try {
            pid = Number(readFileSync(path.join(setup.workspaceCwd, "setup-pid.txt"), "utf8"));
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            pid = 0;
          }
          return pid;
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0);
  });

  test("emits running then completed snapshots for no-setup workspaces without auto-starting scripts", async () => {
    const { tempDir, repoDir } = createGitRepo({
      paseoConfig: {
        scripts: {
          web: {
            command: "npm run dev",
          },
        },
      },
    });

    const paseoHome = path.join(tempDir, ".paseo");
    const createdWorktree = await createLegacyWorktreeForTest({
      branchName: "feature-no-setup",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "feature-no-setup",

      paseoHome,
    });
    const worktreePath = createdWorktree.worktreePath;
    const emitted: SessionOutboundMessage[] = [];
    const snapshots = new Map<string, unknown>();
    const logger = createLogger();
    const terminalManager = createTerminalManagerStub();
    const emitWorkspaceUpdateForWorkspaceId = vi.fn(async () => {});

    await runWorktreeSetupInBackground(
      {
        paseoHome,
        emitWorkspaceUpdateForWorkspaceId,
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) =>
          snapshots.set(workspaceId, snapshot),
        emit: (message) => emitted.push(message),
        sessionLogger: logger,
        terminalManager: terminalManager.manager,
        projectConfigStore: createTestProjectConfigStore(),
      },
      {
        requestCwd: repoDir,
        repoRoot: repoDir,
        workspaceId: "42",
        worktree: {
          branchName: "feature-no-setup",
          worktreePath,
        },
        shouldBootstrap: true,
        slug: "feature-no-setup",
        worktreePath,
      },
    );

    const progressMessages = emitted.filter(
      (message): message is Extract<SessionOutboundMessage, { type: "workspace_setup_progress" }> =>
        message.type === "workspace_setup_progress",
    );
    expect(progressMessages).toHaveLength(2);
    expect(progressMessages[0]?.payload).toMatchObject({
      workspaceId: "42",
      status: "running",
      error: null,
      detail: {
        type: "worktree_setup",
        worktreePath,
        branchName: "feature-no-setup",
        log: "",
        commands: [],
      },
    });
    expect(progressMessages[1]?.payload).toMatchObject({
      workspaceId: "42",
      status: "completed",
      error: null,
      detail: {
        type: "worktree_setup",
        worktreePath,
        branchName: "feature-no-setup",
        log: "",
        commands: [],
      },
    });
    expect(snapshots.get("42")).toMatchObject({
      status: "completed",
      error: null,
      detail: {
        type: "worktree_setup",
        worktreePath,
        branchName: "feature-no-setup",
        log: "",
        commands: [],
      },
    });

    expect(terminalManager.terminals).toHaveLength(0);
    expect(emitWorkspaceUpdateForWorkspaceId).toHaveBeenCalledWith("42");
  });

  test("keeps the workspace available and emits a failed snapshot when setup cannot start", async () => {
    const { tempDir, repoDir } = createGitRepo();

    writeFileSync(path.join(repoDir, "paseo.json"), "{ invalid json\n");
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "broken config"], {
      cwd: repoDir,
      stdio: "pipe",
    });

    const paseoHome = path.join(tempDir, ".paseo");
    const createdWorktree = await createLegacyWorktreeForTest({
      branchName: "broken-feature",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "broken-feature",

      paseoHome,
    });
    const worktreePath = createdWorktree.worktreePath;
    const emitted: SessionOutboundMessage[] = [];
    const snapshots = new Map<string, unknown>();
    const logger = createLogger();
    const emitWorkspaceUpdateForWorkspaceId = vi.fn(async () => {});
    const workspaceId = "ws-broken-feature";

    await runWorktreeSetupInBackground(
      {
        paseoHome,
        emitWorkspaceUpdateForWorkspaceId,
        cacheWorkspaceSetupSnapshot: (snapshotWorkspaceId, snapshot) =>
          snapshots.set(snapshotWorkspaceId, snapshot),
        emit: (message) => emitted.push(message),
        sessionLogger: logger,
        terminalManager: null,
        projectConfigStore: createTestProjectConfigStore(),
      },
      {
        requestCwd: repoDir,
        repoRoot: repoDir,
        workspaceId,
        worktree: {
          branchName: "broken-feature",
          worktreePath,
        },
        shouldBootstrap: true,
        slug: "broken-feature",
        worktreePath,
      },
    );

    const progressMessages = emitted.filter(
      (message): message is Extract<SessionOutboundMessage, { type: "workspace_setup_progress" }> =>
        message.type === "workspace_setup_progress",
    );
    expect(progressMessages).toHaveLength(2);
    expect(progressMessages[0]?.payload.status).toBe("running");
    expect(progressMessages[0]?.payload.error).toBeNull();
    expect(progressMessages[1]?.payload.status).toBe("failed");
    expect(progressMessages[1]?.payload.error).toMatch(
      /Failed to parse paseo\.json at .*paseo\.json/,
    );
    expect(progressMessages[1]?.payload.detail.commands).toEqual([]);
    expect(snapshots.get(workspaceId)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/Failed to parse paseo\.json at .*paseo\.json/),
    });
    expect(existsSync(worktreePath)).toBe(true);
    expect(existsSync(path.join(worktreePath, "paseo.json"))).toBe(true);
    expect(emitWorkspaceUpdateForWorkspaceId).toHaveBeenCalledWith(workspaceId);
  });

  // POSIX-only: setup command is hardcoded to sh, printf, and sleep.
  test.skipIf(isPlatform("win32"))(
    "emits running setup snapshots before completed for real setup commands",
    async () => {
      const { tempDir, repoDir } = createGitRepo({
        paseoConfig: {
          worktree: {
            setup: ["sh -c \"printf 'phase-one\\\\n'; sleep 0.1; printf 'phase-two\\\\n'\""],
          },
        },
      });

      const paseoHome = path.join(tempDir, ".paseo");
      const createdWorktree = await createLegacyWorktreeForTest({
        branchName: "feature-running-setup",
        cwd: repoDir,
        baseBranch: "main",
        worktreeSlug: "feature-running-setup",

        paseoHome,
      });
      const worktreePath = createdWorktree.worktreePath;
      const emitted: SessionOutboundMessage[] = [];
      const snapshots = new Map<string, unknown>();
      const logger = createLogger();
      const emitWorkspaceUpdateForWorkspaceId = vi.fn(async () => {});

      await runWorktreeSetupInBackground(
        {
          paseoHome,
          emitWorkspaceUpdateForWorkspaceId,
          cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) =>
            snapshots.set(workspaceId, snapshot),
          emit: (message) => emitted.push(message),
          sessionLogger: logger,
          terminalManager: null,
          projectConfigStore: createTestProjectConfigStore(),
        },
        {
          requestCwd: repoDir,
          repoRoot: repoDir,
          workspaceId: "43",
          worktree: {
            branchName: "feature-running-setup",
            worktreePath,
          },
          shouldBootstrap: true,
          slug: "feature-running-setup",
          worktreePath,
        },
      );

      const progressMessages = emitted.filter(
        (
          message,
        ): message is Extract<SessionOutboundMessage, { type: "workspace_setup_progress" }> =>
          message.type === "workspace_setup_progress",
      );
      expect(progressMessages.length).toBeGreaterThan(1);
      expect(progressMessages[0]?.payload).toMatchObject({
        workspaceId: "43",
        status: "running",
        error: null,
        detail: {
          type: "worktree_setup",
          worktreePath,
          branchName: "feature-running-setup",
          log: "",
          commands: [],
        },
      });
      expect(progressMessages.at(-1)?.payload.status).toBe("completed");

      const runningMessages = progressMessages.filter(
        (message) => message.payload.status === "running",
      );
      expect(runningMessages.length).toBeGreaterThan(0);
      expect(
        progressMessages.findIndex((message) => message.payload.status === "running"),
      ).toBeLessThan(
        progressMessages.findIndex((message) => message.payload.status === "completed"),
      );

      const setupOutputMessage = runningMessages.find((message) =>
        message.payload.detail.commands[0]?.log.includes("phase-one"),
      );
      expect(setupOutputMessage?.payload.detail.log).toBe("");
      expect(setupOutputMessage?.payload.detail.commands[0]).toMatchObject({
        index: 1,
        command: "sh -c \"printf 'phase-one\\\\n'; sleep 0.1; printf 'phase-two\\\\n'\"",
        log: expect.stringContaining("phase-one"),
        status: "running",
      });

      expect(progressMessages.at(-1)?.payload).toMatchObject({
        workspaceId: "43",
        status: "completed",
        error: null,
        detail: {
          type: "worktree_setup",
          worktreePath,
          branchName: "feature-running-setup",
        },
      });
      expect(progressMessages.at(-1)?.payload.detail.log).toBe("");
      expect(progressMessages.at(-1)?.payload.detail.commands[0]).toMatchObject({
        index: 1,
        command: "sh -c \"printf 'phase-one\\\\n'; sleep 0.1; printf 'phase-two\\\\n'\"",
        log: expect.stringContaining("phase-two"),
        status: "completed",
        exitCode: 0,
      });
      expect(snapshots.get("43")).toMatchObject({
        status: "completed",
        error: null,
      });
    },
  );

  test("emits completed when reusing an existing worktree without bootstrapping or auto-starting scripts", async () => {
    const { tempDir, repoDir } = createGitRepo({
      paseoConfig: {
        worktree: {
          setup: ["printf 'ran' > setup-ran.txt"],
        },
        scripts: {
          web: {
            command: "npm run dev",
          },
        },
      },
    });

    const paseoHome = path.join(tempDir, ".paseo");
    const existingWorktree = await createLegacyWorktreeForTest({
      branchName: "reused-worktree",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "reused-worktree",

      paseoHome,
    });

    const emitted: SessionOutboundMessage[] = [];
    const snapshots = new Map<string, unknown>();
    const logger = createLogger();
    const terminalManager = createTerminalManagerStub();
    const emitWorkspaceUpdateForWorkspaceId = vi.fn(async () => {});

    await runWorktreeSetupInBackground(
      {
        paseoHome,
        emitWorkspaceUpdateForWorkspaceId,
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) =>
          snapshots.set(workspaceId, snapshot),
        emit: (message) => emitted.push(message),
        sessionLogger: logger,
        terminalManager: terminalManager.manager,
        projectConfigStore: createTestProjectConfigStore(),
      },
      {
        requestCwd: repoDir,
        repoRoot: repoDir,
        workspaceId: "44",
        worktree: {
          branchName: "reused-worktree",
          worktreePath: existingWorktree.worktreePath,
        },
        shouldBootstrap: false,
        slug: "reused-worktree",
        worktreePath: existingWorktree.worktreePath,
      },
    );

    const progressMessages = emitted.filter(
      (message): message is Extract<SessionOutboundMessage, { type: "workspace_setup_progress" }> =>
        message.type === "workspace_setup_progress",
    );
    expect(progressMessages).toHaveLength(2);
    expect(progressMessages[0]?.payload).toMatchObject({
      workspaceId: "44",
      status: "running",
      error: null,
    });
    expect(progressMessages[1]?.payload).toMatchObject({
      workspaceId: "44",
      status: "completed",
      error: null,
      detail: {
        type: "worktree_setup",
        worktreePath: existingWorktree.worktreePath,
        branchName: "reused-worktree",
        log: "",
        commands: [],
      },
    });
    expect(terminalManager.terminals).toHaveLength(0);
    expect(readFileSync(path.join(existingWorktree.worktreePath, "README.md"), "utf8")).toContain(
      "hello",
    );
    expect(() =>
      readFileSync(path.join(existingWorktree.worktreePath, "setup-ran.txt"), "utf8"),
    ).toThrow();
    expect(snapshots.get("44")).toMatchObject({
      status: "completed",
      error: null,
    });
    expect(emitWorkspaceUpdateForWorkspaceId).toHaveBeenCalledWith("44");
  });

  test("keeps setup completed without attempting script launch afterward", async () => {
    const { tempDir, repoDir } = createGitRepo({
      paseoConfig: {
        scripts: {
          web: {
            command: "npm run dev",
          },
        },
      },
    });

    const paseoHome = path.join(tempDir, ".paseo");
    const createdWorktree = await createLegacyWorktreeForTest({
      branchName: "feature-service-failure",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "feature-service-failure",

      paseoHome,
    });
    const worktreePath = createdWorktree.worktreePath;
    const emitted: SessionOutboundMessage[] = [];
    const snapshots = new Map<string, unknown>();
    const logger = createLogger();
    const terminalManager = createTerminalManagerStub({
      createTerminal: async () => {
        throw new Error("terminal spawn failed");
      },
    });
    const emitWorkspaceUpdateForWorkspaceId = vi.fn(async () => {});

    await runWorktreeSetupInBackground(
      {
        paseoHome,
        emitWorkspaceUpdateForWorkspaceId,
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) =>
          snapshots.set(workspaceId, snapshot),
        emit: (message) => emitted.push(message),
        sessionLogger: logger,
        terminalManager: terminalManager.manager,
        projectConfigStore: createTestProjectConfigStore(),
      },
      {
        requestCwd: repoDir,
        repoRoot: repoDir,
        workspaceId: "45",
        worktree: {
          branchName: "feature-service-failure",
          worktreePath,
        },
        shouldBootstrap: true,
        slug: "feature-service-failure",
        worktreePath,
      },
    );

    const progressMessages = emitted.filter(
      (message): message is Extract<SessionOutboundMessage, { type: "workspace_setup_progress" }> =>
        message.type === "workspace_setup_progress",
    );
    expect(progressMessages).toHaveLength(2);
    expect(progressMessages[0]?.payload.status).toBe("running");
    expect(progressMessages[0]?.payload.error).toBeNull();
    expect(progressMessages[1]?.payload.status).toBe("completed");
    expect(progressMessages[1]?.payload.error).toBeNull();
    expect(
      emitted.some(
        (message) =>
          message.type === "workspace_setup_progress" && message.payload.status === "failed",
      ),
    ).toBe(false);
    expect(logger.error).not.toHaveBeenCalledWith(
      expect.anything(),
      "Failed to spawn worktree scripts after workspace setup completed",
    );
    expect(terminalManager.terminals).toHaveLength(0);
    expect(snapshots.get("45")).toMatchObject({
      status: "completed",
      error: null,
    });
    expect(emitWorkspaceUpdateForWorkspaceId).toHaveBeenCalledWith("45");
  });

  test("does not auto-start scripts in socket mode", async () => {
    const { tempDir, repoDir } = createGitRepo({
      paseoConfig: {
        scripts: {
          web: {
            command: "npm run dev",
          },
        },
      },
    });

    const paseoHome = path.join(tempDir, ".paseo");
    const createdWorktree = await createLegacyWorktreeForTest({
      branchName: "feature-socket-mode",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "feature-socket-mode",

      paseoHome,
    });
    const worktreePath = createdWorktree.worktreePath;
    const emitted: SessionOutboundMessage[] = [];
    const snapshots = new Map<string, unknown>();
    const logger = createLogger();
    const terminalManager = createTerminalManagerStub();
    const emitWorkspaceUpdateForWorkspaceId = vi.fn(async () => {});

    await runWorktreeSetupInBackground(
      {
        paseoHome,
        emitWorkspaceUpdateForWorkspaceId,
        cacheWorkspaceSetupSnapshot: (workspaceId, snapshot) =>
          snapshots.set(workspaceId, snapshot),
        emit: (message) => emitted.push(message),
        sessionLogger: logger,
        terminalManager: terminalManager.manager,
        projectConfigStore: createTestProjectConfigStore(),
      },
      {
        requestCwd: repoDir,
        repoRoot: repoDir,
        workspaceId: "46",
        worktree: {
          branchName: "feature-socket-mode",
          worktreePath,
        },
        shouldBootstrap: true,
        slug: "feature-socket-mode",
        worktreePath,
      },
    );

    expect(terminalManager.terminals).toHaveLength(0);
    expect(snapshots.get("46")).toMatchObject({
      status: "completed",
      error: null,
    });
    expect(emitWorkspaceUpdateForWorkspaceId).toHaveBeenCalledWith("46");
  });

  test("returns the cached workspace setup snapshot for status requests", async () => {
    const emitted: SessionOutboundMessage[] = [];
    const snapshots = new Map([
      [
        "ws-feature-a",
        {
          status: "completed",
          detail: {
            type: "worktree_setup",
            worktreePath: "/repo/.paseo/worktrees/feature-a",
            branchName: "feature-a",
            log: "done",
            commands: [],
          },
          error: null,
        },
      ],
    ]);

    await handleWorkspaceSetupStatusRequest(
      {
        emit: (message) => emitted.push(message),
        workspaceSetupSnapshots: snapshots,
        getWorkspace: async () => null,
      },
      {
        type: "workspace_setup_status_request",
        workspaceId: "ws-feature-a",
        requestId: "req-status",
      },
    );

    expect(emitted).toContainEqual({
      type: "workspace_setup_status_response",
      payload: {
        requestId: "req-status",
        workspaceId: "ws-feature-a",
        snapshot: {
          status: "completed",
          detail: {
            type: "worktree_setup",
            worktreePath: "/repo/.paseo/worktrees/feature-a",
            branchName: "feature-a",
            log: "done",
            commands: [],
          },
          error: null,
        },
      },
    });
  });

  test("returns null when no cached workspace setup snapshot exists", async () => {
    const emitted: SessionOutboundMessage[] = [];

    await handleWorkspaceSetupStatusRequest(
      {
        emit: (message) => emitted.push(message),
        workspaceSetupSnapshots: new Map(),
        getWorkspace: async () => null,
      },
      {
        type: "workspace_setup_status_request",
        workspaceId: "ws-missing",
        requestId: "req-missing",
      },
    );

    expect(emitted).toContainEqual({
      type: "workspace_setup_status_response",
      payload: {
        requestId: "req-missing",
        workspaceId: "ws-missing",
        snapshot: null,
      },
    });
  });

  test("reports persisted fork provenance as blocked after restart", async () => {
    const emitted: SessionOutboundMessage[] = [];
    await handleWorkspaceSetupStatusRequest(
      {
        emit: (message) => emitted.push(message),
        workspaceSetupSnapshots: new Map(),
        getWorkspace: async () =>
          ({
            workspaceId: "ws-fork",
            cwd: "/repo/fork",
            worktreeRoot: "/repo/fork",
            branch: "fork-branch",
            untrustedSource: {
              kind: "change_request",
              forge: "github",
              number: 42,
              headRepository: "contributor/paseo",
            },
          }) as PersistedWorkspaceRecord,
      },
      {
        type: "workspace_setup_status_request",
        workspaceId: "ws-fork",
        requestId: "req-blocked",
      },
    );

    expect(emitted[0]).toMatchObject({
      type: "workspace_setup_status_response",
      payload: {
        snapshot: {
          status: "blocked",
          blockedSource: { number: 42, headRepository: "contributor/paseo" },
        },
      },
    });
  });

  test("run setup clears the block and starts the existing setup runtime once", async () => {
    const tempDir = createTempDirSync("workspace-setup-run-");
    execFileSync("git", ["init", "-b", "fork-branch"], { cwd: tempDir, stdio: "ignore" });
    const setupMarker = path.join(tempDir, "setup-ran");
    writeFileSync(
      path.join(tempDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: [`node -e "require('fs').writeFileSync('setup-ran', 'ran')"`],
          terminals: [{ command: "start-preview" }],
        },
      }),
    );
    const emitted: SessionOutboundMessage[] = [];
    let blocked = true;
    const operations: Array<(signal: AbortSignal) => Promise<void>> = [];
    const workspace = {
      workspaceId: "ws-fork",
      cwd: tempDir,
      worktreeRoot: tempDir,
      branch: "fork-branch",
      mainRepoRoot: tempDir,
      archivedAt: null,
    } as PersistedWorkspaceRecord;
    const terminalManager = createTerminalManagerStub();
    const dependencies = {
      getWorkspace: async () => workspace,
      clearAutomationBlock: async () => {
        if (!blocked) return false;
        blocked = false;
        return true;
      },
      startWorkspaceSetup: (
        _workspaceId: string,
        operation: (signal: AbortSignal) => Promise<void>,
      ) => operations.push(operation),
      emitWorkspaceUpdateForWorkspaceId: vi.fn(async () => {}),
      cacheWorkspaceSetupSnapshot: vi.fn(),
      emit: (message: SessionOutboundMessage) => emitted.push(message),
      sessionLogger: createLogger(),
      terminalManager: terminalManager.manager,
      scriptRuntimeStore: null,
      projectConfigStore: createTestProjectConfigStore(),
      getDaemonTcpPort: null,
      getDaemonTcpHost: null,
      onScriptsChanged: null,
    };

    await handleWorkspaceSetupRunRequest(dependencies, {
      type: "workspace.setup.run.request",
      workspaceId: "ws-fork",
      requestId: "req-run-1",
    });
    await handleWorkspaceSetupRunRequest(dependencies, {
      type: "workspace.setup.run.request",
      workspaceId: "ws-fork",
      requestId: "req-run-2",
    });

    expect(operations).toHaveLength(1);
    await operations[0]!(new AbortController().signal);
    expect(readFileSync(setupMarker, "utf8")).toBe("ran");
    expect(terminalManager.terminals[0]?.sent).toEqual(["start-preview\r"]);
    expect(emitted.filter((message) => message.type === "workspace.setup.run.response")).toEqual([
      {
        type: "workspace.setup.run.response",
        payload: { requestId: "req-run-1", workspaceId: "ws-fork", started: true, error: null },
      },
      {
        type: "workspace.setup.run.response",
        payload: { requestId: "req-run-2", workspaceId: "ws-fork", started: false, error: null },
      },
    ]);
  });
});

describe("handleCreatePaseoWorktreeRequest", () => {
  test("checks out the GitHub PR branch when githubPrNumber is supplied", async () => {
    const { tempDir, repoDir } = createGitHubPrRemoteRepo();

    const emitted: SessionOutboundMessage[] = [];
    const logger = createLogger();
    const paseoHome = path.join(tempDir, ".paseo");

    await handleCreatePaseoWorktreeRequest(
      {
        paseoHome,
        describeWorkspaceRecord: async (result) =>
          createWorkspaceDescriptor({ workspace: result.workspace, repoDir }),
        emit: (message) => emitted.push(message),
        sessionLogger: logger,
        createPaseoWorktreeWorkflow: createWorkflowForRequestTest({ paseoHome }),
      },
      {
        type: "create_paseo_worktree_request",
        requestId: "req-pr-worktree",
        cwd: repoDir,
        worktreeSlug: "review-pr-123",
        action: "checkout",
        githubPrNumber: 123,
        refName: "feature/review-pr",
      },
    );

    const response = emitted.find(
      (
        message,
      ): message is Extract<SessionOutboundMessage, { type: "create_paseo_worktree_response" }> =>
        message.type === "create_paseo_worktree_response",
    );

    expect(response?.payload.error).toBeNull();
    expect(response?.payload.workspace?.workspaceDirectory).toBeTruthy();

    const worktreePath = response?.payload.workspace?.workspaceDirectory;
    expect(worktreePath).toBeTruthy();
    if (!worktreePath) {
      return;
    }

    const branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: worktreePath,
      stdio: "pipe",
    })
      .toString()
      .trim();
    expect(branch).toBe("feature/review-pr");

    const readme = readFileSync(path.join(worktreePath, "README.md"), "utf8");
    expect(readme).toContain("review branch");
  });
});

describe("handleCreatePaseoWorktreeRequest", () => {
  test("registers a pending workspace and emits a successful create response", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const emitted: SessionOutboundMessage[] = [];
    const events: string[] = [];

    await handleCreatePaseoWorktreeRequest(
      {
        paseoHome,
        sessionLogger: createLogger(),
        emit: (message) => emitted.push(message),
        createPaseoWorktreeWorkflow: createWorkflowForRequestTest({
          paseoHome,
          createPaseoWorktree: createPaseoWorktreeForTest({ paseoHome, events }),
        }),
        describeWorkspaceRecord: vi.fn(async (result) => ({
          id: result.workspace.workspaceId,
          projectId: result.workspace.projectId,
          projectDisplayName: path.basename(repoDir),
          projectRootPath: repoDir,
          projectKind: "git",
          workspaceKind: "worktree",
          name: "single-call",
          status: "done",
          activityAt: null,
          diffStat: { additions: 0, deletions: 0 },
          scripts: [],
          gitRuntime: {
            currentBranch: "single-call",
            remoteUrl: null,
            isPaseoOwnedWorktree: true,
            isDirty: false,
            aheadBehind: null,
            aheadOfOrigin: null,
            behindOfOrigin: null,
          },
          githubRuntime: null,
        })),
      },
      {
        type: "create_paseo_worktree_request",
        cwd: repoDir,
        worktreeSlug: "single-call",
        requestId: "req-single-call",
      },
    );

    expect(events.some((event) => event.startsWith("workspace:"))).toBe(true);
    const response = emitted.find(
      (
        message,
      ): message is Extract<SessionOutboundMessage, { type: "create_paseo_worktree_response" }> =>
        message.type === "create_paseo_worktree_response",
    );
    expect(response?.payload.error).toBeNull();
  });

  test("creates the worktree before emitting the response", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const emitted: SessionOutboundMessage[] = [];
    const backgroundWork = vi.fn(async () => {});
    const warmWorkspaceGitData = vi.fn(async () => {});
    let registeredWorktreePath: string | null = null;

    await handleCreatePaseoWorktreeRequest(
      {
        paseoHome,
        sessionLogger: createLogger(),
        emit: (message) => emitted.push(message),
        createPaseoWorktreeWorkflow: createWorkflowForRequestTest({
          paseoHome,
          createPaseoWorktree: async (input) => {
            const result = await createPaseoWorktreeForTest({ paseoHome })(input);
            expect(existsSync(result.worktree.worktreePath)).toBe(true);
            registeredWorktreePath = result.worktree.worktreePath;
            return result;
          },
          warmWorkspaceGitData,
          onSetupStarted: backgroundWork,
        }),
        describeWorkspaceRecord: vi.fn(async (result) =>
          createWorkspaceDescriptor({ workspace: result.workspace, repoDir }),
        ),
      },
      {
        type: "create_paseo_worktree_request",
        cwd: repoDir,
        worktreeSlug: "response-after-create",
        requestId: "req-1",
      },
    );

    const response = emitted.find(
      (
        message,
      ): message is Extract<SessionOutboundMessage, { type: "create_paseo_worktree_response" }> =>
        message.type === "create_paseo_worktree_response",
    );
    expect(response?.payload.error).toBeNull();
    expect(response?.payload.workspace?.id).toBeTruthy();
    expect(emitted.map((message) => message.type).slice(0, 2)).toEqual([
      "create_paseo_worktree_response",
      "workspace_update",
    ]);
    const workspaceUpdate = emitted[1];
    expect(workspaceUpdate).toMatchObject({
      type: "workspace_update",
      payload: {
        kind: "upsert",
        workspace: response?.payload.workspace,
      },
    });
    expect(registeredWorktreePath).toBeTruthy();
    expect(existsSync(registeredWorktreePath!)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warmWorkspaceGitData).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: response?.payload.workspace?.id,
        cwd: registeredWorktreePath,
      }),
    );
    const backgroundInput = backgroundWork.mock.calls[0]?.[0];
    expect(backgroundInput).toEqual(
      expect.objectContaining({
        requestCwd: repoDir,
        worktree: {
          branchName: "response-after-create",
          comparisonBaseRef: "refs/heads/main",
          worktreePath: registeredWorktreePath,
        },
        shouldBootstrap: true,
      }),
    );
    expect(realpathSync.native(backgroundInput?.repoRoot ?? "")).toBe(realpathSync.native(repoDir));
  });

  test("emits a machine-readable error code for invalid worktree intent", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const emitted: SessionOutboundMessage[] = [];

    await handleCreatePaseoWorktreeRequest(
      {
        paseoHome,
        sessionLogger: createLogger(),
        emit: (message) => emitted.push(message),
        createPaseoWorktreeWorkflow: createWorkflowForRequestTest({ paseoHome }),
        describeWorkspaceRecord: vi.fn(async (result) =>
          createWorkspaceDescriptor({ workspace: result.workspace, repoDir }),
        ),
      },
      {
        type: "create_paseo_worktree_request",
        cwd: repoDir,
        action: "checkout",
        requestId: "req-missing-target",
      },
    );

    const response = emitted.find(
      (
        message,
      ): message is Extract<SessionOutboundMessage, { type: "create_paseo_worktree_response" }> =>
        message.type === "create_paseo_worktree_response",
    );
    expect(response?.payload.workspace).toBeNull();
    expect(response?.payload.error).toBe('action "checkout" requires refName or checkoutSource');
    expect(response?.payload.errorCode).toBe("missing_checkout_target");
  });

  test("emits a machine-readable error code for unknown checkout branches", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const emitted: SessionOutboundMessage[] = [];

    await handleCreatePaseoWorktreeRequest(
      {
        paseoHome,
        sessionLogger: createLogger(),
        emit: (message) => emitted.push(message),
        createPaseoWorktreeWorkflow: createWorkflowForRequestTest({ paseoHome }),
        describeWorkspaceRecord: vi.fn(async (result) =>
          createWorkspaceDescriptor({ workspace: result.workspace, repoDir }),
        ),
      },
      {
        type: "create_paseo_worktree_request",
        cwd: repoDir,
        action: "checkout",
        refName: "missing-branch",
        requestId: "req-unknown-branch",
      },
    );

    const response = emitted.find(
      (
        message,
      ): message is Extract<SessionOutboundMessage, { type: "create_paseo_worktree_response" }> =>
        message.type === "create_paseo_worktree_response",
    );
    expect(response?.payload.workspace).toBeNull();
    expect(response?.payload.error).toBe("Unknown branch: missing-branch");
    expect(response?.payload.errorCode).toBe("unknown_branch");
  });
});

describe("handlePaseoWorktreeArchiveRequest worktree scope", () => {
  test("archives every active workspace on the directory and removes it", async () => {
    const { tempDir, repoDir } = createGitRepo();

    const paseoHome = path.join(tempDir, ".paseo");
    const created = await createLegacyWorktreeForTest({
      branchName: "archive-worktree-scope",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "archive-worktree-scope",

      paseoHome,
    });
    const sharedCwd = created.worktreePath;
    const workspaceA = "ws-worktree-scope-A";
    const workspaceB = "ws-worktree-scope-B";
    const activeWorkspaces = [
      { workspaceId: workspaceA, cwd: sharedCwd, kind: "worktree" as const },
      { workspaceId: workspaceB, cwd: sharedCwd, kind: "worktree" as const },
    ];
    const archivedWorkspaceRecords: string[] = [];
    const listActiveWorkspaces = vi.fn(async () => activeWorkspaces);
    const emitted: SessionOutboundMessage[] = [];

    await handlePaseoWorktreeArchiveRequest(
      {
        paseoHome,
        github: createGitHubServiceStub(),
        workspaceGitService: {
          listWorktrees: vi.fn(async () => []),
          invalidateWorktrees: () => {},
          scheduleRefreshForCwd: () => {},
        },
        agentManager: {
          listAgents: () => [],
          archiveAgent: vi.fn(async () => ({ archivedAt: new Date().toISOString() })),
          archiveSnapshot: vi.fn(async () => {
            throw new Error("not expected for empty agent list");
          }),
        },
        agentStorage: createAgentStorageStub(),
        findWorkspaceIdForCwd: vi.fn(async () => workspaceA),
        listActiveWorkspaces,
        archiveWorkspaceRecord: createArchiveWorkspaceRecordMutator(
          activeWorkspaces,
          archivedWorkspaceRecords,
        ),
        emit: (message) => emitted.push(message),
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => {}),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        killTerminalsForWorkspace: vi.fn(async () => {}),
        assertWorkspaceAutomationAllowed: async () => {},
        isCheckoutUntrusted: async () => false,
        projectConfigStore: createTestProjectConfigStore(),
        sessionLogger: createLogger(),
      },
      {
        type: "paseo_worktree_archive_request",
        requestId: "req-worktree-scope",
        worktreePath: sharedCwd,
        repoRoot: repoDir,
        scope: "worktree",
      },
    );

    expect(archivedWorkspaceRecords).toContain(workspaceA);
    expect(archivedWorkspaceRecords).toContain(workspaceB);
    expect(existsSync(sharedCwd)).toBe(false);
    expect(
      emitted.find((message) => message.type === "paseo_worktree_archive_response"),
    ).toMatchObject({
      payload: {
        success: true,
        error: null,
      },
    });
  });

  test("default scope archives a single workspace record and removes the directory on last reference", async () => {
    const { tempDir, repoDir } = createGitRepo();

    const paseoHome = path.join(tempDir, ".paseo");
    const created = await createLegacyWorktreeForTest({
      branchName: "archive-default-scope",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "archive-default-scope",

      paseoHome,
    });
    const workspaceId = "ws-default-scope";
    const activeWorkspaces = [
      { workspaceId, cwd: created.worktreePath, kind: "worktree" as const },
    ];
    const archivedWorkspaceRecords: string[] = [];
    const emitted: SessionOutboundMessage[] = [];

    await handlePaseoWorktreeArchiveRequest(
      {
        paseoHome,
        github: createGitHubServiceStub(),
        workspaceGitService: {
          listWorktrees: vi.fn(async () => []),
          invalidateWorktrees: () => {},
          scheduleRefreshForCwd: () => {},
        },
        agentManager: {
          listAgents: () => [],
          archiveAgent: vi.fn(async () => ({ archivedAt: new Date().toISOString() })),
          archiveSnapshot: vi.fn(async () => {
            throw new Error("not expected for empty agent list");
          }),
        },
        agentStorage: createAgentStorageStub(),
        findWorkspaceIdForCwd: vi.fn(async (cwd: string) =>
          cwd === created.worktreePath ? workspaceId : null,
        ),
        listActiveWorkspaces: vi.fn(async () => activeWorkspaces),
        archiveWorkspaceRecord: vi.fn(async (id: string) => {
          archivedWorkspaceRecords.push(id);
          if (activeWorkspaces[0]?.workspaceId === id) {
            activeWorkspaces.splice(0, 1);
          }
        }),
        emit: (message) => emitted.push(message),
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => {}),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        killTerminalsForWorkspace: vi.fn(async () => {}),
        assertWorkspaceAutomationAllowed: async () => {},
        isCheckoutUntrusted: async () => false,
        projectConfigStore: createTestProjectConfigStore(),
        sessionLogger: createLogger(),
      },
      {
        type: "paseo_worktree_archive_request",
        requestId: "req-default-scope",
        worktreePath: created.worktreePath,
        repoRoot: repoDir,
      },
    );

    expect(archivedWorkspaceRecords).toEqual([workspaceId]);
    expect(existsSync(created.worktreePath)).toBe(false);
    expect(
      emitted.find((message) => message.type === "paseo_worktree_archive_response"),
    ).toMatchObject({
      payload: {
        success: true,
        error: null,
      },
    });
  });

  test("default scope keeps the directory when a sibling workspace still references it", async () => {
    const { tempDir, repoDir } = createGitRepo();

    const paseoHome = path.join(tempDir, ".paseo");
    const created = await createLegacyWorktreeForTest({
      branchName: "archive-default-scope-sibling",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "archive-default-scope-sibling",

      paseoHome,
    });
    const sharedCwd = created.worktreePath;
    const workspaceA = "ws-default-scope-sibling-A";
    const workspaceB = "ws-default-scope-sibling-B";
    const activeWorkspaces = [
      { workspaceId: workspaceA, cwd: sharedCwd, kind: "worktree" as const },
      { workspaceId: workspaceB, cwd: sharedCwd, kind: "local_checkout" as const },
    ];
    const archivedWorkspaceRecords: string[] = [];
    const emitted: SessionOutboundMessage[] = [];

    await handlePaseoWorktreeArchiveRequest(
      {
        paseoHome,
        github: createGitHubServiceStub(),
        workspaceGitService: {
          listWorktrees: vi.fn(async () => []),
          invalidateWorktrees: () => {},
          scheduleRefreshForCwd: () => {},
        },
        agentManager: {
          listAgents: () => [],
          archiveAgent: vi.fn(async () => ({ archivedAt: new Date().toISOString() })),
          archiveSnapshot: vi.fn(async () => {
            throw new Error("not expected for empty agent list");
          }),
        },
        agentStorage: createAgentStorageStub(),
        findWorkspaceIdForCwd: vi.fn(async (cwd: string) =>
          cwd === sharedCwd ? workspaceA : null,
        ),
        listActiveWorkspaces: vi.fn(async () => activeWorkspaces),
        archiveWorkspaceRecord: vi.fn(async (id: string) => {
          archivedWorkspaceRecords.push(id);
          if (activeWorkspaces[0]?.workspaceId === id) {
            activeWorkspaces.splice(0, 1);
          }
        }),
        emit: (message) => emitted.push(message),
        emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => {}),
        markWorkspaceArchiving: vi.fn(),
        clearWorkspaceArchiving: vi.fn(),
        killTerminalsForWorkspace: vi.fn(async () => {}),
        assertWorkspaceAutomationAllowed: async () => {},
        isCheckoutUntrusted: async () => false,
        projectConfigStore: createTestProjectConfigStore(),
        sessionLogger: createLogger(),
      },
      {
        type: "paseo_worktree_archive_request",
        requestId: "req-default-scope-sibling",
        worktreePath: sharedCwd,
        repoRoot: repoDir,
      },
    );

    expect(archivedWorkspaceRecords).toEqual([workspaceA]);
    expect(existsSync(sharedCwd)).toBe(true);
    expect(
      emitted.find((message) => message.type === "paseo_worktree_archive_response"),
    ).toMatchObject({
      payload: {
        success: true,
        error: null,
      },
    });
  });

  test("ignores deleteWorktreeFromDisk:true and derives directory removal from remaining references", async () => {
    const { tempDir, repoDir } = createGitRepo();

    const paseoHome = path.join(tempDir, ".paseo");
    const created = await createLegacyWorktreeForTest({
      branchName: "archive-delete-flag",
      cwd: repoDir,
      baseBranch: "main",
      worktreeSlug: "archive-delete-flag",

      paseoHome,
    });
    const sharedCwd = created.worktreePath;
    const workspaceA = "ws-delete-flag-a";
    const workspaceB = "ws-delete-flag-b";
    const activeWorkspaces = [
      { workspaceId: workspaceA, cwd: sharedCwd, kind: "worktree" as const },
      { workspaceId: workspaceB, cwd: sharedCwd, kind: "worktree" as const },
    ];
    const archivedWorkspaceRecords: string[] = [];
    const emitted: SessionOutboundMessage[] = [];
    const listActiveWorkspaces = vi.fn(async () => activeWorkspaces);

    const deps = {
      paseoHome,
      github: createGitHubServiceStub(),
      workspaceGitService: {
        listWorktrees: vi.fn(async () => []),
        invalidateWorktrees: () => {},
        scheduleRefreshForCwd: () => {},
      },
      agentManager: {
        listAgents: () => [],
        archiveAgent: vi.fn(async () => ({ archivedAt: new Date().toISOString() })),
        archiveSnapshot: vi.fn(async () => {
          throw new Error("not expected for empty agent list");
        }),
      },
      agentStorage: createAgentStorageStub(),
      findWorkspaceIdForCwd: vi.fn(async (cwd: string) => (cwd === sharedCwd ? workspaceA : null)),
      listActiveWorkspaces,
      archiveWorkspaceRecord: createArchiveWorkspaceRecordMutator(
        activeWorkspaces,
        archivedWorkspaceRecords,
      ),
      emit: (message: SessionOutboundMessage) => emitted.push(message),
      emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => {}),
      markWorkspaceArchiving: vi.fn(),
      clearWorkspaceArchiving: vi.fn(),
      killTerminalsForWorkspace: vi.fn(async () => {}),
      assertWorkspaceAutomationAllowed: async () => {},
      isCheckoutUntrusted: async () => false,
      projectConfigStore: createTestProjectConfigStore(),
      sessionLogger: createLogger(),
    };

    // First archive: a sibling workspace still references the directory, so the
    // retained deleteWorktreeFromDisk:true flag must NOT force removal.
    await handlePaseoWorktreeArchiveRequest(deps, {
      type: "paseo_worktree_archive_request",
      requestId: "req-delete-flag-first",
      worktreePath: sharedCwd,
      repoRoot: repoDir,
      workspaceId: workspaceA,
      scope: "workspace",
      deleteWorktreeFromDisk: true,
    });

    expect(archivedWorkspaceRecords).toEqual([workspaceA]);
    expect(activeWorkspaces).toHaveLength(1);
    expect(activeWorkspaces[0]?.workspaceId).toBe(workspaceB);
    expect(existsSync(sharedCwd)).toBe(true);

    archivedWorkspaceRecords.length = 0;

    // Second archive: last reference, so removal is derived even though the flag
    // is still ignored.
    await handlePaseoWorktreeArchiveRequest(deps, {
      type: "paseo_worktree_archive_request",
      requestId: "req-delete-flag-second",
      worktreePath: sharedCwd,
      repoRoot: repoDir,
      workspaceId: workspaceB,
      scope: "workspace",
      deleteWorktreeFromDisk: true,
    });

    expect(archivedWorkspaceRecords).toEqual([workspaceB]);
    expect(existsSync(sharedCwd)).toBe(false);
    expect(
      emitted.filter((message) => message.type === "paseo_worktree_archive_response"),
    ).toHaveLength(2);
  });
});
