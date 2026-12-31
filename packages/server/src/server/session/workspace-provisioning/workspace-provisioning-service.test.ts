import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { getCheckoutStatus } from "../../../utils/checkout-git.js";
import {
  setPaseoWorktreeBaseRef,
  writePaseoWorktreeMetadata,
} from "../../../utils/worktree-metadata.js";
import { createWorkspaceBaseBranchService } from "../workspace-base-branch/service.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import {
  createNoGitWorkspaceRuntimeSnapshot,
  createNoopWorkspaceGitService,
} from "../../test-utils/workspace-git-service-stub.js";
import {
  FileBackedProjectRegistry,
  type PersistedProjectRecord,
  type PersistedWorkspaceRecord,
  type WorkspaceMutationContext,
  createPersistedWorkspaceRecord,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";
import { checkoutLiteFromGitSnapshot } from "../../workspace-registry-model.js";
import type { CreatePaseoWorktreeWorkflowResult } from "../../worktree-session.js";
import {
  createWorkspaceProvisioningService,
  WorkspaceProvisioningError,
  type WorkspaceProvisioningService,
} from "./workspace-provisioning-service.js";
import { SqliteWorkspaceRegistry } from "../../sqlite-workspace-registry.js";
import type { DaemonDatabase } from "../../database/index.js";
import {
  createTestWorkspaceRegistry,
  openTestWorkspaceDatabase,
} from "../../test-utils/workspace-registry.js";

// Real file-backed registries + a fake git-service port (the only dependency that
// shells out to git in production). No module mocks — the service is exercised
// through the same interface its callers in session.ts use.

const logger = createTestLogger();
const ARCHIVED_AT = "2026-01-01T00:00:00.000Z";
const directorySymlinkType = process.platform === "win32" ? "junction" : "dir";

// The real filesystem, so "this directory is gone" is observed rather than modelled.
async function isDirectory(target: string): Promise<boolean> {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

let tmpDir: string;
let gitRoots: Set<string>;
let gitBranches: Map<string, string | null>;
let checkoutFailure: Error | null;
let restoredMergedChangeRequestUrl: string | null;
let workspaceDatabase: DaemonDatabase;
let workspaceRegistry: SqliteWorkspaceRegistry;
let projectRegistry: FileBackedProjectRegistry;
let provisioning: WorkspaceProvisioningService;

function gitService() {
  return createNoopWorkspaceGitService({
    getSnapshot: async (cwd: string) => {
      const snapshot = createNoGitWorkspaceRuntimeSnapshot(cwd);
      if (!restoredMergedChangeRequestUrl) return snapshot;
      return {
        ...snapshot,
        forge: {
          ...snapshot.forge,
          featuresEnabled: true,
          pullRequest: {
            url: restoredMergedChangeRequestUrl,
            title: "Merged change request",
            state: "merged",
            baseRefName: "main",
            headRefName: "workspace-archive-latch",
            isMerged: true,
          },
        },
      };
    },
    getCheckout: async (cwd: string) => {
      if (checkoutFailure) throw checkoutFailure;
      let worktreeRoot: string | null = null;
      for (const root of gitRoots) {
        if (
          (cwd === root || cwd.startsWith(`${root}${path.sep}`)) &&
          root.length > (worktreeRoot?.length ?? -1)
        ) {
          worktreeRoot = root;
        }
      }
      return {
        cwd,
        isGit: worktreeRoot !== null,
        currentBranch: worktreeRoot ? (gitBranches.get(worktreeRoot) ?? "main") : null,
        remoteUrl: null,
        worktreeRoot,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      };
    },
  });
}

beforeEach(async () => {
  tmpDir = mkdtempSync(path.join(os.tmpdir(), "workspace-provisioning-"));
  gitRoots = new Set();
  gitBranches = new Map();
  checkoutFailure = null;
  restoredMergedChangeRequestUrl = null;
  workspaceDatabase = openTestWorkspaceDatabase();
  workspaceRegistry = createTestWorkspaceRegistry({
    paseoHome: tmpDir,
    logger,
    database: workspaceDatabase,
  });
  projectRegistry = new FileBackedProjectRegistry(
    path.join(tmpDir, "projects", "projects.json"),
    logger,
  );
  await workspaceRegistry.initialize();
  await projectRegistry.initialize();
  provisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    workspaceGitService: gitService(),
    isDirectory,
    logger,
  });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

test("a workspace created during a base change records the new base", async () => {
  const cwd = path.join(tmpDir, "worktree");
  mkdirSync(path.join(cwd, ".git"), { recursive: true });
  await writePaseoWorktreeMetadata(cwd, { baseRefName: "main", baseRef: "refs/heads/main" });
  const git = createNoopWorkspaceGitService({
    getCheckout: async () => ({
      cwd,
      isGit: true,
      currentBranch: "feature",
      remoteUrl: null,
      worktreeRoot: cwd,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: cwd,
    }),
  });
  const bases = createWorkspaceBaseBranchService({
    paseoHome: tmpDir,
    workspaceRegistry,
    workspaceGitService: git,
  });
  let release!: () => void;
  let entered!: () => void;
  let attempted!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const locked = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    attempted = resolve;
  });
  const change = bases.withCheckoutLock(cwd, async () => {
    entered();
    await gate;
    await setPaseoWorktreeBaseRef({ worktreeRoot: cwd, baseRef: "refs/heads/release" });
  });
  await locked;
  const creator = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    workspaceGitService: git,
    isDirectory,
    logger,
    withCheckoutLock: (root, operation) => {
      attempted();
      return bases.withCheckoutLock(root, operation);
    },
  });
  const created = creator.createWorkspaceForDirectory(cwd);
  await waiting;
  release();
  await change;
  expect((await created).baseBranch).toBe("refs/heads/release");
});

test("fresh git repo creates a workspace at the canonical worktree root", async () => {
  const repo = path.join(tmpDir, "repo");
  gitRoots.add(repo);

  const workspace = await provisioning.findOrCreateWorkspaceForDirectory(repo);

  expect(workspace.cwd).toBe(repo);
  expect(await workspaceRegistry.listAll()).toHaveLength(1);
  expect(await projectRegistry.list()).toHaveLength(1);
});

test("fresh non-git directory creates a directory workspace at the exact path", async () => {
  const dir = path.join(tmpDir, "plain");

  const workspace = await provisioning.findOrCreateWorkspaceForDirectory(dir);

  expect(workspace.cwd).toBe(dir);
});

test("a managed worktree without a source workspace can inherit its repository project", async () => {
  const repo = path.join(tmpDir, "repo");
  const cwd = path.join(tmpDir, "worktree");
  mkdirSync(path.join(cwd, ".git"), { recursive: true });
  gitRoots.add(repo);
  gitRoots.add(cwd);
  const git = gitService();
  const service = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    workspaceGitService: {
      ...git,
      getCheckout: async (directory) => ({
        ...(await git.getCheckout(directory)),
        isPaseoOwnedWorktree: directory === cwd,
        mainRepoRoot: directory === cwd ? repo : null,
      }),
    },
    isDirectory,
    logger,
  });
  const project = await service.findOrCreateProjectForDirectory(repo);

  const workspace = await service.createWorkspaceForDirectory(cwd, null, undefined, {
    inheritWorktreeProject: true,
  });

  expect(workspace).toMatchObject({ cwd, projectId: project.projectId });
  expect(await projectRegistry.list()).toEqual([project]);
});

test("workspace parentage survives reload and parent archive without changing placement", async () => {
  const cwd = path.join(tmpDir, "plain");
  const parent = await provisioning.createWorkspaceForDirectory(cwd);
  const child = await provisioning.createWorkspaceForDirectory(cwd, null, undefined, {
    callerWorkspaceId: parent.workspaceId,
    background: false,
  });
  const grandchild = await provisioning.createWorkspaceForDirectory(
    path.join(tmpDir, "other"),
    null,
    undefined,
    {
      callerWorkspaceId: child.workspaceId,
    },
  );
  expect(parent.parentWorkspaceId).toBeUndefined();
  expect(child).toMatchObject({ parentWorkspaceId: parent.workspaceId, cwd });
  expect(grandchild).toMatchObject({ parentWorkspaceId: child.workspaceId });
  await workspaceRegistry.archive(parent.workspaceId, ARCHIVED_AT);
  const reloaded = createTestWorkspaceRegistry({
    paseoHome: tmpDir,
    logger,
    database: workspaceDatabase,
  });
  await reloaded.initialize();
  expect(await reloaded.get(child.workspaceId)).toMatchObject({
    parentWorkspaceId: parent.workspaceId,
    archivedAt: null,
  });
  expect(await reloaded.get(grandchild.workspaceId)).toMatchObject({
    parentWorkspaceId: child.workspaceId,
    archivedAt: null,
  });
});

test("worktree workspace creation records its caller independently of its source project", async () => {
  const sourceCwd = path.join(tmpDir, "repo");
  gitRoots.add(sourceCwd);
  const parent = await provisioning.createWorkspaceForDirectory(path.join(tmpDir, "other"));
  const child = await provisioning.createWorkspaceForWorktree({
    sourceCwd,
    repoRoot: sourceCwd,
    cwd: path.join(tmpDir, "worktree"),
    worktreeRoot: path.join(tmpDir, "worktree"),
    branch: "child",
    baseBranch: "main",
    title: null,
    callerWorkspaceId: parent.workspaceId,
  });
  expect(child.parentWorkspaceId).toBe(parent.workspaceId);
  expect(child.projectId).not.toBe(parent.projectId);
  expect(await workspaceRegistry.get(child.workspaceId)).toMatchObject({
    parentWorkspaceId: parent.workspaceId,
  });
});

