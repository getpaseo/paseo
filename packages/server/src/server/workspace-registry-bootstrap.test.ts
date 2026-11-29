import os from "node:os";
import path from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { createTestLogger } from "../test-utils/test-logger.js";
import { AgentStorage } from "./agent/agent-storage.js";
import { createNoopWorkspaceGitService } from "./test-utils/workspace-git-service-stub.js";
import {
  InactiveWorkspaceGitService,
  WORKSPACE_GIT_UNAVAILABLE_CODE,
  type WorkspaceGitService,
} from "./workspace-git-service.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";
import { bootstrapWorkspaceRegistries } from "./workspace-registry-bootstrap.js";
import { deriveProjectKey } from "./project-key.js";

let NON_GIT_PROJECT: string;
let ARCHIVED_PROJECT: string;
let GIT_PROJECT: string;
let GIT_WORKTREE: string;

describe("bootstrapWorkspaceRegistries", () => {
  let tmpDir: string;
  let paseoHome: string;
  let agentStorage: AgentStorage;
  let projectRegistry: FileBackedProjectRegistry;
  let workspaceRegistry: FileBackedWorkspaceRegistry;
  let workspaceGitService: WorkspaceGitService;
  const logger = createTestLogger();

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "workspace-bootstrap-"));
    NON_GIT_PROJECT = path.join(tmpDir, "non-git-project");
    ARCHIVED_PROJECT = path.join(tmpDir, "archived-project");
    GIT_PROJECT = path.join(tmpDir, "legacy-git-project");
    GIT_WORKTREE = path.join(tmpDir, "legacy-git-project-feature");
    paseoHome = path.join(tmpDir, ".paseo");
    agentStorage = new AgentStorage(path.join(paseoHome, "agents"), logger);
    projectRegistry = new FileBackedProjectRegistry(
      path.join(paseoHome, "projects", "projects.json"),
      logger,
    );
    workspaceRegistry = new FileBackedWorkspaceRegistry(
      path.join(paseoHome, "projects", "workspaces.json"),
      logger,
    );
    workspaceGitService = createNoopWorkspaceGitService();
    for (const directory of [NON_GIT_PROJECT, ARCHIVED_PROJECT, GIT_PROJECT, GIT_WORKTREE]) {
      mkdirSync(directory, { recursive: true });
    }
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("skips a legacy agent whose directory no longer exists", async () => {
    const missingDirectory = path.join(tmpDir, "missing-project");
    const getCheckout = async () => {
      throw new Error("Git must not inspect a missing directory");
    };
    workspaceGitService = { ...createNoopWorkspaceGitService(), getCheckout };
    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-missing-directory",
      provider: "codex",
      cwd: missingDirectory,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      lastActivityAt: null,
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });

    expect(await projectRegistry.list()).toEqual([]);
    expect(await workspaceRegistry.listAll()).toEqual([]);
  });

  test("skips a legacy agent whose cwd is a file", async () => {
    const cwd = path.join(tmpDir, "not-a-directory");
    writeFileSync(cwd, "not a directory");
    workspaceGitService = {
      ...createNoopWorkspaceGitService(),
      getCheckout: async () => {
        throw new Error("Git must not inspect a file");
      },
    };
    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-file-cwd",
      provider: "codex",
      cwd,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      lastActivityAt: null,
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });

    expect(await projectRegistry.list()).toEqual([]);
    expect(await workspaceRegistry.listAll()).toEqual([]);
  });

  test("propagates a Git failure for an existing legacy directory", async () => {
    const gitFailure = new Error("Git is unavailable");
    workspaceGitService = {
      ...createNoopWorkspaceGitService(),
      getCheckout: async () => {
        throw gitFailure;
      },
    };
    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-existing-directory",
      provider: "codex",
      cwd: NON_GIT_PROJECT,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      lastActivityAt: null,
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });

    await expect(
      bootstrapWorkspaceRegistries({
        paseoHome,
        agentStorage,
        projectRegistry,
        workspaceRegistry,
        workspaceGitService,
        logger,
      }),
    ).rejects.toBe(gitFailure);
  });

  test("materializes workspace registries from non-archived agent records", async () => {
    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-1",
      provider: "codex",
      cwd: NON_GIT_PROJECT,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-02T00:00:00.000Z",
      lastActivityAt: "2026-03-02T00:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });
    await agentStorage.upsert({
      id: "agent-2",
      provider: "codex",
      cwd: NON_GIT_PROJECT,
      createdAt: "2026-03-01T01:00:00.000Z",
      updatedAt: "2026-03-03T00:00:00.000Z",
      lastActivityAt: "2026-03-03T00:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "running",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });
    await agentStorage.upsert({
      id: "agent-archived",
      provider: "codex",
      cwd: ARCHIVED_PROJECT,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      lastActivityAt: "2026-03-01T00:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: "2026-03-02T00:00:00.000Z",
    });

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });

    const workspaces = await workspaceRegistry.listAll();
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]?.workspaceId).toMatch(/^wks_[0-9a-f]{16}$/);
    expect(workspaces[0]?.cwd).toBe(NON_GIT_PROJECT);
    expect(workspaces[0]?.createdAt).toBe("2026-03-01T00:00:00.000Z");
    expect(workspaces[0]?.updatedAt).toBe("2026-03-03T00:00:00.000Z");

    const projects = await projectRegistry.list();
    expect(projects).toHaveLength(1);
    expect(projects[0]?.projectId).toBe(NON_GIT_PROJECT);
    expect(projects[0]?.projectKey).toBe(
      deriveProjectKey({
        rootPath: NON_GIT_PROJECT,
        remoteUrl: null,
        worktreeRoot: null,
        mainRepoRoot: null,
      }),
    );
    expect(projects[0]?.createdAt).toBe("2026-03-01T00:00:00.000Z");
    expect(projects[0]?.updatedAt).toBe("2026-03-03T00:00:00.000Z");
  });

  test("does not rematerialize when registry files already exist", async () => {
    await projectRegistry.initialize();
    await workspaceRegistry.initialize();
    await projectRegistry.upsert({
      projectId: "proj-existing",
      rootPath: "/tmp/existing",
      kind: "non_git",
      displayName: "existing",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    });
    await workspaceRegistry.upsert({
      workspaceId: "ws-existing",
      projectId: "proj-existing",
      cwd: "/tmp/existing",
      kind: "directory",
      displayName: "existing",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    });

    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-1",
      provider: "codex",
      cwd: "/tmp/another-project",
      createdAt: "2026-03-02T00:00:00.000Z",
      updatedAt: "2026-03-02T00:00:00.000Z",
      lastActivityAt: "2026-03-02T00:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });

    expect(await projectRegistry.list()).toHaveLength(1);
    expect(await workspaceRegistry.listAll()).toHaveLength(1);
    expect((await workspaceRegistry.listAll())[0]?.workspaceId).toBe("ws-existing");
  });

  test("materializes legacy remote worktrees into one readable project", async () => {
    workspaceGitService = createNoopWorkspaceGitService({
      getCheckout: async (cwd) => ({
        cwd,
        isGit: true,
        currentBranch: cwd === GIT_PROJECT ? "main" : "feature/plain",
        remoteUrl: "git@github.com:acme/legacy-project.git",
        worktreeRoot: cwd,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: cwd === GIT_PROJECT ? null : GIT_PROJECT,
      }),
    });
    await agentStorage.initialize();
    for (const [id, cwd] of [
      ["main-agent", GIT_PROJECT],
      ["worktree-agent", GIT_WORKTREE],
    ]) {
      await agentStorage.upsert({
        id,
        provider: "codex",
        cwd,
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-02T00:00:00.000Z",
        lastActivityAt: "2026-03-02T00:00:00.000Z",
        lastUserMessageAt: null,
        title: null,
        labels: {},
        lastStatus: "idle",
        lastModeId: null,
        config: null,
        runtimeInfo: { provider: "codex", sessionId: null },
        persistence: null,
        archivedAt: null,
      });
    }

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });

    const projects = await projectRegistry.list();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      projectId: "remote:github.com/acme/legacy-project",
      projectKey: "remote:github.com/acme/legacy-project",
      rootPath: GIT_PROJECT,
      kind: "git",
      displayName: "acme/legacy-project",
    });

    const workspaces = await workspaceRegistry.listAll();
    expect(
      workspaces
        .map(({ projectId, cwd, kind, displayName }) => ({ projectId, cwd, kind, displayName }))
        .sort((left, right) => left.cwd.localeCompare(right.cwd)),
    ).toEqual([
      {
        projectId: "remote:github.com/acme/legacy-project",
        cwd: GIT_PROJECT,
        kind: "local_checkout",
        displayName: "main",
      },
      {
        projectId: "remote:github.com/acme/legacy-project",
        cwd: GIT_WORKTREE,
        kind: "worktree",
        displayName: "feature/plain",
      },
    ]);
  });

  test("migrates cwd-only agents to the oldest existing same-cwd workspace", async () => {
    await projectRegistry.initialize();
    await workspaceRegistry.initialize();
    await projectRegistry.upsert({
      projectId: NON_GIT_PROJECT,
      rootPath: NON_GIT_PROJECT,
      kind: "non_git",
      displayName: "non-git-project",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    });
    await workspaceRegistry.upsert({
      workspaceId: "ws-newer",
      projectId: NON_GIT_PROJECT,
      cwd: NON_GIT_PROJECT,
      kind: "directory",
      displayName: "newer",
      createdAt: "2026-03-02T00:00:00.000Z",
      updatedAt: "2026-03-02T00:00:00.000Z",
      archivedAt: null,
    });
    await workspaceRegistry.upsert({
      workspaceId: "ws-older",
      projectId: NON_GIT_PROJECT,
      cwd: NON_GIT_PROJECT,
      kind: "directory",
      displayName: "older",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    });

    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "legacy-agent",
      provider: "codex",
      cwd: NON_GIT_PROJECT,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
      lastActivityAt: "2026-03-01T12:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });

    expect((await agentStorage.get("legacy-agent"))?.workspaceId).toBe("ws-older");
    expect(await workspaceRegistry.listAll()).toHaveLength(2);
  });

  test("migrated legacy agents stay owned by the deterministic workspace when a same-cwd workspace is added later", async () => {
    await projectRegistry.initialize();
    await workspaceRegistry.initialize();
    await projectRegistry.upsert({
      projectId: NON_GIT_PROJECT,
      rootPath: NON_GIT_PROJECT,
      kind: "non_git",
      displayName: "non-git-project",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    });
    await workspaceRegistry.upsert({
      workspaceId: "ws-original-owner",
      projectId: NON_GIT_PROJECT,
      cwd: NON_GIT_PROJECT,
      kind: "directory",
      displayName: "original",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    });

    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "legacy-agent",
      provider: "codex",
      cwd: NON_GIT_PROJECT,
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
      lastActivityAt: "2026-03-01T12:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });
    await workspaceRegistry.upsert({
      workspaceId: "ws-created-later",
      projectId: NON_GIT_PROJECT,
      cwd: NON_GIT_PROJECT,
      kind: "directory",
      displayName: "created later",
      createdAt: "2026-03-04T00:00:00.000Z",
      updatedAt: "2026-03-04T00:00:00.000Z",
      archivedAt: null,
    });
    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });

    expect((await agentStorage.get("legacy-agent"))?.workspaceId).toBe("ws-original-owner");
    expect(await workspaceRegistry.get("ws-created-later")).toMatchObject({
      cwd: NON_GIT_PROJECT,
    });
  });

  test("preserves existing workspace IDs when only the projects file is missing", async () => {
    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert({
      workspaceId: "ws-existing",
      projectId: NON_GIT_PROJECT,
      cwd: NON_GIT_PROJECT,
      kind: "directory",
      displayName: "non-git-project",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    });

    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-1",
      provider: "codex",
      cwd: NON_GIT_PROJECT,
      createdAt: "2026-03-02T00:00:00.000Z",
      updatedAt: "2026-03-02T00:00:00.000Z",
      lastActivityAt: "2026-03-02T00:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry,
      workspaceGitService,
      logger,
    });

    const workspaces = await workspaceRegistry.listAll();
    expect(workspaces).toHaveLength(1);
    expect(workspaces[0]?.workspaceId).toBe("ws-existing");
    expect(workspaces[0]?.cwd).toBe(NON_GIT_PROJECT);

    const projects = await projectRegistry.list();
    expect(projects).toHaveLength(1);
    expect(projects[0]?.projectId).toBe(NON_GIT_PROJECT);
  });

  test.each([
    { name: "projects only", projectsExist: true, workspacesExist: false },
    { name: "workspaces only", projectsExist: false, workspacesExist: true },
    { name: "both registries", projectsExist: true, workspacesExist: true },
    { name: "neither registry", projectsExist: false, workspacesExist: false },
  ])(
    "Workspace Git-off preserves $name exactly and never observes or writes Git state",
    async ({ projectsExist, workspacesExist }) => {
      const project = createPersistedProjectRecord({
        projectId: "project-retained-git-identity",
        projectKey: "remote:github.com/acme/retained-bootstrap",
        rootPath: GIT_PROJECT,
        kind: "git",
        displayName: "retained-bootstrap",
        customName: "Retained project",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-02T00:00:00.000Z",
      });
      const workspace = createPersistedWorkspaceRecord({
        workspaceId: "workspace-retained-worktree-identity",
        projectId: project.projectId,
        cwd: GIT_WORKTREE,
        kind: "worktree",
        displayName: "feature/retained-bootstrap",
        title: "Retained workspace",
        branch: "feature/retained-bootstrap",
        baseBranch: "refs/remotes/origin/main",
        worktreeRoot: GIT_WORKTREE,
        mainRepoRoot: GIT_PROJECT,
        isPaseoOwnedWorktree: true,
        createdAt: "2026-03-01T01:00:00.000Z",
        updatedAt: "2026-03-02T01:00:00.000Z",
      });
      if (projectsExist) {
        await projectRegistry.initialize();
        await projectRegistry.upsert(project);
      }
      if (workspacesExist) {
        await workspaceRegistry.initialize();
        await workspaceRegistry.upsert(workspace);
      }
      await agentStorage.initialize();
      const projectRegistryPath = path.join(paseoHome, "projects", "projects.json");
      const workspaceRegistryPath = path.join(paseoHome, "projects", "workspaces.json");
      const projectsBefore = projectsExist ? readFileSync(projectRegistryPath) : null;
      const workspacesBefore = workspacesExist ? readFileSync(workspaceRegistryPath) : null;

      const gitServiceAccesses: PropertyKey[] = [];
      const workspaceGitService = new Proxy<WorkspaceGitService>(
        new InactiveWorkspaceGitService(),
        {
          get(target, property, receiver) {
            if (property !== "availability") {
              gitServiceAccesses.push(property);
            }
            return Reflect.get(target, property, receiver);
          },
        },
      );
      const bootstrap = bootstrapWorkspaceRegistries({
        paseoHome,
        agentStorage,
        projectRegistry,
        workspaceRegistry,
        workspaceGitService,
        logger,
      });

      if (workspacesExist && !projectsExist) {
        await expect(bootstrap).rejects.toMatchObject({
          code: WORKSPACE_GIT_UNAVAILABLE_CODE,
          name: "WorkspaceGitUnavailableError",
        });
      } else {
        await expect(bootstrap).resolves.toBeUndefined();
      }

      expect(await projectRegistry.list()).toEqual(projectsExist ? [project] : []);
      expect(await workspaceRegistry.listAll()).toEqual(workspacesExist ? [workspace] : []);
      expect(await projectRegistry.existsOnDisk()).toBe(projectsExist);
      expect(await workspaceRegistry.existsOnDisk()).toBe(workspacesExist);
      if (projectsBefore) {
        expect(readFileSync(projectRegistryPath)).toEqual(projectsBefore);
      }
      if (workspacesBefore) {
        expect(readFileSync(workspaceRegistryPath)).toEqual(workspacesBefore);
      }
      expect(gitServiceAccesses).toEqual([]);
    },
  );

  test("Workspace Git-off fails closed when agents require a missing workspace identity", async () => {
    const project = createPersistedProjectRecord({
      projectId: "project-retained-before-missing-workspaces",
      projectKey: "remote:github.com/acme/retained-before-missing-workspaces",
      rootPath: GIT_PROJECT,
      kind: "git",
      displayName: "retained-before-missing-workspaces",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-02T00:00:00.000Z",
    });
    await projectRegistry.initialize();
    await projectRegistry.upsert(project);
    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-with-missing-workspace-identity",
      provider: "codex",
      cwd: GIT_PROJECT,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-02T00:00:00.000Z",
      lastActivityAt: "2026-03-02T00:00:00.000Z",
      lastUserMessageAt: null,
      title: null,
      labels: {},
      lastStatus: "idle",
      lastModeId: null,
      config: null,
      runtimeInfo: { provider: "codex", sessionId: null },
      persistence: null,
      archivedAt: null,
    });
    const projectRegistryPath = path.join(paseoHome, "projects", "projects.json");
    const projectsBefore = readFileSync(projectRegistryPath);
    const gitServiceAccesses: PropertyKey[] = [];
    const inactiveService = new Proxy<WorkspaceGitService>(new InactiveWorkspaceGitService(), {
      get(target, property, receiver) {
        if (property !== "availability") {
          gitServiceAccesses.push(property);
        }
        return Reflect.get(target, property, receiver);
      },
    });

    await expect(
      bootstrapWorkspaceRegistries({
        paseoHome,
        agentStorage,
        projectRegistry,
        workspaceRegistry,
        workspaceGitService: inactiveService,
        logger,
      }),
    ).rejects.toMatchObject({ code: WORKSPACE_GIT_UNAVAILABLE_CODE });

    expect(await projectRegistry.list()).toEqual([project]);
    expect(await workspaceRegistry.listAll()).toEqual([]);
    expect(await workspaceRegistry.existsOnDisk()).toBe(false);
    expect(readFileSync(projectRegistryPath)).toEqual(projectsBefore);
    expect(gitServiceAccesses).toEqual([]);
  });
});
