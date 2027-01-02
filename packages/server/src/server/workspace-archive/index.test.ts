import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createWorktree } from "../../utils/worktree.js";
import type { ForgeService } from "../../services/forge-service.js";
import { createTestProjectConfigStore } from "../../test-utils/project-config-store.js";
import { WorkspaceArchiveOperations } from "../workspace-archive-operations.js";
import type { ActiveWorkspaceRef, ArchiveDependencies } from "../workspace-archive-service.js";
import {
  createWorkspaceArchive,
  formatArchiveWarningsSummary,
  resolveWorkspaceBackingDirectoryPath,
  resolveWorkspaceBackingKey,
} from "./index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createGitRepo(): { tempDir: string; repoDir: string; paseoHome: string } {
  const tempDir = realpathSync.native(mkdtempSync(path.join(tmpdir(), "paseo-archive-safety-")));
  tempDirs.push(tempDir);
  const repoDir = path.join(tempDir, "repo");
  const paseoHome = path.join(tempDir, ".paseo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  return { tempDir, repoDir, paseoHome };
}

function createDeps(input: {
  paseoHome: string;
  activeWorkspaces: ActiveWorkspaceRef[];
  liveAgents?: Array<{ id: string; workspaceId?: string; lifecycle: string; internal?: boolean }>;
  workspaceArchiveOperations?: WorkspaceArchiveOperations;
}): {
  deps: ArchiveDependencies;
  spies: {
    stopWorkspaceSetup: ReturnType<typeof vi.fn>;
    markWorkspaceArchiving: ReturnType<typeof vi.fn>;
    archiveAgent: ReturnType<typeof vi.fn>;
    killTerminalsForWorkspace: ReturnType<typeof vi.fn>;
    archiveWorkspaceRecord: ReturnType<typeof vi.fn>;
    invalidateWorktrees: ReturnType<typeof vi.fn>;
    scheduleRefreshForCwd: ReturnType<typeof vi.fn>;
  };
} {
  let active = [...input.activeWorkspaces];
  const stopWorkspaceSetup = vi.fn(async () => undefined);
  const markWorkspaceArchiving = vi.fn();
  const archiveAgent = vi.fn(async () => undefined);
  const killTerminalsForWorkspace = vi.fn(async () => undefined);
  const archiveWorkspaceRecord = vi.fn(async (workspaceId: string) => {
    active = active.filter((w) => w.workspaceId !== workspaceId);
  });
  const invalidateWorktrees = vi.fn();
  const scheduleRefreshForCwd = vi.fn();

  const liveAgents = input.liveAgents ?? [];
  const deps: ArchiveDependencies = {
    paseoHome: input.paseoHome,
    lifecycle: null,
    workspaceArchiveOperations:
      input.workspaceArchiveOperations ?? new WorkspaceArchiveOperations(),
    github: { invalidate: vi.fn() } as unknown as ForgeService,
    workspaceGitService: {
      invalidateWorktrees,
      scheduleRefreshForCwd,
    },
    projectConfigStore: createTestProjectConfigStore(),
    agentManager: {
      listAgents: vi.fn((opts?: { includeInternal?: boolean }) =>
        liveAgents.filter((agent) => opts?.includeInternal === true || !agent.internal),
      ) as unknown as ArchiveDependencies["agentManager"]["listAgents"],
      getAgent: vi.fn((id: string) =>
        liveAgents.find((a) => a.id === id),
      ) as unknown as ArchiveDependencies["agentManager"]["getAgent"],
      archiveAgent,
      archiveSnapshot: vi.fn(async () => undefined),
    },
    agentStorage: {
      listByWorkspace: vi.fn(async () => []),
    },
    findWorkspaceIdForCwd: vi.fn(async () => null),
    listActiveWorkspaces: vi.fn(async () => active),
    archiveWorkspaceRecord,
    emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => undefined),
    markWorkspaceArchiving,
    clearWorkspaceArchiving: vi.fn(),
    killTerminalsForWorkspace,
    stopWorkspaceSetup,
    assertWorkspaceAutomationAllowed: vi.fn(async () => undefined),
    isCheckoutUntrusted: vi.fn(async () => false),
  };

  return {
    deps,
    spies: {
      stopWorkspaceSetup,
      markWorkspaceArchiving,
      archiveAgent,
      killTerminalsForWorkspace,
      archiveWorkspaceRecord,
      invalidateWorktrees,
      scheduleRefreshForCwd,
    },
  };
}

describe("formatArchiveWarningsSummary", () => {
  test("names the plugin that reported the first warning and counts the rest", () => {
    expect(
      formatArchiveWarningsSummary([
        { message: "Preview is live.", plugin: { id: "preview-guard", name: "Preview Guard" } },
        { code: "directory.not_empty", message: "The folder has 2 items that will be deleted." },
      ]),
    ).toBe("Preview Guard: Preview is live. (+1 more warning)");
    expect(
      formatArchiveWarningsSummary([
        { code: "directory.not_empty", message: "The folder has 2 items that will be deleted." },
      ]),
    ).toBe("The folder has 2 items that will be deleted.");
  });
});