test("workspace creation rejects an unknown caller even with explicit visibility", async () => {
  await expect(
    provisioning.createWorkspaceForDirectory(path.join(tmpDir, "plain"), null, undefined, {
      callerWorkspaceId: "missing",
      background: false,
    }),
  ).rejects.toThrow("Caller workspace missing not found");
});

test("workspace creation cannot overwrite its caller with a self relationship", async () => {
  const cwd = path.join(tmpDir, "plain");
  const parent = await provisioning.createWorkspaceForDirectory(cwd);
  await expect(
    provisioning.createWorkspaceForDirectory(cwd, null, undefined, {
      callerWorkspaceId: parent.workspaceId,
      workspaceId: parent.workspaceId,
    }),
  ).rejects.toThrow("A workspace cannot be its own parent");
  expect(await workspaceRegistry.get(parent.workspaceId)).toEqual(parent);
});

test("background workspace creation preserves hooks, inheritance and durable visibility", async () => {
  const dir = path.join(tmpDir, "plain");
  const events: string[] = [];
  provisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    workspaceGitService: gitService(),
    isDirectory,
    logger,
    lifecycle: {
      emit: (name) => {
        events.push(name);
      },
      before: async (_name, request) => request,
    },
  });
  const parent = await provisioning.createWorkspaceForDirectory(dir, null, undefined, {
    background: true,
  });
  const child = await provisioning.createWorkspaceForDirectory(dir, null, undefined, {
    callerWorkspaceId: parent.workspaceId,
  });
  const visible = await provisioning.createWorkspaceForDirectory(dir, null, undefined, {
    callerWorkspaceId: parent.workspaceId,
    background: false,
  });
  const human = await provisioning.createWorkspaceForDirectory(dir);
  expect(parent.background).toBe(true);
  expect(child.background).toBe(true);
  expect(visible.background).toBe(false);
  expect(human.background).toBe(false);
  expect(events).toEqual(Array(4).fill("workspace.create.after"));
  const reloaded = createTestWorkspaceRegistry({
    paseoHome: tmpDir,
    logger,
    database: workspaceDatabase,
  });
  await reloaded.initialize();
  expect((await reloaded.get(child.workspaceId))?.background).toBe(true);
});

test("re-opening an active workspace by exact path returns the same record without duplicating", async () => {
  const repo = path.join(tmpDir, "repo");
  gitRoots.add(repo);

  const first = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  const second = await provisioning.findOrCreateWorkspaceForDirectory(repo);

  expect(second.workspaceId).toBe(first.workspaceId);
  expect(await workspaceRegistry.listAll()).toHaveLength(1);
});

test("re-opening Windows-equivalent workspace cwd spellings reuses the active and archived record", async () => {
  const cwd = path.join(tmpDir, "workspace");
  const created = await provisioning.findOrCreateWorkspaceForDirectory(cwd);
  await workspaceRegistry.upsert({ ...created, cwd: `${cwd}${path.sep}` });

  const active = await provisioning.findOrCreateWorkspaceForDirectory(cwd);
  expect(active.workspaceId).toBe(created.workspaceId);
  expect(await workspaceRegistry.listAll()).toHaveLength(1);

  await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT);
  const reopened = await provisioning.findOrCreateWorkspaceForDirectory(cwd);
  expect(reopened).toMatchObject({ workspaceId: created.workspaceId, archivedAt: null });
  expect(await workspaceRegistry.listAll()).toHaveLength(1);
});

test("re-opening refreshes mutable checkout metadata without renaming the workspace", async () => {
  const repo = path.join(tmpDir, "repo");
  mkdirSync(repo, { recursive: true });
  const first = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.upsert({ ...first, title: "Pinned work" });
  gitRoots.add(repo);
  gitBranches.set(repo, "feature/refresh");

  const refreshed = await provisioning.findOrCreateWorkspaceForDirectory(repo);

  expect(refreshed).toMatchObject({
    workspaceId: first.workspaceId,
    kind: "local_checkout",
    branch: "feature/refresh",
    displayName: first.displayName,
    title: "Pinned work",
    isPaseoOwnedWorktree: false,
    mainRepoRoot: null,
  });
  expect(await workspaceRegistry.get(first.workspaceId)).toEqual(refreshed);
  expect((await projectRegistry.get(first.projectId))?.kind).toBe("git");
});

test("persists manual worktree ownership separately from its workspace kind", async () => {
  const cwd = path.join(tmpDir, "manual-worktree");
  const mainRepoRoot = path.join(tmpDir, "main-repo");
  const manualWorktreeProvisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    isDirectory,
    workspaceGitService: createNoopWorkspaceGitService({
      getCheckout: async () => ({
        cwd,
        isGit: true,
        currentBranch: "feature/manual",
        remoteUrl: null,
        worktreeRoot: cwd,
        isPaseoOwnedWorktree: false,
        mainRepoRoot,
      }),
    }),
  });

  const workspace = await manualWorktreeProvisioning.findOrCreateWorkspaceForDirectory(cwd);

  expect(workspace).toMatchObject({
    kind: "worktree",
    isPaseoOwnedWorktree: false,
    mainRepoRoot,
  });
});

test("re-opening an archived workspace by its exact path unarchives it and keeps the id", async () => {
  const repo = path.join(tmpDir, "repo");
  gitRoots.add(repo);
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT);

  const reopened = await provisioning.findOrCreateWorkspaceForDirectory(repo);

  expect(reopened.workspaceId).toBe(created.workspaceId);
  expect(reopened.archivedAt).toBeNull();
});

test("default directory open skips archived background workspaces while explicit recovery preserves their visibility", async () => {
  const cwd = path.join(tmpDir, "repo");
  mkdirSync(cwd, { recursive: true });
  const background = await provisioning.createWorkspaceForDirectory(cwd, undefined, undefined, {
    background: true,
  });
  await workspaceRegistry.archive(background.workspaceId, ARCHIVED_AT);

  const opened = await provisioning.findOrCreateWorkspaceForDirectory(cwd);
  expect(opened).toMatchObject({ background: false, archivedAt: null });
  expect(opened.workspaceId).not.toBe(background.workspaceId);
  const archived = await workspaceRegistry.get(background.workspaceId);
  expect(archived).toMatchObject({ background: true, archivedAt: ARCHIVED_AT });
  const recovered = await provisioning.ensureWorkspaceRecordUnarchived(archived!);
  expect(recovered).toMatchObject({
    workspaceId: background.workspaceId,
    background: true,
    archivedAt: null,
  });
  expect((await provisioning.findOrCreateWorkspaceForDirectory(cwd)).workspaceId).toBe(
    opened.workspaceId,
  );
});

test("reopening archived exact-root records restores the fresh Git project", async () => {
  const cwd = path.join(tmpDir, "repo");
  mkdirSync(cwd, { recursive: true });
  const project = await projectRegistry.getOrCreateActiveByRoot({
    rootPath: cwd,
    kind: "non_git",
    displayName: "repo",
    timestamp: ARCHIVED_AT,
  });
  await projectRegistry.upsert({
    ...project,
    projectKey: "remote:github.com/acme/old-repo",
  });
  const workspace = createPersistedWorkspaceRecord({
    workspaceId: "ws-archived-root",
    projectId: project.projectId,
    cwd,
    kind: "directory",
    displayName: "repo",
    createdAt: ARCHIVED_AT,
    updatedAt: ARCHIVED_AT,
    archivedAt: ARCHIVED_AT,
  });
  await workspaceRegistry.upsert(workspace);
  await projectRegistry.archive(project.projectId, ARCHIVED_AT);
  const archivedProvisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    isDirectory,
    workspaceGitService: createNoopWorkspaceGitService({
      getCheckout: async () => ({
        cwd,
        isGit: true,
        currentBranch: "main",
        remoteUrl: "https://github.com/acme/new-repo.git",
        worktreeRoot: cwd,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      }),
    }),
  });

  const reopened = await archivedProvisioning.ensureWorkspaceRecordUnarchived(workspace);

  expect(reopened).toMatchObject({
    workspaceId: workspace.workspaceId,
    kind: "local_checkout",
    archivedAt: null,
  });
  expect(await projectRegistry.get(project.projectId)).toMatchObject({
    kind: "git",
    projectKey: "remote:github.com/acme/new-repo",
    archivedAt: null,
  });
});

test("uses one workspace snapshot when reopening an archived workspace", async () => {
  const repo = path.join(tmpDir, "repo");
  mkdirSync(repo, { recursive: true });
  gitRoots.add(repo);
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT);

  const archived = (await workspaceRegistry.listAll()).filter(
    (workspace) => workspace.workspaceId === created.workspaceId,
  );
  let reads = 0;
  const snapshotRegistry: WorkspaceRegistry = {
    initialize: () => workspaceRegistry.initialize(),
    hasPersistedState: () => workspaceRegistry.hasPersistedState(),
    listAll: () => workspaceRegistry.listAll(),
    countAll: () => workspaceRegistry.countAll(),
    listArchived: (query) => workspaceRegistry.listArchived(query),
    listMetadataByIds: (workspaceIds) => workspaceRegistry.listMetadataByIds(workspaceIds),
    listWorkspaceIdsByFilter: (filter) => workspaceRegistry.listWorkspaceIdsByFilter(filter),
    listUntrusted: () => workspaceRegistry.listUntrusted(),
    listByDirectories: async () => (reads++ === 0 ? archived : []),
    listNearDirectories: (directories, options) =>
      workspaceRegistry.listNearDirectories(directories, options),
    peekNearDirectories: (directories) => workspaceRegistry.peekNearDirectories(directories),
    listActive: () => workspaceRegistry.listActive(),
    get: (workspaceId) => workspaceRegistry.get(workspaceId),
    upsert: (workspace) => workspaceRegistry.upsert(workspace),
    archive: (workspaceId, archivedAt) => workspaceRegistry.archive(workspaceId, archivedAt),
    remove: (workspaceId) => workspaceRegistry.remove(workspaceId),
  };
  const snapshotProvisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry: snapshotRegistry,
    projectRegistry,
    workspaceGitService: gitService(),
    isDirectory,
  });

  const reopened = await snapshotProvisioning.findOrCreateWorkspaceForDirectory(repo);

  expect(reopened).toMatchObject({ workspaceId: created.workspaceId, archivedAt: null });
  expect(await workspaceRegistry.listAll()).toHaveLength(1);
});

