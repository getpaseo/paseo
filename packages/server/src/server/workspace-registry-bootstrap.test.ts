import os from "node:os";
import path from "node:path";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../test-utils/test-logger.js";
import { AgentStorage } from "./agent/agent-storage.js";
import { createNoopWorkspaceGitService } from "./test-utils/workspace-git-service-stub.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
} from "./workspace-registry.js";
import { bootstrapWorkspaceRegistries } from "./workspace-registry-bootstrap.js";
import { workspaceRegistryFiles } from "./workspace-registry-storage.js";
import { deriveProjectKey } from "./project-key.js";
import type { SqliteWorkspaceRegistry } from "./sqlite-workspace-registry.js";
import type { DaemonDatabase } from "./database/index.js";
import {
  createTestWorkspaceRegistry,
  openTestWorkspaceDatabase,
} from "./test-utils/workspace-registry.js";

let NON_GIT_PROJECT: string;
let ARCHIVED_PROJECT: string;
let GIT_PROJECT: string;
let GIT_WORKTREE: string;

describe("bootstrapWorkspaceRegistries", () => {
  let tmpDir: string;
  let paseoHome: string;
  let agentStorage: AgentStorage;
  let projectRegistry: FileBackedProjectRegistry;
  let workspaceDatabase: DaemonDatabase;
  let workspaceRegistry: SqliteWorkspaceRegistry;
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
    workspaceDatabase = openTestWorkspaceDatabase();
    workspaceRegistry = createTestWorkspaceRegistry({
      paseoHome,
      logger,
      database: workspaceDatabase,
    });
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

  test("preserves projectless managed workspaces and creates zero projects across daemon restarts when projects.json does not exist", async () => {
    const managedId = "wks_1111111111111111";
    const managedCwd = path.join(paseoHome, "workspaces", managedId);
    mkdirSync(managedCwd, { recursive: true });

    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert({
      workspaceId: managedId,
      projectId: null,
      cwd: managedCwd,
      kind: "directory",
      displayName: "New workspace",
      title: "Standalone task",
      metadata: { notes: "keep-me" },
      isPaseoOwnedDirectory: true,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      archivedAt: null,
    });

    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-projectless",
      provider: "codex",
      cwd: managedCwd,
      workspaceId: managedId,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      lastActivityAt: "2026-07-01T00:00:00.000Z",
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

    // Simulate a fresh daemon boot reloading from disk with no projects.json.
    const rebootProjects = new FileBackedProjectRegistry(
      path.join(paseoHome, "projects", "projects.json"),
      logger,
    );
    const rebootWorkspaces = createTestWorkspaceRegistry({
      paseoHome,
      logger,
      database: workspaceDatabase,
    });
    const rebootAgents = new AgentStorage(path.join(paseoHome, "agents"), logger);
    await rebootAgents.initialize();

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage: rebootAgents,
      projectRegistry: rebootProjects,
      workspaceRegistry: rebootWorkspaces,
      workspaceGitService,
      logger,
    });

    expect(await rebootProjects.list()).toEqual([]);
    expect(await rebootProjects.existsOnDisk()).toBe(false);
    expect(await rebootWorkspaces.get(managedId)).toMatchObject({
      workspaceId: managedId,
      projectId: null,
      cwd: managedCwd,
      isPaseoOwnedDirectory: true,
      title: "Standalone task",
      metadata: { notes: "keep-me" },
    });
  });

  test("never fabricates a project or overwrites managed workspaces for unstamped agents inside PASEO_HOME/workspaces", async () => {
    const managedId = "wks_2222222222222222";
    const managedCwd = path.join(paseoHome, "workspaces", managedId);
    mkdirSync(managedCwd, { recursive: true });
    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-unstamped-managed",
      provider: "codex",
      cwd: managedCwd,
      createdAt: "2026-07-01T00:00:00.000Z",
      updatedAt: "2026-07-01T00:00:00.000Z",
      lastActivityAt: "2026-07-01T00:00:00.000Z",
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

  test("recovers a missing projects.json entry for project-owned workspaces whose active agents already have workspaceId", async () => {
    await workspaceRegistry.initialize();
    await workspaceRegistry.upsert({
      workspaceId: "ws-owned",
      projectId: NON_GIT_PROJECT,
      cwd: NON_GIT_PROJECT,
      kind: "directory",
      displayName: "non-git-project",
      title: "Recovered workspace title",
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      archivedAt: null,
    });

    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-owned",
      provider: "codex",
      cwd: NON_GIT_PROJECT,
      workspaceId: "ws-owned",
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

    const projects = await projectRegistry.list();
    expect(projects).toHaveLength(1);
    expect(projects[0]?.projectId).toBe(NON_GIT_PROJECT);
    expect(await workspaceRegistry.get("ws-owned")).toMatchObject({
      workspaceId: "ws-owned",
      projectId: NON_GIT_PROJECT,
      title: "Recovered workspace title",
    });
  });

  test("does not rebuild workspaces from agents when they are stored in paseo.db only", async () => {
    await projectRegistry.upsert(
      createPersistedProjectRecord({
        projectId: "prj_stored",
        rootPath: NON_GIT_PROJECT,
        kind: "non_git",
        displayName: "stored",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );
    await workspaceRegistry.upsert(
      createPersistedWorkspaceRecord({
        workspaceId: "wks_stored",
        projectId: "prj_stored",
        cwd: NON_GIT_PROJECT,
        kind: "directory",
        displayName: "stored",
        createdAt: "2026-03-01T00:00:00.000Z",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
    );
    await agentStorage.initialize();
    await agentStorage.upsert({
      id: "agent-unowned",
      provider: "codex",
      cwd: ARCHIVED_PROJECT,
      createdAt: "2026-03-01T00:00:00.000Z",
      updatedAt: "2026-03-01T00:00:00.000Z",
      labels: {},
      lastStatus: "idle",
    });
    // The import left a tombstone, which would answer for the database.
    const { filePath, legacyFilePath } = workspaceRegistryFiles(paseoHome);
    rmSync(filePath);
    expect([filePath, legacyFilePath].filter((file) => existsSync(file))).toEqual([]);
    const restarted = createTestWorkspaceRegistry({
      paseoHome,
      logger,
      database: workspaceDatabase,
    });

    await bootstrapWorkspaceRegistries({
      paseoHome,
      agentStorage,
      projectRegistry,
      workspaceRegistry: restarted,
      workspaceGitService,
      logger,
    });

    expect((await restarted.listAll()).map((record) => record.workspaceId)).toEqual(["wks_stored"]);
    expect((await projectRegistry.list()).map((project) => project.projectId)).toEqual([
      "prj_stored",
    ]);
  });
});