describe("WorkspaceArchive safety engine", () => {
  test("blocks non-forced archive on a dirty worktree with zero mutations", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "dirty-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "dirty-wt", baseBranch: "main" },
    });
    const dirtyFile = path.join(worktree.worktreePath, "untracked.txt");
    writeFileSync(dirtyFile, "line 1\nline 2\n");

    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_dirty",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const { deps, spies } = createDeps({
      paseoHome,
      activeWorkspaces: [workspace],
      liveAgents: [{ id: "agent-idle", workspaceId: "wks_dirty", lifecycle: "idle" }],
    });
    const archive = createWorkspaceArchive(deps);

    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_dirty" },
      requestId: "req-dirty",
    });

    expect(result.status).toBe("blocked");
    if (result.status !== "blocked") throw new Error("expected blocked");
    expect(result.warnings).toEqual([
      {
        code: "worktree.uncommitted_changes",
        params: { files: 1, additions: 2, deletions: 0 },
        message: "1 file has uncommitted changes that will be deleted.",
      },
    ]);
    expect(spies.stopWorkspaceSetup).not.toHaveBeenCalled();
    expect(spies.markWorkspaceArchiving).not.toHaveBeenCalled();
    expect(spies.archiveAgent).not.toHaveBeenCalled();
    expect(spies.killTerminalsForWorkspace).not.toHaveBeenCalled();
    expect(spies.archiveWorkspaceRecord).not.toHaveBeenCalled();
    expect(existsSync(dirtyFile)).toBe(true);
  });

  test("does not warn for unpushed commits in a clean worktree", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "unpushed-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "unpushed-wt", baseBranch: "main" },
    });
    writeFileSync(path.join(worktree.worktreePath, "committed.txt"), "saved\n");
    execFileSync("git", ["add", "committed.txt"], { cwd: worktree.worktreePath, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "local commit"], {
      cwd: worktree.worktreePath,
      stdio: "pipe",
    });

    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_unpushed",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace] });
    const archive = createWorkspaceArchive(deps);

    const inspected = await archive.inspect(["wks_unpushed"]);
    expect(inspected).toEqual([{ workspaceId: "wks_unpushed", warnings: [], error: null }]);

    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_unpushed" },
      requestId: "req-unpushed",
    });
    expect(result).toMatchObject({
      status: "archived",
      archivedWorkspaceIds: ["wks_unpushed"],
      removedDirectory: true,
    });
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  test("inspecting a truly archived workspace returns an error", async () => {
    const { paseoHome } = createGitRepo();
    const { deps } = createDeps({ paseoHome, activeWorkspaces: [] });
    deps.getWorkspace = async () =>
      ({ workspaceId: "wks_archived", archivedAt: "2026-12-15T00:00:00.000Z" }) as Awaited<
        ReturnType<NonNullable<ArchiveDependencies["getWorkspace"]>>
      >;
    const archive = createWorkspaceArchive(deps);

    expect(await archive.inspect(["wks_archived"])).toEqual([
      { workspaceId: "wks_archived", warnings: [], error: "Workspace is already archived" },
    ]);
  });

  test("inspecting a workspace with an in-flight Undo restore awaits recovery and returns real warnings", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "undo-inspect-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "undo-inspect-wt", baseBranch: "main" },
    });
    writeFileSync(path.join(worktree.worktreePath, "dirty.txt"), "unsaved\n");

    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_restoring",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const operations = new WorkspaceArchiveOperations();
    let archivedAt: string | null = "2026-12-15T00:00:00.000Z";
    const { deps } = createDeps({
      paseoHome,
      activeWorkspaces: [],
      workspaceArchiveOperations: operations,
    });
    deps.listActiveWorkspaces = async () => (archivedAt ? [] : [workspace]);
    deps.getWorkspace = async () =>
      ({ ...workspace, archivedAt }) as Awaited<
        ReturnType<NonNullable<ArchiveDependencies["getWorkspace"]>>
      >;
    const archive = createWorkspaceArchive(deps);

    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const undoPromise = operations.undo("wks_restoring", async () => {
      await restoreGate;
      archivedAt = null;
    });

    let inspectSettled = false;
    const inspectPromise = archive.inspect(["wks_restoring"]).then((result) => {
      inspectSettled = true;
      return result;
    });

    // While Undo restore is still running, inspect must wait instead of returning empty warnings.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inspectSettled).toBe(false);

    releaseRestore();
    await undoPromise;

    expect(await inspectPromise).toEqual([
      {
        workspaceId: "wks_restoring",
        warnings: [
          expect.objectContaining({
            code: "worktree.uncommitted_changes",
            params: { files: 1, additions: 1, deletions: 0 },
          }),
        ],
        error: null,
      },
    ]);
  });

  test("inspecting a workspace whose Undo is queued behind an in-flight archive checks disk without deadlocking", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "undo-queued-behind-teardown",
      paseoHome,
      source: { kind: "branch-off", branchName: "undo-queued-behind-teardown", baseBranch: "main" },
    });
    writeFileSync(path.join(worktree.worktreePath, "dirty.txt"), "unsaved\n");

    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_queued_undo",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const operations = new WorkspaceArchiveOperations();
    const archivedAt = "2026-12-15T00:00:00.000Z";
    const { deps } = createDeps({
      paseoHome,
      activeWorkspaces: [],
      workspaceArchiveOperations: operations,
    });
    deps.listActiveWorkspaces = async () => [];
    deps.getWorkspace = async () =>
      ({ ...workspace, archivedAt }) as Awaited<
        ReturnType<NonNullable<ArchiveDependencies["getWorkspace"]>>
      >;
    const archive = createWorkspaceArchive(deps);

    let releaseTeardown!: () => void;
    const teardownGate = new Promise<void>((resolve) => {
      releaseTeardown = resolve;
    });
    const runningArchive = operations.archive("wks_queued_undo", async () => {
      await teardownGate;
      return {
        status: "archived",
        archivedAt,
        archivedAgentIds: [],
        archivedWorkspaceIds: ["wks_queued_undo"],
        removedDirectory: false,
      };
    });
    const queuedUndo = operations.undo("wks_queued_undo", async () => undefined);

    // Inspect must return real warnings immediately without waiting for teardownGate to release.
    const inspected = await archive.inspect(["wks_queued_undo"]);
    expect(inspected).toEqual([
      {
        workspaceId: "wks_queued_undo",
        warnings: [
          expect.objectContaining({
            code: "worktree.uncommitted_changes",
            params: { files: 1, additions: 1, deletions: 0 },
          }),
        ],
        error: null,
      },
    ]);

    releaseTeardown();
    await Promise.all([runningArchive, queuedUndo]);
  });

  test("evaluates willDispose against workspaces outside the inspected set for shared worktrees", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "shared-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "shared-wt", baseBranch: "main" },
    });
    writeFileSync(path.join(worktree.worktreePath, "dirty.txt"), "unsaved\n");

    const wsA: ActiveWorkspaceRef = {
      workspaceId: "wks_a",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const wsB: ActiveWorkspaceRef = {
      workspaceId: "wks_b",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const { deps } = createDeps({ paseoHome, activeWorkspaces: [wsA, wsB] });
    const archive = createWorkspaceArchive(deps);

    expect(await archive.inspect(["wks_a"])).toEqual([
      { workspaceId: "wks_a", warnings: [], error: null },
    ]);
    expect(await archive.inspect(["wks_b"])).toEqual([
      { workspaceId: "wks_b", warnings: [], error: null },
    ]);

    const both = await archive.inspect(["wks_a", "wks_b"]);
    expect(both).toEqual([
      {
        workspaceId: "wks_a",
        warnings: [
          expect.objectContaining({
            code: "worktree.uncommitted_changes",
            params: { files: 1, additions: 1, deletions: 0 },
          }),
        ],
        error: null,
      },
      {
        workspaceId: "wks_b",
        warnings: [
          expect.objectContaining({
            code: "worktree.uncommitted_changes",
            params: { files: 1, additions: 1, deletions: 0 },
          }),
        ],
        error: null,
      },
    ]);

    // Archiving the first sibling succeeds without warning and keeps the worktree.
    const first = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_a" },
      requestId: "req-a",
    });
    expect(first).toMatchObject({ status: "archived", removedDirectory: false });
    expect(existsSync(worktree.worktreePath)).toBe(true);

    // Archiving the second (last) sibling now blocks on uncommitted changes.
    const second = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_b" },
      requestId: "req-b",
    });
    expect(second).toMatchObject({
      status: "blocked",
      warnings: [expect.objectContaining({ code: "worktree.uncommitted_changes" })],
    });
  });

  test("blocks on running non-actor agents, excludes actorAgentId, and allows force", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_ext",
      cwd: repoDir,
      kind: "local_checkout",
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: repoDir,
    };
    const { deps, spies } = createDeps({
      paseoHome,
      activeWorkspaces: [workspace],
      liveAgents: [
        { id: "agent-self", workspaceId: "wks_ext", lifecycle: "running" },
        { id: "agent-other", workspaceId: "wks_ext", lifecycle: "running" },
        { id: "agent-internal", workspaceId: "wks_ext", lifecycle: "running", internal: true },
      ],
    });
    const archive = createWorkspaceArchive(deps);

    const blockedAll = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_ext" },
      requestId: "req-1",
    });
    expect(blockedAll).toEqual({
      status: "blocked",
      warnings: [
        {
          code: "agents.running",
          params: { count: 2 },
          message: "2 agents are still running and will be stopped.",
        },
      ],
    });

    const blockedOther = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_ext" },
      actorAgentId: "agent-self",
      requestId: "req-2",
    });
    expect(blockedOther).toEqual({
      status: "blocked",
      warnings: [
        {
          code: "agents.running",
          params: { count: 1 },
          message: "1 agent is still running and will be stopped.",
        },
      ],
    });
    expect(spies.archiveWorkspaceRecord).not.toHaveBeenCalled();

    const forced = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_ext" },
      force: true,
      requestId: "req-3",
    });
    expect(forced).toMatchObject({ status: "archived", archivedWorkspaceIds: ["wks_ext"] });
  });

  test("an agent that starts while a plugin check runs still blocks the archive", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_late",
      cwd: repoDir,
      kind: "local_checkout",
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: repoDir,
    };
    const liveAgents: Array<{ id: string; workspaceId: string; lifecycle: string }> = [];
    const { deps, spies } = createDeps({ paseoHome, activeWorkspaces: [workspace], liveAgents });
    const archive = createWorkspaceArchive(deps, {
      extraChecks: [
        {
          name: "slow-plugin",
          kind: "plugin",
          async check() {
            liveAgents.push({ id: "agent-late", workspaceId: "wks_late", lifecycle: "running" });
            return [];
          },
        },
      ],
    });

    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_late" },
      requestId: "req-late",
    });
    expect(result).toEqual({
      status: "blocked",
      warnings: [
        {
          code: "agents.running",
          params: { count: 1 },
          message: "1 agent is still running and will be stopped.",
        },
      ],
    });
    expect(spies.archiveWorkspaceRecord).not.toHaveBeenCalled();
  });

  test("allows an agent to archive its own workspace when no other agents are running", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_self",
      cwd: repoDir,
      kind: "local_checkout",
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: repoDir,
    };
    const { deps } = createDeps({
      paseoHome,
      activeWorkspaces: [workspace],
      liveAgents: [{ id: "agent-self", workspaceId: "wks_self", lifecycle: "running" }],
    });
    const archive = createWorkspaceArchive(deps);

    const archived = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_self" },
      actorAgentId: "agent-self",
      requestId: "req-self",
    });
    expect(archived).toMatchObject({ status: "archived", archivedWorkspaceIds: ["wks_self"] });
  });

  test("compat skipBuiltInChecks preserves legacy directoryLeftBehind on dirty worktrees", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "compat-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "compat-wt", baseBranch: "main" },
    });
    writeFileSync(path.join(worktree.worktreePath, "dirty.txt"), "keep\n");

    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_compat",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace] });
    const archive = createWorkspaceArchive(deps);

    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_compat" },
      skipBuiltInChecks: true,
      requestId: "req-compat",
    });

    expect(result).toMatchObject({
      status: "archived",
      archivedWorkspaceIds: ["wks_compat"],
      removedDirectory: false,
      directoryLeftBehind: {
        path: worktree.worktreePath,
        reason: "The worktree has uncommitted changes.",
      },
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("surfaces WorktreeTeardownError in directoryLeftBehind (#8599)", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: { teardown: ["node -e \"console.error('boom'); process.exit(1)\""] },
      }),
    );
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "add failing teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });

    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "teardown-fail",
      paseoHome,
      source: { kind: "branch-off", branchName: "teardown-fail", baseBranch: "main" },
    });
    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_td",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace] });
    const archive = createWorkspaceArchive(deps);

    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_td" },
      requestId: "req-td",
    });

    expect(result).toMatchObject({
      status: "archived",
      archivedWorkspaceIds: ["wks_td"],
      removedDirectory: false,
      directoryLeftBehind: {
        path: worktree.worktreePath,
        reason: expect.stringContaining("boom"),
      },
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("does not forward archive cancellation signal into plugin worktree disposal once past checkpoint", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "plugin-dispose-signal",
      paseoHome,
      source: { kind: "branch-off", branchName: "plugin-dispose-signal", baseBranch: "main" },
    });
    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_plugin_dispose",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
      worktreeManagerPluginId: "plugin.worktree",
    };
    const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace] });
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    deps.worktreeManagers = {
      removeWorktree: vi.fn(async (_request, options) => {
        seenSignal = options?.signal;
        // Simulate an Undo aborting the archive signal while plugin removal is already underway.
        controller.abort();
        rmSync(worktree.worktreePath, { recursive: true, force: true });
        return { pluginId: "plugin.worktree" };
      }),
    };
    const archive = createWorkspaceArchive(deps);

    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: "wks_plugin_dispose" },
      requestId: "req-plugin-dispose",
      signal: controller.signal,
    });

    expect(seenSignal).toBeUndefined();
    expect(result).toMatchObject({
      status: "archived",
      archivedWorkspaceIds: ["wks_plugin_dispose"],
      removedDirectory: true,
    });
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  describe("managed directory backing", () => {
    function createManagedWorkspace(workspaceId = "wks_aaaaaaaaaaaaaaaa"): {
      paseoHome: string;
      managedDir: string;
      workspace: ActiveWorkspaceRef;
    } {
      const { paseoHome } = createGitRepo();
      const managedDir = path.join(paseoHome, "workspaces", workspaceId);
      mkdirSync(managedDir, { recursive: true });
      return {
        paseoHome,
        managedDir,
        workspace: {
          workspaceId,
          cwd: managedDir,
          kind: "directory",
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          isPaseoOwnedDirectory: true,
          mainRepoRoot: null,
        },
      };
    }

    test("archives an empty managed directory silently and removes it", async () => {
      const { paseoHome, managedDir, workspace } = createManagedWorkspace();
      const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace] });
      const archive = createWorkspaceArchive(deps);

      expect(await archive.inspect([workspace.workspaceId])).toEqual([
        { workspaceId: workspace.workspaceId, warnings: [], error: null },
      ]);
      const result = await archive.archive({
        scope: { kind: "workspace", workspaceId: workspace.workspaceId },
        requestId: "req-empty",
      });

      expect(result).toMatchObject({
        status: "archived",
        archivedWorkspaceIds: [workspace.workspaceId],
        removedDirectory: true,
      });
      expect(result).not.toHaveProperty("directoryLeftBehind");
      expect(existsSync(managedDir)).toBe(false);
      expect(existsSync(path.join(paseoHome, "workspaces"))).toBe(true);
    });

    test("keeps a managed directory that another active workspace lives inside", async () => {
      const { paseoHome, managedDir, workspace } = createManagedWorkspace();
      const nestedDir = path.join(managedDir, "app");
      mkdirSync(nestedDir);
      writeFileSync(path.join(nestedDir, "index.ts"), "export {};\n");
      const nested: ActiveWorkspaceRef = {
        workspaceId: "wks_bbbbbbbbbbbbbbbb",
        cwd: nestedDir,
        kind: "directory",
        worktreeRoot: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      };
      const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace, nested] });
      const archive = createWorkspaceArchive(deps);

      // Nothing is lost, so there is nothing to warn about, and a forced archive keeps it too.
      expect(await archive.inspect([workspace.workspaceId])).toEqual([
        { workspaceId: workspace.workspaceId, warnings: [], error: null },
      ]);
      const result = await archive.archive({
        scope: { kind: "workspace", workspaceId: workspace.workspaceId },
        requestId: "req-nested-active",
        force: true,
      });

      expect(result).toMatchObject({ status: "archived", removedDirectory: false });
      expect(readFileSync(path.join(nestedDir, "index.ts"), "utf8")).toBe("export {};\n");
    });

    test.each([
      {
        name: "a file",
        populate: (dir: string) => writeFileSync(path.join(dir, "notes.txt"), "keep me\n"),
        file: "notes.txt",
      },
      {
        name: "a git init",
        populate: (dir: string) =>
          execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "pipe" }),
        file: ".git/HEAD",
      },
    ])(
      "blocks a non-empty managed directory ($name) with zero mutations",
      async ({ populate, file }) => {
        const { paseoHome, managedDir, workspace } = createManagedWorkspace();
        populate(managedDir);
        const { deps, spies } = createDeps({
          paseoHome,
          activeWorkspaces: [workspace],
          liveAgents: [{ id: "agent-idle", workspaceId: workspace.workspaceId, lifecycle: "idle" }],
        });
        const archive = createWorkspaceArchive(deps);
        const message = "This workspace's folder contains 1 item that will be permanently deleted.";
        const warning = { code: "directory.not_empty", params: { entries: 1 }, message };

        expect(await archive.inspect([workspace.workspaceId])).toEqual([
          { workspaceId: workspace.workspaceId, warnings: [warning], error: null },
        ]);
        const result = await archive.archive({
          scope: { kind: "workspace", workspaceId: workspace.workspaceId },
          requestId: "req-nonempty",
        });

        expect(result).toEqual({ status: "blocked", warnings: [warning] });
        expect(spies.markWorkspaceArchiving).not.toHaveBeenCalled();
        expect(spies.archiveAgent).not.toHaveBeenCalled();
        expect(spies.archiveWorkspaceRecord).not.toHaveBeenCalled();
        expect(existsSync(path.join(managedDir, file))).toBe(true);
      },
    );

    test("pluralizes the entry count", async () => {
      const { paseoHome, managedDir, workspace } = createManagedWorkspace();
      writeFileSync(path.join(managedDir, "a.txt"), "a");
      mkdirSync(path.join(managedDir, "sub"));
      const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace] });

      const [entry] = await createWorkspaceArchive(deps).inspect([workspace.workspaceId]);

      expect(entry?.warnings).toEqual([
        {
          code: "directory.not_empty",
          params: { entries: 2 },
          message: "This workspace's folder contains 2 items that will be permanently deleted.",
        },
      ]);
    });

    test("force deletes a non-empty managed directory including .git", async () => {
      const { paseoHome, managedDir, workspace } = createManagedWorkspace();
      execFileSync("git", ["init", "-b", "main"], { cwd: managedDir, stdio: "pipe" });
      writeFileSync(path.join(managedDir, "work.txt"), "x");
      const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace] });

      const result = await createWorkspaceArchive(deps).archive({
        scope: { kind: "workspace", workspaceId: workspace.workspaceId },
        force: true,
        requestId: "req-force",
      });

      expect(result).toMatchObject({ status: "archived", removedDirectory: true });
      expect(existsSync(managedDir)).toBe(false);
    });

    test("a file written between the check and a non-forced disposal survives", async () => {
      const { paseoHome, managedDir, workspace } = createManagedWorkspace();
      const { deps, spies } = createDeps({ paseoHome, activeWorkspaces: [workspace] });
      const lateFile = path.join(managedDir, "late.txt");
      // The record is archived after the check and before disposal: write the file there.
      const writeLateFile = async () => writeFileSync(lateFile, "written mid-archive\n");
      spies.archiveWorkspaceRecord.mockImplementationOnce(writeLateFile);

      const result = await createWorkspaceArchive(deps).archive({
        scope: { kind: "workspace", workspaceId: workspace.workspaceId },
        requestId: "req-toctou",
      });

      expect(result).toMatchObject({
        status: "archived",
        removedDirectory: false,
        directoryLeftBehind: { path: managedDir },
      });
      expect(readFileSync(lateFile, "utf8")).toBe("written mid-archive\n");
    });

    test("compat skipBuiltInChecks keeps a non-empty managed directory on disk", async () => {
      const { paseoHome, managedDir, workspace } = createManagedWorkspace();
      writeFileSync(path.join(managedDir, "legacy.txt"), "keep\n");
      const { deps } = createDeps({ paseoHome, activeWorkspaces: [workspace] });

      const result = await createWorkspaceArchive(deps).archive({
        scope: { kind: "workspace", workspaceId: workspace.workspaceId },
        skipBuiltInChecks: true,
        requestId: "req-legacy",
      });

      expect(result).toMatchObject({
        status: "archived",
        removedDirectory: false,
        directoryLeftBehind: { path: managedDir },
      });
      expect(readFileSync(path.join(managedDir, "legacy.txt"), "utf8")).toBe("keep\n");
    });

    test("never disposes a path outside its own managed workspace root", async () => {
      const { paseoHome } = createManagedWorkspace();
      const outside = path.join(path.dirname(paseoHome), "outside");
      mkdirSync(outside, { recursive: true });
      writeFileSync(path.join(outside, "precious.txt"), "x");
      const symlinked = path.join(paseoHome, "workspaces", "wks_bbbbbbbbbbbbbbbb");
      symlinkSync(outside, symlinked);
      const nested = path.join(paseoHome, "workspaces", "wks_aaaaaaaaaaaaaaaa", "project");
      mkdirSync(nested, { recursive: true });
      writeFileSync(path.join(nested, "kept.txt"), "x");
      const workspaces: ActiveWorkspaceRef[] = [
        {
          workspaceId: "wks_bbbbbbbbbbbbbbbb",
          cwd: symlinked,
          kind: "directory",
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          isPaseoOwnedDirectory: true,
          mainRepoRoot: null,
        },
        {
          workspaceId: "wks_nested",
          cwd: nested,
          kind: "directory",
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          isPaseoOwnedDirectory: true,
          mainRepoRoot: null,
        },
        {
          workspaceId: "wks_outside",
          cwd: outside,
          kind: "directory",
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          isPaseoOwnedDirectory: true,
          mainRepoRoot: null,
        },
      ];
      const { deps } = createDeps({ paseoHome, activeWorkspaces: workspaces });
      const archive = createWorkspaceArchive(deps);

      for (const workspace of workspaces) {
        const result = await archive.archive({
          scope: { kind: "workspace", workspaceId: workspace.workspaceId },
          force: true,
          requestId: `req-${workspace.workspaceId}`,
        });
        expect(result).toMatchObject({ status: "archived", removedDirectory: false });
      }

      expect(readFileSync(path.join(outside, "precious.txt"), "utf8")).toBe("x");
      expect(readFileSync(path.join(nested, "kept.txt"), "utf8")).toBe("x");
      expect(existsSync(path.join(paseoHome, "workspaces"))).toBe(true);
    });
  });

  test("resolves known workspace backing paths without async filesystem I/O before checkout gates", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "fast-path-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "fast-path-wt", baseBranch: "main" },
    });
    const managedDir = path.join(paseoHome, "workspaces", "wks_1111111111111111");
    mkdirSync(managedDir, { recursive: true });

    const cases: ActiveWorkspaceRef[] = [
      {
        workspaceId: "wks_wt",
        cwd: worktree.worktreePath,
        kind: "worktree",
        worktreeRoot: worktree.worktreePath,
        isPaseoOwnedWorktree: true,
        mainRepoRoot: repoDir,
      },
      {
        workspaceId: "wks_local",
        cwd: repoDir,
        kind: "local_checkout",
        worktreeRoot: repoDir,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: repoDir,
      },
      {
        workspaceId: "wks_managed",
        cwd: managedDir,
        kind: "directory",
        worktreeRoot: null,
        isPaseoOwnedWorktree: false,
        isPaseoOwnedDirectory: true,
        mainRepoRoot: null,
      },
    ];

    for (const workspace of cases) {
      let pathResolvedInMicrotasks = false;
      const pathPromise = resolveWorkspaceBackingDirectoryPath(workspace, { paseoHome }).then(
        (resolvedPath) => {
          pathResolvedInMicrotasks = true;
          return resolvedPath;
        },
      );
      let keyResolvedInMicrotasks = false;
      const keyPromise = resolveWorkspaceBackingKey(workspace, { paseoHome }).then((key) => {
        keyResolvedInMicrotasks = true;
        return key;
      });

      // Drain microtasks without yielding to the libuv I/O poll phase.
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }

      expect(pathResolvedInMicrotasks, `backing path for ${workspace.workspaceId}`).toBe(true);
      expect(keyResolvedInMicrotasks, `backing key for ${workspace.workspaceId}`).toBe(true);
      await Promise.all([pathPromise, keyPromise]);
    }
  });

  test("protects a built-in Paseo worktree when an active workspace lives inside a subdirectory", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "builtin-nested-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "builtin-nested-wt", baseBranch: "main" },
    });
    const nestedDir = path.join(worktree.worktreePath, "packages", "sub");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(nestedDir, "keep.txt"), "nested-active\n");

    const outerWorktree: ActiveWorkspaceRef = {
      workspaceId: "wks_outer_wt",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const nestedWorkspace: ActiveWorkspaceRef = {
      workspaceId: "wks_nested_dir",
      cwd: nestedDir,
      kind: "directory",
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    };
    const { deps } = createDeps({
      paseoHome,
      activeWorkspaces: [outerWorktree, nestedWorkspace],
    });
    const archive = createWorkspaceArchive(deps);

    expect(await archive.inspect([outerWorktree.workspaceId])).toEqual([
      { workspaceId: outerWorktree.workspaceId, warnings: [], error: null },
    ]);
    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: outerWorktree.workspaceId },
      force: true,
      requestId: "req-builtin-nested",
    });

    expect(result).toMatchObject({ status: "archived", removedDirectory: false });
    expect(readFileSync(path.join(nestedDir, "keep.txt"), "utf8")).toBe("nested-active\n");
  });

  test("preserveBacking archives a workspace inside a Paseo worktree without removing the worktree", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "borrowed-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "borrowed-wt", baseBranch: "main" },
    });
    const nestedDir = path.join(worktree.worktreePath, "packages", "sub");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(nestedDir, "keep.txt"), "borrowed\n");
    writeFileSync(path.join(worktree.worktreePath, "root.txt"), "root\n");
    // Commit the files so the borrowed worktree is clean: the reported bug deletes a
    // clean worktree, while a dirty one is (separately) blocked by disposal checks.
    execFileSync("git", ["add", "-A"], { cwd: worktree.worktreePath, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "borrowed files"], {
      cwd: worktree.worktreePath,
      stdio: "pipe",
    });

    // The record shape workspace provisioning creates for a directory inside an
    // existing Paseo worktree (e.g. a local schedule run pointed at that directory):
    // it carries the enclosing worktree placement even though it did not create it.
    const borrowedWorkspace: ActiveWorkspaceRef = {
      workspaceId: "wks_borrowed_dir",
      cwd: nestedDir,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const { deps, spies } = createDeps({
      paseoHome,
      activeWorkspaces: [borrowedWorkspace],
    });
    const archive = createWorkspaceArchive(deps);

    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: borrowedWorkspace.workspaceId },
      requestId: "req-preserve-borrowed",
      preserveBacking: true,
    });

    expect(result).toMatchObject({ status: "archived", removedDirectory: false });
    expect(spies.archiveWorkspaceRecord).toHaveBeenCalledWith(
      borrowedWorkspace.workspaceId,
      expect.any(String),
      undefined,
    );
    expect(readFileSync(path.join(nestedDir, "keep.txt"), "utf8")).toBe("borrowed\n");
    expect(readFileSync(path.join(worktree.worktreePath, "root.txt"), "utf8")).toBe("root\n");
  });

  test("preserveBacking archives without disposal warnings on a dirty borrowed worktree", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "borrowed-dirty-wt",
      paseoHome,
      source: { kind: "branch-off", branchName: "borrowed-dirty-wt", baseBranch: "main" },
    });
    const nestedDir = path.join(worktree.worktreePath, "packages", "sub");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(nestedDir, "keep.txt"), "borrowed-dirty\n");
    writeFileSync(path.join(worktree.worktreePath, "dirty.txt"), "uncommitted\n");

    const borrowedWorkspace: ActiveWorkspaceRef = {
      workspaceId: "wks_borrowed_dirty",
      cwd: nestedDir,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const { deps } = createDeps({
      paseoHome,
      activeWorkspaces: [borrowedWorkspace],
    });
    const archive = createWorkspaceArchive(deps);

    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: borrowedWorkspace.workspaceId },
      requestId: "req-preserve-borrowed-dirty",
      preserveBacking: true,
    });

    expect(result).toMatchObject({ status: "archived", removedDirectory: false });
    expect(readFileSync(path.join(nestedDir, "keep.txt"), "utf8")).toBe("borrowed-dirty\n");
    expect(readFileSync(path.join(worktree.worktreePath, "dirty.txt"), "utf8")).toBe(
      "uncommitted\n",
    );
  });

  test("serializes concurrent archive of a nested child and its enclosing managed directory so the managed dir is not orphaned", async () => {
    const { paseoHome } = createGitRepo();
    const managedDir = path.join(paseoHome, "workspaces", "wks_parent1111111111");
    const nestedDir = path.join(managedDir, "app");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(nestedDir, "index.ts"), "export {};\n");

    const parentWorkspace: ActiveWorkspaceRef = {
      workspaceId: "wks_parent1111111111",
      cwd: managedDir,
      kind: "directory",
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      isPaseoOwnedDirectory: true,
      mainRepoRoot: null,
    };
    const childWorkspace: ActiveWorkspaceRef = {
      workspaceId: "wks_child2222222222",
      cwd: nestedDir,
      kind: "directory",
      worktreeRoot: null,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: null,
    };

    const { deps, spies } = createDeps({
      paseoHome,
      activeWorkspaces: [parentWorkspace, childWorkspace],
    });
    let releaseChildArchive!: () => void;
    const childPaused = new Promise<void>((resolve) => {
      const originalArchiveRecord = spies.archiveWorkspaceRecord.getMockImplementation()!;
      spies.archiveWorkspaceRecord.mockImplementation(async (workspaceId: string) => {
        if (workspaceId === childWorkspace.workspaceId) {
          resolve();
          await new Promise<void>((resume) => {
            releaseChildArchive = resume;
          });
        }
        await originalArchiveRecord(workspaceId);
      });
    });

    const archive = createWorkspaceArchive(deps);
    // Start archiving child first, pause mid-archive, then start archiving enclosing managed parent.
    const childArchive = archive.archive({
      scope: { kind: "workspace", workspaceId: childWorkspace.workspaceId },
      requestId: "req-child",
    });
    await childPaused;

    const parentArchive = archive.archive({
      scope: { kind: "workspace", workspaceId: parentWorkspace.workspaceId },
      force: true,
      requestId: "req-parent",
    });

    // Give parent a moment to reach its backing gate before letting child finish.
    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseChildArchive();

    const [childResult, parentResult] = await Promise.all([childArchive, parentArchive]);
    expect(childResult).toMatchObject({ status: "archived", removedDirectory: false });
    expect(parentResult).toMatchObject({ status: "archived", removedDirectory: true });
    expect(existsSync(managedDir)).toBe(false);
  });

  test("PaseoWorktreeBacking invalidates worktrees and schedules main-repo refresh only after disposal removes the directory", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "post-dispose-refresh",
      paseoHome,
      source: { kind: "branch-off", branchName: "post-dispose-refresh", baseBranch: "main" },
    });

    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_post_dispose",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
    };
    const { deps, spies } = createDeps({ paseoHome, activeWorkspaces: [workspace] });
    const events: string[] = [];
    spies.invalidateWorktrees.mockImplementation(() => {
      events.push(`invalidateWorktrees:exists=${existsSync(worktree.worktreePath)}`);
    });
    spies.scheduleRefreshForCwd.mockImplementation((cwd: string) => {
      events.push(`scheduleRefreshForCwd:${cwd}:exists=${existsSync(worktree.worktreePath)}`);
    });

    const archive = createWorkspaceArchive(deps);
    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: workspace.workspaceId },
      requestId: "req-post-dispose",
    });

    expect(result).toMatchObject({ status: "archived", removedDirectory: true });
    expect(spies.invalidateWorktrees).toHaveBeenCalledTimes(1);
    expect(spies.scheduleRefreshForCwd).toHaveBeenCalledTimes(1);
    expect(spies.scheduleRefreshForCwd).toHaveBeenCalledWith(repoDir);
    expect(events).toEqual([
      "invalidateWorktrees:exists=false",
      `scheduleRefreshForCwd:${repoDir}:exists=false`,
    ]);
  });

  test("ExternalDirectoryBacking does not touch workspaceGitService when archiving", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_external_local",
      cwd: repoDir,
      kind: "local_checkout",
      worktreeRoot: repoDir,
      isPaseoOwnedWorktree: false,
      mainRepoRoot: repoDir,
    };
    const { deps, spies } = createDeps({ paseoHome, activeWorkspaces: [workspace] });

    const archive = createWorkspaceArchive(deps);
    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: workspace.workspaceId },
      requestId: "req-external",
    });

    expect(result).toMatchObject({ status: "archived", removedDirectory: false });
    expect(spies.invalidateWorktrees).not.toHaveBeenCalled();
    expect(spies.scheduleRefreshForCwd).not.toHaveBeenCalled();
  });

  test("PaseoWorktreeBacking does not invalidate worktrees or schedule refresh when disposal fails", async () => {
    const { repoDir, paseoHome } = createGitRepo();
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "failed-dispose-refresh",
      paseoHome,
      source: { kind: "branch-off", branchName: "failed-dispose-refresh", baseBranch: "main" },
    });

    const workspace: ActiveWorkspaceRef = {
      workspaceId: "wks_failed_dispose",
      cwd: worktree.worktreePath,
      kind: "worktree",
      worktreeRoot: worktree.worktreePath,
      isPaseoOwnedWorktree: true,
      mainRepoRoot: repoDir,
      worktreeManagerPluginId: "plugin-wt",
    };
    const { deps, spies } = createDeps({ paseoHome, activeWorkspaces: [workspace] });
    deps.worktreeManagers = {
      removeWorktree: vi.fn(async () => {
        throw new Error("plugin remove failed");
      }),
    };

    const archive = createWorkspaceArchive(deps);
    const result = await archive.archive({
      scope: { kind: "workspace", workspaceId: workspace.workspaceId },
      requestId: "req-failed-dispose",
    });

    expect(result).toMatchObject({
      status: "archived",
      removedDirectory: false,
      directoryLeftBehind: { path: worktree.worktreePath },
    });
    expect(spies.invalidateWorktrees).not.toHaveBeenCalled();
    expect(spies.scheduleRefreshForCwd).not.toHaveBeenCalled();
  });
});