test("reopening an archived workspace refreshes placement without renaming it", async () => {
  const repo = path.join(tmpDir, "repo");
  mkdirSync(repo, { recursive: true });
  gitRoots.add(repo);
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.upsert({ ...created, title: "Pinned archived work" });
  await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT);
  gitRoots.delete(repo);

  const reopened = await provisioning.findOrCreateWorkspaceForDirectory(repo);

  expect(reopened).toMatchObject({
    workspaceId: created.workspaceId,
    projectId: created.projectId,
    title: "Pinned archived work",
    kind: "directory",
    branch: null,
    displayName: created.displayName,
    archivedAt: null,
  });
  expect(reopened.updatedAt).toEqual(expect.any(String));
  expect(await workspaceRegistry.get(created.workspaceId)).toEqual(reopened);
});

test("opening a subpath of an archived git workspace mints a fresh workspace at the exact subpath", async () => {
  const repo = path.join(tmpDir, "repo");
  gitRoots.add(repo);
  const canonical = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(canonical.workspaceId, ARCHIVED_AT);
  const sub = path.join(repo, "packages", "app");

  const fresh = await provisioning.findOrCreateWorkspaceForDirectory(sub);

  expect(fresh.cwd).toBe(sub);
  expect(fresh.workspaceId).not.toBe(canonical.workspaceId);
  expect((await workspaceRegistry.get(canonical.workspaceId))?.archivedAt).toBe(ARCHIVED_AT);
});

test("ensureWorkspaceRecordUnarchived restores the owning archived project with the workspace", async () => {
  const repo = path.join(tmpDir, "repo");
  gitRoots.add(repo);
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await projectRegistry.archive(created.projectId, ARCHIVED_AT);

  const unarchived = await provisioning.ensureWorkspaceRecordUnarchived({
    ...created,
    archivedAt: ARCHIVED_AT,
  });

  expect(unarchived.archivedAt).toBeNull();
  expect((await workspaceRegistry.get(created.workspaceId))?.archivedAt).toBeNull();
  expect((await projectRegistry.get(created.projectId))?.archivedAt).toBeNull();
});

test("ensureWorkspaceRecordUnarchived preserves the consumed auto-archive change request", async () => {
  const repo = path.join(tmpDir, "repo");
  const changeRequestUrl = "https://github.com/getpaseo/paseo/pull/2714";
  gitRoots.add(repo);
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT, {
    autoArchivedChangeRequestUrl: changeRequestUrl,
  });
  const archivedWorkspace = await workspaceRegistry.get(created.workspaceId);

  const unarchived = await provisioning.ensureWorkspaceRecordUnarchived(archivedWorkspace!);

  expect(unarchived).toMatchObject({
    archivedAt: null,
    autoArchivedChangeRequestUrl: changeRequestUrl,
  });
  expect(await workspaceRegistry.get(created.workspaceId)).toMatchObject({
    archivedAt: null,
    autoArchivedChangeRequestUrl: changeRequestUrl,
  });
});

test("ensureWorkspaceRecordUnarchived acknowledges a merged change request for a legacy archive", async () => {
  const repo = path.join(tmpDir, "repo");
  const changeRequestUrl = "https://github.com/getpaseo/paseo/pull/2714";
  gitRoots.add(repo);
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT);
  const archivedWorkspace = await workspaceRegistry.get(created.workspaceId);
  restoredMergedChangeRequestUrl = changeRequestUrl;

  const unarchived = await provisioning.ensureWorkspaceRecordUnarchived(archivedWorkspace!);

  expect(unarchived).toMatchObject({
    archivedAt: null,
    autoArchivedChangeRequestUrl: changeRequestUrl,
  });
  expect(await workspaceRegistry.get(created.workspaceId)).toMatchObject({
    archivedAt: null,
    autoArchivedChangeRequestUrl: changeRequestUrl,
  });
});

test("ensureWorkspaceRecordUnarchived refreshes the latch for a different merged change request", async () => {
  const repo = path.join(tmpDir, "repo");
  const previousChangeRequestUrl = "https://github.com/getpaseo/paseo/pull/2713";
  const currentChangeRequestUrl = "https://github.com/getpaseo/paseo/pull/2714";
  gitRoots.add(repo);
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT, {
    autoArchivedChangeRequestUrl: previousChangeRequestUrl,
  });
  const archivedWorkspace = await workspaceRegistry.get(created.workspaceId);
  restoredMergedChangeRequestUrl = currentChangeRequestUrl;

  const unarchived = await provisioning.ensureWorkspaceRecordUnarchived(archivedWorkspace!);

  expect(unarchived).toMatchObject({
    archivedAt: null,
    autoArchivedChangeRequestUrl: currentChangeRequestUrl,
  });
  expect(await workspaceRegistry.get(created.workspaceId)).toMatchObject({
    archivedAt: null,
    autoArchivedChangeRequestUrl: currentChangeRequestUrl,
  });
});

test("does not unarchive either record when checkout refresh fails", async () => {
  const repo = path.join(tmpDir, "repo");
  mkdirSync(repo, { recursive: true });
  gitRoots.add(repo);
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await projectRegistry.archive(created.projectId, ARCHIVED_AT);
  await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT);
  const archivedProject = await projectRegistry.get(created.projectId);
  const archivedWorkspace = await workspaceRegistry.get(created.workspaceId);
  checkoutFailure = new Error("Git read failed");

  await expect(provisioning.ensureWorkspaceRecordUnarchived(archivedWorkspace!)).rejects.toThrow(
    "Git read failed",
  );

  expect(await projectRegistry.get(created.projectId)).toEqual(archivedProject);
  expect(await workspaceRegistry.get(created.workspaceId)).toEqual(archivedWorkspace);
});

test("resolveOrCreateWorkspaceIdForCreateAgent returns a created worktree's id without touching the registry", async () => {
  // The branch only reads workspace.workspaceId off the worktree result.
  const createdWorktree = {
    workspace: { workspaceId: "ws-from-worktree" },
  } as unknown as CreatePaseoWorktreeWorkflowResult;

  const id = await provisioning.resolveOrCreateWorkspaceIdForCreateAgent({
    createdWorktree,
    cwd: path.join(tmpDir, "x"),
    initialTitle: null,
  });

  expect(id).toBe("ws-from-worktree");
  expect(await workspaceRegistry.listAll()).toHaveLength(0);
});

test("resolveOrCreateWorkspaceIdForCreateAgent honors an explicitly requested workspace id", async () => {
  const id = await provisioning.resolveOrCreateWorkspaceIdForCreateAgent({
    createdWorktree: null,
    requestedWorkspaceId: "ws-requested",
    cwd: path.join(tmpDir, "x"),
    initialTitle: null,
  });

  expect(id).toBe("ws-requested");
  expect(await workspaceRegistry.listAll()).toHaveLength(0);
});

test("resolveOrCreateWorkspaceIdForCreateAgent creates a titled workspace when nothing is provided", async () => {
  const dir = path.join(tmpDir, "plain");

  const id = await provisioning.resolveOrCreateWorkspaceIdForCreateAgent({
    createdWorktree: null,
    cwd: dir,
    initialTitle: "My Title",
  });

  const created = await workspaceRegistry.get(id);
  expect(created?.cwd).toBe(dir);
  expect(created?.title).toBe("My Title");
});

test("createWorkspaceForDirectory always mints a fresh workspace even when one already occupies the cwd", async () => {
  const repo = path.join(tmpDir, "repo");
  gitRoots.add(repo);

  const first = await provisioning.createWorkspaceForDirectory(repo);
  const second = await provisioning.createWorkspaceForDirectory(repo);

  expect(second.workspaceId).not.toBe(first.workspaceId);
  expect(await workspaceRegistry.listAll()).toHaveLength(2);
});

test("directory creation persists the live branch and a trimmed title", async () => {
  const repo = path.join(tmpDir, "repo");
  gitRoots.add(repo);
  const workspace = await provisioning.createWorkspaceForDirectory(repo, "  Focused work  ");
  expect(workspace).toMatchObject({ branch: "main", title: "Focused work" });
});

test("createWorkspaceForDirectory honors an explicit active project without cwd containment", async () => {
  const project = await projectRegistry.getOrCreateActiveByRoot({
    rootPath: path.join(tmpDir, "elsewhere"),
    kind: "non_git",
    displayName: "elsewhere",
    timestamp: "2026-03-01T00:00:00.000Z",
  });
  const workspace = await provisioning.createWorkspaceForDirectory(
    path.join(tmpDir, "directory"),
    null,
    project.projectId,
  );
  expect(workspace.projectId).toBe(project.projectId);
});

test("createWorkspaceForDirectory refreshes an explicit project's stale Git kind", async () => {
  const rootPath = path.join(tmpDir, "repo");
  gitRoots.add(rootPath);
  const project = await projectRegistry.getOrCreateActiveByRoot({
    rootPath,
    kind: "non_git",
    displayName: "Saved project name",
    timestamp: ARCHIVED_AT,
  });
  await projectRegistry.upsert({ ...project, customName: "Pinned project name" });

  const workspace = await provisioning.createWorkspaceForDirectory(
    rootPath,
    null,
    project.projectId,
  );

  expect(workspace.projectId).toBe(project.projectId);
  expect(await projectRegistry.get(project.projectId)).toMatchObject({
    projectId: project.projectId,
    rootPath,
    kind: "git",
    displayName: "Saved project name",
    customName: "Pinned project name",
  });
});

test("createWorkspaceForDirectory classifies unknown and archived explicit projects", async () => {
  await expect(
    provisioning.createWorkspaceForDirectory(path.join(tmpDir, "directory"), null, "missing"),
  ).rejects.toMatchObject({
    code: "unknown_project",
  } satisfies Partial<WorkspaceProvisioningError>);
  const project = await projectRegistry.getOrCreateActiveByRoot({
    rootPath: path.join(tmpDir, "archived"),
    kind: "non_git",
    displayName: "archived",
    timestamp: "2026-03-01T00:00:00.000Z",
  });
  await projectRegistry.archive(project.projectId, "2026-03-02T00:00:00.000Z");
  await expect(
    provisioning.createWorkspaceForDirectory(
      path.join(tmpDir, "directory"),
      null,
      project.projectId,
    ),
  ).rejects.toMatchObject({
    code: "archived_project",
  } satisfies Partial<WorkspaceProvisioningError>);
});

test("findOrCreateProjectForDirectory keeps nested selected roots independent", async () => {
  const repo = path.join(tmpDir, "repo");
  gitRoots.add(repo);

  const first = await provisioning.findOrCreateProjectForDirectory(repo);
  const second = await provisioning.findOrCreateProjectForDirectory(path.join(repo, "sub"));

  expect(second.projectId).not.toBe(first.projectId);
  expect(first.rootPath).toBe(repo);
  expect(second.rootPath).toBe(path.join(repo, "sub"));
  expect(await projectRegistry.list()).toHaveLength(2);
});

test("runInImportWorkspace uses an active requested workspace without creating another", async () => {
  const cwd = path.join(tmpDir, "requested");
  mkdirSync(cwd);
  const workspace = await provisioning.createWorkspaceForDirectory(cwd);

  const result = await provisioning.runInImportWorkspace(
    { cwd, requestedWorkspaceId: workspace.workspaceId },
    async (target) => target.workspaceId,
  );

  expect(result).toEqual({ value: workspace.workspaceId, createdWorkspace: null });
  expect(await workspaceRegistry.listAll()).toEqual([workspace]);
});

test("runInImportWorkspace reuses an active workspace for an untargeted import", async () => {
  const cwd = path.join(tmpDir, "active-import");
  mkdirSync(cwd);
  const workspace = await provisioning.createWorkspaceForDirectory(cwd);

  const result = await provisioning.runInImportWorkspace(
    { cwd },
    async (target) => target.workspaceId,
  );

  expect(result).toEqual({ value: workspace.workspaceId, createdWorkspace: null });
  expect(await workspaceRegistry.listAll()).toEqual([workspace]);
});

test("runInImportWorkspace unarchives a workspace for an untargeted import", async () => {
  const cwd = path.join(tmpDir, "archived-import");
  mkdirSync(cwd);
  const workspace = await provisioning.createWorkspaceForDirectory(cwd);
  await workspaceRegistry.archive(workspace.workspaceId, ARCHIVED_AT);

  const result = await provisioning.runInImportWorkspace(
    { cwd },
    async (target) => target.workspaceId,
  );

  expect(result).toEqual({ value: workspace.workspaceId, createdWorkspace: null });
  expect(await workspaceRegistry.get(workspace.workspaceId)).toMatchObject({
    workspaceId: workspace.workspaceId,
    archivedAt: null,
  });
  expect(await workspaceRegistry.listAll()).toHaveLength(1);
});

test.each(["committed", "cwd", "explicit", "both fail", "late admission", "creator succeeds"])(
  "concurrent import rollback across sessions: %s",
  async (scenario) => {
    const cwd = path.join(tmpDir, "shared-import");
    mkdirSync(cwd);
    const peer = createWorkspaceProvisioningService({
      unarchiveWorkspaceAgents: async () => {},
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      isDirectory,
      logger,
    });
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let second!: Promise<unknown>;
    let id = "";
    const first = provisioning.runInImportWorkspace(
      { cwd, newWorkspace: true },
      async (workspace) => {
        id = workspace.workspaceId;
        second = peer.runInImportWorkspace(
          { cwd, requestedWorkspaceId: scenario === "explicit" ? id : undefined },
          async (target, assertActive) => {
            expect(target.workspaceId).toBe(id);
            if (scenario !== "late admission" && scenario !== "creator succeeds") {
              await assertActive();
              await assertActive();
            }
            ready.resolve();
            await resume.promise;
            await assertActive();
            if (scenario === "both fail") throw new Error("peer failed");
            return id;
          },
        );
        await Promise.race([ready.promise, second]);
        if (scenario === "committed") {
          resume.resolve();
          await second;
        }
        if (scenario !== "creator succeeds") throw new Error("creator failed");
      },
    );
    try {
      if (scenario === "creator succeeds") await first;
      else await expect(first).rejects.toThrow("creator failed");
    } finally {
      resume.resolve();
    }
    if (scenario === "both fail" || scenario === "late admission") {
      await expect(second).rejects.toThrow(
        scenario === "both fail" ? "peer failed" : "no longer active",
      );
      expect(await workspaceRegistry.listActive()).toHaveLength(0);
      expect(await projectRegistry.list()).toHaveLength(0);
    } else {
      await expect(second).resolves.toMatchObject({ value: id });
      expect(await workspaceRegistry.listActive()).toMatchObject([{ workspaceId: id }]);
      expect(await projectRegistry.list()).toHaveLength(1);
    }
  },
);

test("a missing workspace cannot revive a stale import after rollback", async () => {
  const cwd = path.join(tmpDir, "stale-import");
  mkdirSync(cwd);
  const start = Promise.withResolvers<void>();
  const read = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const get = projectRegistry.get.bind(projectRegistry);
  const readStaleProject = async (id: string) => {
    const project = await get(id);
    read.resolve();
    await resume.promise;
    return project;
  };
  let stale!: Promise<unknown>;
  let late!: Promise<unknown>;
  const first = provisioning.runInImportWorkspace({ cwd }, async ({ workspaceId }) => {
    const target = { cwd, requestedWorkspaceId: workspaceId };
    const ready = Promise.withResolvers<void>();
    late = provisioning.runInImportWorkspace(target, async (_, check) => {
      ready.resolve();
      await start.promise;
      await check();
    });
    await ready.promise;
    stale = provisioning.runInImportWorkspace(target, async (_, check) => {
      vi.spyOn(projectRegistry, "get").mockImplementationOnce(readStaleProject);
      await check();
    });
    await read.promise;
    throw new Error("creator failed");
  });
  try {
    await expect(first).rejects.toThrow("creator failed");
    start.resolve();
    await expect(late).rejects.toThrow("no longer active");
  } finally {
    resume.resolve();
    vi.restoreAllMocks();
  }
  await expect(stale).rejects.toThrow("no longer active");
  expect(await workspaceRegistry.listActive()).toHaveLength(0);
});

test("rollback rejects late admission and preserves the original error if ownership is unknown", async () => {
  const cwd = path.join(tmpDir, "rollback-in-progress");
  mkdirSync(cwd);
  const entered = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  const first = provisioning.runInImportWorkspace(
    { cwd },
    async () => {
      throw new Error("original failure");
    },
    {
      hasAgents: async (id) => {
        entered.resolve(id);
        await resume.promise;
        throw new Error("storage unavailable");
      },
    },
  );
  const requestedWorkspaceId = await entered.promise;
  const retry = () =>
    provisioning.runInImportWorkspace({ cwd, requestedWorkspaceId }, async (_, check) => check());
  try {
    await expect(retry()).rejects.toThrow("no longer active");
  } finally {
    resume.resolve();
  }
  await expect(first).rejects.toThrow("original failure");
  await expect(retry()).resolves.toMatchObject({ createdWorkspace: null });
});

test("rollback preserves a workspace reclaimed while checking for agents", async () => {
  const cwd = path.join(tmpDir, "rollback-reopened");
  mkdirSync(cwd);
  const entered = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  const first = provisioning.runInImportWorkspace(
    { cwd },
    async () => {
      throw new Error("creator failed");
    },
    {
      hasAgents: async (id) => {
        entered.resolve(id);
        await resume.promise;
        return false;
      },
    },
  );
  const id = await entered.promise;
  try {
    await expect(
      provisioning.runInImportWorkspace({ cwd, requestedWorkspaceId: id }, async (_, check) => {
        await workspaceRegistry.archive(id, ARCHIVED_AT);
        await check();
      }),
    ).rejects.toThrow("no longer active");
    const peer = await provisioning.runInImportWorkspace({ cwd }, async (target, check) => {
      await check();
      return target.workspaceId;
    });
    expect(peer.value).toBe(id);
  } finally {
    resume.resolve();
  }
  await expect(first).rejects.toThrow("creator failed");
  expect(await workspaceRegistry.get(id)).toMatchObject({ archivedAt: null });
});

test.each(["no archive", "canceled", "restore fails"])(
  "failed import after another session requests recovery: %s",
  async (scenario) => {
    const peer = createWorkspaceProvisioningService({
      unarchiveWorkspaceAgents: async () => {
        if (scenario === "restore fails") throw new Error("agent restore failed");
      },
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      isDirectory,
      logger,
    });
    let created!: PersistedWorkspaceRecord;
    await expect(
      provisioning.runInImportWorkspace({ cwd: tmpDir }, async (workspace) => {
        created = workspace;
        const stamp = scenario === "no archive" ? null : ARCHIVED_AT;
        const recovery = peer.ensureWorkspaceRecordUnarchived(workspace, stamp);
        if (scenario === "restore fails") {
          await expect(recovery).rejects.toThrow("agent restore failed");
        } else {
          await expect(recovery).resolves.toEqual(workspace);
        }
        throw new Error("import failed");
      }),
    ).rejects.toThrow("import failed");

    const retained = scenario !== "no archive";
    expect(await workspaceRegistry.listAll()).toEqual(retained ? [created] : []);
    expect(await projectRegistry.list()).toMatchObject(
      retained ? [{ projectId: created.projectId, archivedAt: null }] : [],
    );
  },
);

test.each(["title", "cwd", "projectId", "removed"])(
  "rollback respects a concurrent workspace change at removal: %s",
  async (change) => {
    const remove = workspaceRegistry.remove.bind(workspaceRegistry);
    let expected: PersistedWorkspaceRecord | null = null;
    const spy = vi.spyOn(workspaceRegistry, "remove").mockImplementationOnce(async (id, guard) => {
      if (change === "removed") {
        await remove(id);
      } else {
        expected = await workspaceRegistry.update(id, (record) => ({
          ...record,
          [change]: change === "projectId" ? null : path.join(tmpDir, "edited"),
        }));
      }
      await remove(id, guard);
    });
    try {
      await expect(
        provisioning.runInImportWorkspace({ cwd: tmpDir }, async () => {
          throw new Error("import failed");
        }),
      ).rejects.toThrow("import failed");
      expect(spy).toHaveBeenCalledOnce();
      expect(await workspaceRegistry.listAll()).toEqual(expected ? [expected] : []);
      expect(await projectRegistry.list()).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  },
);

test("rollback checks recovery again inside workspace removal", async () => {
  let recovering: string | undefined;
  const service = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    workspaceGitService: gitService(),
    isDirectory,
    logger,
    isWorkspaceRecovering: (id) => id === recovering,
  });
  const remove = workspaceRegistry.remove.bind(workspaceRegistry);
  vi.spyOn(workspaceRegistry, "remove").mockImplementationOnce(async (id, guard) => {
    recovering = id;
    await remove(id, guard);
  });
  await expect(
    service.runInImportWorkspace({ cwd: tmpDir }, async () => {
      throw new Error("import failed");
    }),
  ).rejects.toThrow("import failed");
  expect(await workspaceRegistry.listAll()).toMatchObject([{ workspaceId: recovering }]);
  expect(await projectRegistry.list()).toHaveLength(1);
});

test("rollback preserves a new project referenced by an archived sibling", async () => {
  await expect(
    provisioning.runInImportWorkspace({ cwd: tmpDir }, async (workspace) => {
      const sibling = await provisioning.createWorkspaceForDirectory(tmpDir);
      expect(sibling.projectId).toBe(workspace.projectId);
      await workspaceRegistry.archive(sibling.workspaceId, ARCHIVED_AT);
      throw new Error("import failed");
    }),
  ).rejects.toThrow("import failed");

  const remaining = await workspaceRegistry.listAll();
  expect(remaining).toMatchObject([{ archivedAt: ARCHIVED_AT }]);
  expect(await projectRegistry.list()).toMatchObject([{ projectId: remaining[0].projectId }]);
});

test("failed import keeps a workspace reopened during provider cleanup", async () => {
  const cwd = path.join(tmpDir, "reopened-during-import");
  mkdirSync(cwd);
  let workspaceId = "";
  let projectId = "";

  await expect(
    provisioning.runInImportWorkspace(
      { cwd, newWorkspace: true },
      async (workspace, assertActive) => {
        workspaceId = workspace.workspaceId;
        if (!workspace.projectId) throw new Error("Expected a project workspace");
        projectId = workspace.projectId;
        await workspaceRegistry.archive(workspaceId, ARCHIVED_AT);
        try {
          await assertActive();
        } finally {
          // A second import reopens the workspace while the rejected session is closing.
          await provisioning.runInImportWorkspace({ cwd }, async (reopened) => {
            expect(reopened.workspaceId).toBe(workspaceId);
            expect(reopened.archivedAt).toBeNull();
          });
        }
      },
    ),
  ).rejects.toThrow("Import workspace is no longer active");

  expect(await workspaceRegistry.get(workspaceId)).toMatchObject({ projectId, archivedAt: null });
  expect(await projectRegistry.get(projectId)).toMatchObject({ projectId });
});

test("runInImportWorkspace leaves a reused workspace intact when import fails", async () => {
  const cwd = path.join(tmpDir, "failed-active-import");
  mkdirSync(cwd);
  const workspace = await provisioning.createWorkspaceForDirectory(cwd);
  const project = await projectRegistry.get(workspace.projectId);

  await expect(
    provisioning.runInImportWorkspace({ cwd }, async () => {
      throw new Error("provider session is unavailable");
    }),
  ).rejects.toThrow("provider session is unavailable");

  expect(await workspaceRegistry.listAll()).toEqual([workspace]);
  expect(await projectRegistry.get(workspace.projectId)).toEqual(project);
});

async function importIntoNewWorkspaceBeside(existing: PersistedWorkspaceRecord) {
  const existingBeforeImport = await workspaceRegistry.get(existing.workspaceId);
  const result = await provisioning.runInImportWorkspace(
    { cwd: existing.cwd, newWorkspace: true },
    async (target) => target.workspaceId,
  );
  expect(result.value).not.toBe(existing.workspaceId);
  expect(result.createdWorkspace).toMatchObject({
    workspaceId: result.value,
    cwd: existing.cwd,
    projectId: existing.projectId,
    archivedAt: null,
  });
  expect(await workspaceRegistry.get(existing.workspaceId)).toEqual(existingBeforeImport);
  expect(await workspaceRegistry.listAll()).toHaveLength(2);
}

test("runInImportWorkspace creates a new workspace beside an active workspace when asked", async () => {
  const cwd = path.join(tmpDir, "new-beside-active");
  mkdirSync(cwd);
  const existing = await provisioning.createWorkspaceForDirectory(cwd);

  await importIntoNewWorkspaceBeside(existing);
});

test("runInImportWorkspace creates a new workspace beside an archived workspace when asked", async () => {
  const cwd = path.join(tmpDir, "new-beside-archived");
  mkdirSync(cwd);
  const existing = await provisioning.createWorkspaceForDirectory(cwd);
  await workspaceRegistry.archive(existing.workspaceId, ARCHIVED_AT);

  await importIntoNewWorkspaceBeside(existing);
});

test("runInImportWorkspace puts a new workspace in the project of the workspace at its directory", async () => {
  const repo = path.join(tmpDir, "repo");
  const externalWorktree = path.join(tmpDir, "external-worktree");
  mkdirSync(repo);
  mkdirSync(externalWorktree);
  gitRoots.add(repo);
  gitRoots.add(externalWorktree);
  const project = await provisioning.findOrCreateProjectForDirectory(repo);
  const existing = await provisioning.createWorkspaceForDirectory(
    externalWorktree,
    null,
    project.projectId,
  );

  await importIntoNewWorkspaceBeside(existing);
  expect(await projectRegistry.list()).toEqual([
    expect.objectContaining({ projectId: project.projectId }),
  ]);
});

test("runInImportWorkspace removes the new workspace when the import fails", async () => {
  const cwd = path.join(tmpDir, "failed-new-import");
  mkdirSync(cwd);
  const existing = await provisioning.createWorkspaceForDirectory(cwd);
  const project = await projectRegistry.get(existing.projectId);

  await expect(
    provisioning.runInImportWorkspace({ cwd, newWorkspace: true }, async () => {
      throw new Error("provider session is unavailable");
    }),
  ).rejects.toThrow("provider session is unavailable");

  expect(await workspaceRegistry.listAll()).toEqual([existing]);
  expect(await projectRegistry.get(existing.projectId)).toEqual(project);
});

test("runInImportWorkspace puts a new workspace for a managed worktree in its repository project", async () => {
  const repo = path.join(tmpDir, "repo");
  const cwd = path.join(tmpDir, "worktree");
  mkdirSync(path.join(cwd, ".git"), { recursive: true });
  gitRoots.add(repo);
  gitRoots.add(cwd);
  const git = gitService();
  const service = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    workspaceGitService: {
      ...git,
      getCheckout: async (directory) => ({
        ...(await git.getCheckout(directory)),
        isPaseoOwnedWorktree: directory === cwd,
        mainRepoRoot: directory === cwd ? repo : null,
      }),
    },
    isDirectory,
    logger,
  });
  const project = await service.findOrCreateProjectForDirectory(repo);

  const result = await service.runInImportWorkspace(
    { cwd, newWorkspace: true },
    async (target) => target.workspaceId,
  );

  expect(result.createdWorkspace).toMatchObject({ cwd, projectId: project.projectId });
  expect(await projectRegistry.list()).toEqual([project]);
});

test.each(["missing", "archived"] as const)(
  "runInImportWorkspace rejects a %s requested workspace before importing",
  async (state) => {
    const cwd = path.join(tmpDir, "unavailable-workspace");
    mkdirSync(cwd);
    const workspace = await provisioning.createWorkspaceForDirectory(cwd);
    if (state === "archived") {
      await workspaceRegistry.archive(workspace.workspaceId, ARCHIVED_AT);
    } else {
      await workspaceRegistry.remove(workspace.workspaceId);
    }
    let imported = false;

    await expect(
      provisioning.runInImportWorkspace(
        { cwd, requestedWorkspaceId: workspace.workspaceId },
        async () => {
          imported = true;
        },
      ),
    ).rejects.toThrow(`Workspace not found: ${workspace.workspaceId}`);
    expect(imported).toBe(false);
  },
);

test.each(["missing", "archived"] as const)(
  "runInImportWorkspace rejects a requested workspace whose project is %s before importing",
  async (state) => {
    const cwd = path.join(tmpDir, "unavailable-project");
    mkdirSync(cwd);
    const workspace = await provisioning.createWorkspaceForDirectory(cwd);
    if (state === "archived") {
      await projectRegistry.archive(workspace.projectId, ARCHIVED_AT);
    } else {
      await projectRegistry.remove(workspace.projectId);
    }
    let imported = false;

    await expect(
      provisioning.runInImportWorkspace(
        { cwd, requestedWorkspaceId: workspace.workspaceId },
        async () => {
          imported = true;
        },
      ),
    ).rejects.toThrow(`Project not found: ${workspace.projectId}`);
    expect(imported).toBe(false);
  },
);

test("runInImportWorkspace accepts a filesystem-equivalent requested cwd", async () => {
  const cwd = path.join(tmpDir, "real-directory");
  const alias = path.join(tmpDir, "directory-alias");
  mkdirSync(cwd);
  symlinkSync(cwd, alias, directorySymlinkType);
  const workspace = await provisioning.createWorkspaceForDirectory(cwd);

  const result = await provisioning.runInImportWorkspace(
    { cwd: alias, requestedWorkspaceId: workspace.workspaceId },
    async (target) => target.workspaceId,
  );

  expect(result.value).toBe(workspace.workspaceId);
});

test("runInImportWorkspace rejects a requested workspace with a different cwd", async () => {
  const cwd = path.join(tmpDir, "workspace-directory");
  const otherCwd = path.join(tmpDir, "other-directory");
  mkdirSync(cwd);
  mkdirSync(otherCwd);
  const workspace = await provisioning.createWorkspaceForDirectory(cwd);
  let imported = false;

  await expect(
    provisioning.runInImportWorkspace(
      { cwd: otherCwd, requestedWorkspaceId: workspace.workspaceId },
      async () => {
        imported = true;
      },
    ),
  ).rejects.toThrow(`Import cwd does not match workspace: ${workspace.workspaceId}`);
  expect(imported).toBe(false);
});

test("runInImportWorkspace creates one fresh workspace for an untargeted import", async () => {
  const cwd = path.join(tmpDir, "fresh-import");
  mkdirSync(cwd);

  const result = await provisioning.runInImportWorkspace(
    { cwd },
    async (workspace) => workspace.workspaceId,
  );

  expect(result.value).toBe(result.createdWorkspace?.workspaceId);
  expect(await workspaceRegistry.listAll()).toEqual([result.createdWorkspace]);
});

test("runInImportWorkspace seeds title only for newly created workspaces", async () => {
  const cwd = path.join(tmpDir, "titled-import");
  mkdirSync(cwd);

  const created = await provisioning.runInImportWorkspace(
    { cwd },
    async () => ({ sessionTitle: "  Imported session title  " }),
    { resolveTitle: (value) => value.sessionTitle },
  );
  expect(created.createdWorkspace?.title).toBe("Imported session title");
  expect((await workspaceRegistry.get(created.createdWorkspace!.workspaceId))?.title).toBe(
    "Imported session title",
  );

  const reused = await provisioning.runInImportWorkspace(
    { cwd, requestedWorkspaceId: created.createdWorkspace!.workspaceId },
    async () => ({ sessionTitle: "Should not overwrite" }),
    { resolveTitle: (value) => value.sessionTitle },
  );
  expect(reused.createdWorkspace).toBeNull();
  expect((await workspaceRegistry.get(created.createdWorkspace!.workspaceId))?.title).toBe(
    "Imported session title",
  );
});

test.each(["missing", "archived"] as const)(
  "runInImportWorkspace restores the exact %s project state when an untargeted import fails",
  async (state) => {
    const cwd = path.join(tmpDir, `failed-import-${state}`);
    mkdirSync(cwd);
    let previousProject: PersistedProjectRecord | null = null;
    if (state === "archived") {
      const project = await provisioning.findOrCreateProjectForDirectory(cwd);
      await projectRegistry.archive(project.projectId, ARCHIVED_AT);
      previousProject = await projectRegistry.get(project.projectId);
    }

    await expect(
      provisioning.runInImportWorkspace({ cwd }, async () => {
        throw new Error("provider session is unavailable");
      }),
    ).rejects.toThrow("provider session is unavailable");

    expect(await workspaceRegistry.listAll()).toEqual([]);
    expect(await projectRegistry.list()).toEqual(previousProject ? [previousProject] : []);
  },
);

test("a failed import keeps an archived worktree's placement when its directory is gone", async () => {
  // The git port here is the production read: getCheckoutStatus against the real
  // filesystem, so "the worktree directory is gone" is observed, not modelled.
  const mainRepoRoot = path.join(tmpDir, "main-repo");
  mkdirSync(mainRepoRoot, { recursive: true });
  const worktreeCwd = path.join(tmpDir, "worktrees", "feature-example");
  const project = await projectRegistry.getOrCreateActiveByRoot({
    rootPath: mainRepoRoot,
    kind: "git",
    displayName: "main-repo",
    timestamp: ARCHIVED_AT,
  });
  const archived = createPersistedWorkspaceRecord({
    workspaceId: "ws-archived-worktree",
    projectId: project.projectId,
    cwd: worktreeCwd,
    kind: "worktree",
    displayName: "feature/example",
    branch: "feature/example",
    worktreeRoot: worktreeCwd,
    baseBranch: "main",
    isPaseoOwnedWorktree: true,
    mainRepoRoot,
    createdAt: ARCHIVED_AT,
    updatedAt: ARCHIVED_AT,
    archivedAt: ARCHIVED_AT,
  });
  await workspaceRegistry.upsert(archived);
  const realCheckoutProvisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    logger,
    isDirectory,
    workspaceGitService: createNoopWorkspaceGitService({
      getCheckout: async (cwd: string) => {
        const status = await getCheckoutStatus(cwd, { logger });
        return checkoutLiteFromGitSnapshot(
          cwd,
          status.isGit
            ? {
                isGit: true,
                currentBranch: status.currentBranch,
                remoteUrl: status.remoteUrl,
                repoRoot: status.repoRoot,
                isPaseoOwnedWorktree: status.isPaseoOwnedWorktree,
                mainRepoRoot: status.mainRepoRoot,
              }
            : {
                isGit: false,
                currentBranch: null,
                remoteUrl: null,
                repoRoot: null,
                isPaseoOwnedWorktree: false,
                mainRepoRoot: null,
              },
        );
      },
    }),
  });

  await expect(
    realCheckoutProvisioning.runInImportWorkspace({ cwd: worktreeCwd }, async () => {
      throw new Error("provider resume failed");
    }),
  ).rejects.toThrow("provider resume failed");

  expect(await workspaceRegistry.get(archived.workspaceId)).toMatchObject({
    kind: "worktree",
    branch: "feature/example",
    worktreeRoot: worktreeCwd,
    mainRepoRoot,
    isPaseoOwnedWorktree: true,
  });
});

test("re-opening an active worktree workspace keeps its placement while the directory is away", async () => {
  const repo = path.join(tmpDir, "repo");
  mkdirSync(repo, { recursive: true });
  gitRoots.add(repo);
  gitBranches.set(repo, "feature/away");
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  expect(created).toMatchObject({ kind: "local_checkout", branch: "feature/away" });
  rmSync(repo, { recursive: true, force: true });
  gitRoots.delete(repo);

  const reopened = await provisioning.findOrCreateWorkspaceForDirectory(repo);

  expect(reopened).toMatchObject({
    workspaceId: created.workspaceId,
    kind: "local_checkout",
    branch: "feature/away",
  });
});

test("a directory that goes away while the git read is in flight keeps its placement", async () => {
  const repo = path.join(tmpDir, "repo");
  mkdirSync(repo, { recursive: true });
  gitRoots.add(repo);
  gitBranches.set(repo, "feature/vanishing");
  const created = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  expect(created).toMatchObject({ kind: "local_checkout", branch: "feature/vanishing" });
  const vanishingProvisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    isDirectory,
    logger,
    workspaceGitService: createNoopWorkspaceGitService({
      getCheckout: async (cwd: string) => {
        rmSync(repo, { recursive: true, force: true });
        return {
          cwd,
          isGit: false,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
        };
      },
    }),
  });

  const reopened = await vanishingProvisioning.findOrCreateWorkspaceForDirectory(repo);

  expect(reopened).toMatchObject({
    workspaceId: created.workspaceId,
    kind: "local_checkout",
    branch: "feature/vanishing",
  });
});

test("a failed workspace unarchive write keeps agents archived and permits retry", async () => {
  const repo = path.join(tmpDir, "restore-write-failure");
  mkdirSync(repo, { recursive: true });
  const workspace = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(workspace.workspaceId, ARCHIVED_AT);
  const archived = (await workspaceRegistry.get(workspace.workspaceId))!;

  class FailingWorkspaceRegistry extends SqliteWorkspaceRegistry {
    failWrites = true;
    override async upsert(
      record: PersistedWorkspaceRecord,
      context?: WorkspaceMutationContext,
    ): Promise<void> {
      if (this.failWrites && !record.archivedAt) throw new Error("Workspace write failed");
      await super.upsert(record, context);
    }
  }
  const registry = new FailingWorkspaceRegistry({
    database: workspaceDatabase,
    paseoHome: tmpDir,
    logger,
  });
  await registry.initialize();
  let agentArchived = true;
  const recovery = createWorkspaceProvisioningService({
    workspaceRegistry: registry,
    projectRegistry,
    workspaceGitService: gitService(),
    isDirectory,
    logger,
    unarchiveWorkspaceAgents: async () => {
      agentArchived = false;
    },
  });
  await expect(recovery.ensureWorkspaceRecordUnarchived(archived)).rejects.toThrow(
    "Workspace write failed",
  );
  expect((await registry.get(workspace.workspaceId))?.archivedAt).toBe(ARCHIVED_AT);
  expect(agentArchived).toBe(true);

  registry.failWrites = false;
  await recovery.ensureWorkspaceRecordUnarchived(archived);
  expect((await registry.get(workspace.workspaceId))?.archivedAt).toBeNull();
  expect(agentArchived).toBe(false);
});

test("ensureWorkspaceRecordUnarchived defers workspace publication until agents finish unarchiving", async () => {
  const repo = path.join(tmpDir, "restore-deferred-publish");
  mkdirSync(repo, { recursive: true });
  const workspace = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(workspace.workspaceId, ARCHIVED_AT);
  const archived = (await workspaceRegistry.get(workspace.workspaceId))!;

  const publishedEvents: Array<{ kind: string; workspaceId: string; archivedAt: string | null }> =
    [];
  const unsubscribe = workspaceRegistry.subscribeToMutations((event) => {
    publishedEvents.push({
      kind: event.kind,
      workspaceId: event.workspaceId,
      archivedAt: event.workspace?.archivedAt ?? null,
    });
  });

  let deferredDuringAgents = false;
  let publishedCountDuringAgents = -1;
  let persistedArchivedAtDuringAgents: string | null | undefined;
  try {
    const recovery = createWorkspaceProvisioningService({
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      isDirectory,
      logger,
      unarchiveWorkspaceAgents: async () => {
        deferredDuringAgents = workspaceRegistry.isPublicationDeferred(workspace.workspaceId);
        publishedCountDuringAgents = publishedEvents.length;
        persistedArchivedAtDuringAgents = (await workspaceRegistry.get(workspace.workspaceId))
          ?.archivedAt;
      },
    });

    await recovery.ensureWorkspaceRecordUnarchived(archived);
  } finally {
    unsubscribe();
  }

  expect(persistedArchivedAtDuringAgents).toBeNull();
  expect(deferredDuringAgents).toBe(true);
  expect(publishedCountDuringAgents).toBe(0);
  expect(workspaceRegistry.isPublicationDeferred(workspace.workspaceId)).toBe(false);
  expect(publishedEvents).toEqual([
    { kind: "upsert", workspaceId: workspace.workspaceId, archivedAt: null },
  ]);
});

test("publishUpsert keeps publication deferred while before-publish flush hooks run", async () => {
  const repo = path.join(tmpDir, "restore-before-publish-barrier");
  mkdirSync(repo, { recursive: true });
  const workspace = await provisioning.findOrCreateWorkspaceForDirectory(repo);
  await workspaceRegistry.archive(workspace.workspaceId, ARCHIVED_AT);
  const archived = (await workspaceRegistry.get(workspace.workspaceId))!;

  const trace: string[] = [];
  let deferredDuringBeforePublish = false;
  const unsubBefore = workspaceRegistry.subscribeBeforePublish(async (workspaceId) => {
    deferredDuringBeforePublish = workspaceRegistry.isPublicationDeferred(workspaceId);
    trace.push("before-publish");
  });
  const unsubMutation = workspaceRegistry.subscribeToMutations((event) => {
    trace.push(
      `mutation:${event.kind}:${workspaceRegistry.isPublicationDeferred(event.workspaceId)}`,
    );
  });
  try {
    await provisioning.ensureWorkspaceRecordUnarchived(archived);
  } finally {
    unsubBefore();
    unsubMutation();
  }

  expect(deferredDuringBeforePublish).toBe(true);
  expect(trace).toEqual(["before-publish", "mutation:upsert:false"]);
});

describe("checkout approval state on open and unarchive", () => {
  const sampleUntrustedSource = (number: number) => ({
    kind: "change_request" as const,
    forge: "github",
    number,
    headRepository: "contributor/repo",
  });

  function createCheckoutDirs(name: string) {
    const sourceCwd = path.join(tmpDir, `repo-${name}`);
    const worktreePath = path.join(tmpDir, `worktree-${name}`);
    mkdirSync(sourceCwd, { recursive: true });
    mkdirSync(worktreePath, { recursive: true });
    gitRoots.add(sourceCwd);
    gitRoots.add(worktreePath);
    return { sourceCwd, worktreePath };
  }

  function addWorktreeRecord(
    dirs: { sourceCwd: string; worktreePath: string },
    branch: string,
    untrustedSource?: ReturnType<typeof sampleUntrustedSource>,
  ) {
    return provisioning.createWorkspaceForWorktree({
      sourceCwd: dirs.sourceCwd,
      repoRoot: dirs.sourceCwd,
      cwd: dirs.worktreePath,
      worktreeRoot: dirs.worktreePath,
      branch,
      baseBranch: "main",
      title: null,
      ...(untrustedSource ? { untrustedSource } : {}),
    });
  }

  test("unarchiving an approved workspace onto an active unapproved checkout inherits untrustedSource", async () => {
    const dirs = createCheckoutDirs("unarchive-inherit");
    const original = await addWorktreeRecord(dirs, "feature/approved");
    await workspaceRegistry.archive(original.workspaceId, ARCHIVED_AT);
    const archivedOriginal = (await workspaceRegistry.get(original.workspaceId))!;

    const untrustedSource = sampleUntrustedSource(55);
    await addWorktreeRecord(dirs, "contributor/pr-55", untrustedSource);

    const restored = await provisioning.ensureWorkspaceRecordUnarchived(archivedOriginal);

    expect(restored.archivedAt).toBeNull();
    expect(restored.untrustedSource).toEqual(untrustedSource);
    expect((await workspaceRegistry.get(original.workspaceId))?.untrustedSource).toEqual(
      untrustedSource,
    );
  });

  test("unarchiving an approved workspace ignores archived unapproved records on the same path", async () => {
    const dirs = createCheckoutDirs("unarchive-historical");
    const oldUntrusted = await addWorktreeRecord(
      dirs,
      "contributor/pr-56",
      sampleUntrustedSource(56),
    );
    await workspaceRegistry.archive(oldUntrusted.workspaceId, "2026-04-01T00:00:00.000Z");

    const approved = await addWorktreeRecord(dirs, "feature/fresh");
    await workspaceRegistry.archive(approved.workspaceId, "2026-04-02T00:00:00.000Z");

    const restored = await provisioning.ensureWorkspaceRecordUnarchived(
      (await workspaceRegistry.get(approved.workspaceId))!,
    );

    expect(restored.archivedAt).toBeNull();
    expect(restored.untrustedSource).toBeUndefined();
  });

  test("unarchiving an approved workspace onto a retained unapproved checkout inherits untrustedSource from checkout metadata", async () => {
    const sourceCwd = path.join(tmpDir, "repo-retained-metadata");
    mkdirSync(sourceCwd, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: sourceCwd, stdio: "pipe" });
    execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
      cwd: sourceCwd,
      stdio: "pipe",
    });
    execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: sourceCwd, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "init"], {
      cwd: sourceCwd,
      stdio: "pipe",
    });
    const worktreePath = path.join(tmpDir, "worktree-retained-metadata");
    execFileSync("git", ["worktree", "add", "-b", "retained-pr", worktreePath, "main"], {
      cwd: sourceCwd,
      stdio: "pipe",
    });
    const untrustedSource = sampleUntrustedSource(57);
    await writePaseoWorktreeMetadata(worktreePath, {
      baseRefName: "main",
      untrustedSource,
    });
    gitRoots.add(sourceCwd);
    gitRoots.add(worktreePath);

    const approved = await addWorktreeRecord({ sourceCwd, worktreePath }, "feature/approved");
    await workspaceRegistry.archive(approved.workspaceId, ARCHIVED_AT);

    const restored = await provisioning.ensureWorkspaceRecordUnarchived(
      (await workspaceRegistry.get(approved.workspaceId))!,
    );

    expect(restored.archivedAt).toBeNull();
    expect(restored.untrustedSource).toEqual(untrustedSource);
  });

  test("creating a directory workspace ignores archived unapproved records on the same path", async () => {
    const dirs = createCheckoutDirs("dir-reused-path");
    const oldUntrusted = await addWorktreeRecord(
      dirs,
      "contributor/pr-58",
      sampleUntrustedSource(58),
    );
    await workspaceRegistry.archive(oldUntrusted.workspaceId, ARCHIVED_AT);

    const opened = await provisioning.createWorkspaceForDirectory(dirs.worktreePath);

    expect(opened.untrustedSource).toBeUndefined();
  });

  test("unarchiving an old unapproved workspace onto a live approved checkout drops its stale untrustedSource", async () => {
    const dirs = createCheckoutDirs("unarchive-stale-block");
    const oldUntrusted = await addWorktreeRecord(
      dirs,
      "contributor/pr-59",
      sampleUntrustedSource(59),
    );
    await workspaceRegistry.archive(oldUntrusted.workspaceId, ARCHIVED_AT);
    const archivedOldUntrusted = (await workspaceRegistry.get(oldUntrusted.workspaceId))!;

    await addWorktreeRecord(dirs, "feature/fresh-approved");

    const unarchived = await provisioning.ensureWorkspaceRecordUnarchived(archivedOldUntrusted);

    expect(unarchived.archivedAt).toBeNull();
    expect(unarchived.untrustedSource).toBeUndefined();
    expect(
      (await workspaceRegistry.get(oldUntrusted.workspaceId))?.untrustedSource,
    ).toBeUndefined();
  });

  test("canceled-archive undo with an active workspace record holds broadcast without hiding directory reads", async () => {
    const dirs = createCheckoutDirs("canceled-undo-defer");
    const active = await addWorktreeRecord(dirs, "feature/canceled-undo");
    const observedStates: Array<{ publicationDeferred: boolean; broadcastDeferred: boolean }> = [];
    const customProvisioning = createWorkspaceProvisioningService({
      serverId: "srv_test",
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      unarchiveWorkspaceAgents: async ({ workspaceId }) => {
        observedStates.push({
          publicationDeferred: workspaceRegistry.isPublicationDeferred(workspaceId),
          broadcastDeferred: workspaceRegistry.isBroadcastDeferred(workspaceId),
        });
      },
      isDirectory,
      logger,
    });

    await customProvisioning.ensureWorkspaceRecordUnarchived(active, ARCHIVED_AT);

    expect(observedStates).toEqual([{ publicationDeferred: false, broadcastDeferred: true }]);
    expect(workspaceRegistry.isPublicationDeferred(active.workspaceId)).toBe(false);
    expect(workspaceRegistry.isBroadcastDeferred(active.workspaceId)).toBe(false);
  });

  test("agent unarchive failure still releases deferred publication and publishes the recovered workspace", async () => {
    const dirs = createCheckoutDirs("partial-unarchive-failure");
    const record = await addWorktreeRecord(dirs, "feature/partial-failure");
    await workspaceRegistry.archive(record.workspaceId, ARCHIVED_AT);
    const archivedRecord = (await workspaceRegistry.get(record.workspaceId))!;
    const publishedIds: string[] = [];
    const unsub = workspaceRegistry.subscribeToMutations((mutation) => {
      if (mutation.kind === "upsert") publishedIds.push(mutation.workspaceId);
    });
    const failingProvisioning = createWorkspaceProvisioningService({
      serverId: "srv_test",
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      unarchiveWorkspaceAgents: async () => {
        throw new Error("provider unarchive failed");
      },
      isDirectory,
      logger,
    });

    await expect(
      failingProvisioning.ensureWorkspaceRecordUnarchived(archivedRecord),
    ).rejects.toThrow("provider unarchive failed");
    unsub();

    expect(workspaceRegistry.isPublicationDeferred(record.workspaceId)).toBe(false);
    expect(publishedIds).toEqual([record.workspaceId]);
  });

  test("createWorkspaceForManagedDirectory allocates isolated $PASEO_HOME/workspaces directories in parallel without a project", async () => {
    const managedProvisioning = createWorkspaceProvisioningService({
      paseoHome: tmpDir,
      unarchiveWorkspaceAgents: async () => {},
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      isDirectory,
      logger,
    });

    const [first, second] = await Promise.all([
      managedProvisioning.createWorkspaceForManagedDirectory({ title: "Task one" }),
      managedProvisioning.createWorkspaceForManagedDirectory({ title: "Task two" }),
    ]);

    expect(first.workspaceId).not.toBe(second.workspaceId);
    expect(first).toMatchObject({
      projectId: null,
      kind: "directory",
      isPaseoOwnedDirectory: true,
      title: "Task one",
      cwd: path.join(tmpDir, "workspaces", first.workspaceId),
    });
    expect(second).toMatchObject({
      projectId: null,
      kind: "directory",
      isPaseoOwnedDirectory: true,
      title: "Task two",
      cwd: path.join(tmpDir, "workspaces", second.workspaceId),
    });
    expect(statSync(first.cwd).isDirectory()).toBe(true);
    expect(statSync(second.cwd).isDirectory()).toBe(true);
    expect(await projectRegistry.list()).toEqual([]);
  });

  test("createWorkspaceForManagedDirectory removes the allocated directory if registry write fails", async () => {
    const failingRegistry: WorkspaceRegistry = {
      ...workspaceRegistry,
      get: (id) => workspaceRegistry.get(id),
      listAll: () => workspaceRegistry.listAll(),
      listActive: () => workspaceRegistry.listActive(),
      update: (id, updater, context) => workspaceRegistry.update(id, updater, context),
      upsert: async () => {
        throw new Error("disk full");
      },
      archive: (id, ts) => workspaceRegistry.archive(id, ts),
      unarchive: (id) => workspaceRegistry.unarchive(id),
      subscribeToMutations: (cb) => workspaceRegistry.subscribeToMutations(cb),
    };
    const failingProvisioning = createWorkspaceProvisioningService({
      paseoHome: tmpDir,
      unarchiveWorkspaceAgents: async () => {},
      workspaceRegistry: failingRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      isDirectory,
      logger,
    });

    const workspaceId = "wks_deadbeefcafebabe";
    await expect(
      failingProvisioning.createWorkspaceForManagedDirectory({ workspaceId }),
    ).rejects.toThrow("disk full");
    expect(await isDirectory(path.join(tmpDir, "workspaces", workspaceId))).toBe(false);
  });

  test("ensureWorkspaceRecordUnarchived restores a projectless workspace without touching projects", async () => {
    const managedProvisioning = createWorkspaceProvisioningService({
      paseoHome: tmpDir,
      unarchiveWorkspaceAgents: async () => {},
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      isDirectory,
      logger,
    });
    const created = await managedProvisioning.createWorkspaceForManagedDirectory({
      title: "Standalone",
    });
    await workspaceRegistry.archive(created.workspaceId, ARCHIVED_AT);
    const archived = (await workspaceRegistry.get(created.workspaceId))!;

    const unarchived = await managedProvisioning.ensureWorkspaceRecordUnarchived(archived);

    expect(unarchived).toMatchObject({
      workspaceId: created.workspaceId,
      projectId: null,
      isPaseoOwnedDirectory: true,
      archivedAt: null,
    });
    expect(await projectRegistry.list()).toEqual([]);
  });

  test("createWorkspaceForManagedDirectory rejects invalid workspaceId formats", async () => {
    const managedProvisioning = createWorkspaceProvisioningService({
      paseoHome: tmpDir,
      unarchiveWorkspaceAgents: async () => {},
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      isDirectory,
      logger,
    });

    await expect(
      managedProvisioning.createWorkspaceForManagedDirectory({ workspaceId: "../../escape" }),
    ).rejects.toThrow("Invalid managed workspace id");
    await expect(
      managedProvisioning.createWorkspaceForManagedDirectory({ workspaceId: "ws-not-hex" }),
    ).rejects.toThrow("Invalid managed workspace id");
  });

  test("createWorkspaceForDirectory and createWorkspaceBesideDirectory keep managed directories projectless without creating a project", async () => {
    const managedProvisioning = createWorkspaceProvisioningService({
      paseoHome: tmpDir,
      unarchiveWorkspaceAgents: async () => {},
      workspaceRegistry,
      projectRegistry,
      workspaceGitService: gitService(),
      isDirectory,
      logger,
    });
    const managed = await managedProvisioning.createWorkspaceForManagedDirectory({
      title: "Primary standalone",
    });

    const direct = await managedProvisioning.createWorkspaceForDirectory(
      managed.cwd,
      "Adopted local",
    );
    expect(direct).toMatchObject({
      projectId: null,
      cwd: managed.cwd,
      kind: "directory",
      isPaseoOwnedDirectory: true,
      title: "Adopted local",
    });
    expect(await projectRegistry.list()).toEqual([]);

    const imported = await managedProvisioning.runInImportWorkspace(
      { cwd: managed.cwd, newWorkspace: true },
      async (workspace) => workspace,
    );
    expect(imported.createdWorkspace).toMatchObject({
      projectId: null,
      cwd: managed.cwd,
      kind: "directory",
      isPaseoOwnedDirectory: true,
    });
    expect(await projectRegistry.list()).toEqual([]);

    await expect(managedProvisioning.findOrCreateProjectForDirectory(managed.cwd)).rejects.toThrow(
      "Cannot add a Paseo-managed workspace directory as a project",
    );
    expect(await projectRegistry.list()).toEqual([]);

    const nestedSubdir = path.join(managed.cwd, "packages", "nested");
    mkdirSync(nestedSubdir, { recursive: true });
    const nestedWorkspace = await managedProvisioning.createWorkspaceForDirectory(
      nestedSubdir,
      "Nested subdir",
      undefined,
      { inheritWorktreeProject: true },
    );
    expect(nestedWorkspace).toMatchObject({
      projectId: null,
      cwd: nestedSubdir,
      isPaseoOwnedDirectory: false,
    });
    expect(await projectRegistry.list()).toEqual([]);

    await expect(managedProvisioning.findOrCreateProjectForDirectory(nestedSubdir)).rejects.toThrow(
      "Cannot add a Paseo-managed workspace directory as a project",
    );

    await expect(
      managedProvisioning.createWorkspaceForWorktree({
        sourceCwd: managed.cwd,
        repoRoot: managed.cwd,
        cwd: path.join(tmpDir, "worktrees", "wt-1"),
        worktreeRoot: path.join(tmpDir, "worktrees", "wt-1"),
        branch: "feature",
        baseBranch: "main",
        title: "Worktree from managed",
      }),
    ).rejects.toThrow("Cannot create a worktree from a projectless managed workspace directory");
    expect(await projectRegistry.list()).toEqual([]);
  });
});
