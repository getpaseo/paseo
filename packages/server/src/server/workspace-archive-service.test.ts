import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pino, { type Logger } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import type { ForgeService } from "../services/forge-service.js";
import { createRealpathAwarePathMatcher } from "../utils/path.js";
import {
  getPaseoWorktreeMetadataPath,
  readPaseoWorktreeMetadata,
  setPaseoWorktreeUntrustedSource,
} from "../utils/worktree-metadata.js";
import { archiveCommand } from "./worktree/commands.js";
import { createWorktree, listPaseoWorktrees, type WorktreeConfig } from "../utils/worktree.js";
import type { ManagedAgent } from "./agent/agent-manager.js";
import type { AgentStorage, StoredAgentRecord } from "./agent/agent-storage.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { WorkspaceArchiveOperations } from "./workspace-archive-operations.js";
import {
  archiveByScope,
  unarchiveWorkspaceAgents,
  type ActiveWorkspaceRef,
  type ArchiveDependencies,
  type ArchiveResult,
  resolveWorkspaceIdAtPath,
  WorkspaceArchiveCanceledError,
} from "./workspace-archive-service.js";
import {
  assertWorkspaceAutomationAllowedForWorkspace,
  clearWorkspaceAutomationBlock,
  isCheckoutUntrusted,
  WorkspaceAutomationBlockedError,
} from "./workspace-automation-gate.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedWorkspaceRegistry,
} from "./workspace-registry.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const target of cleanupPaths.splice(0)) {
    rmSync(target, { recursive: true, force: true });
  }
});

function createLogger(): Logger {
  const logger = pino({ level: "silent" });
  vi.spyOn(logger, "info").mockImplementation(() => undefined);
  vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  vi.spyOn(logger, "error").mockImplementation(() => undefined);
  return logger;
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
    getPullRequestCheckoutTarget: async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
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

let templateRepoDir: string;

beforeAll(() => {
  templateRepoDir = mkdtempSync(path.join(tmpdir(), "workspace-archive-template-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: templateRepoDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: templateRepoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], {
    cwd: templateRepoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "gc.auto", "0"], {
    cwd: templateRepoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "maintenance.auto", "false"], {
    cwd: templateRepoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"], {
    cwd: templateRepoDir,
    stdio: "pipe",
  });
});

afterAll(() => {
  rmSync(templateRepoDir, { recursive: true, force: true });
});

function createFixtureDirectory(): string {
  const tempDir = mkdtempSync(path.join(tmpdir(), "workspace-archive-service-"));
  cleanupPaths.push(tempDir);
  return tempDir;
}

function createGitRepo(): { tempDir: string; repoDir: string } {
  const tempDir = createFixtureDirectory();
  const repoDir = path.join(tempDir, "repo");
  cpSync(templateRepoDir, repoDir, { recursive: true });
  return { tempDir, repoDir };
}

async function createPaseoOwnedWorktree(
  repoDir: string,
  paseoHome: string,
  worktreeSlug: string,
): Promise<WorktreeConfig> {
  return createWorktree({
    cwd: repoDir,
    worktreeSlug,
    source: {
      kind: "branch-off",
      baseBranch: "main",
      branchName: worktreeSlug,
    },

    paseoHome,
  });
}

interface ArchiveDepsInput {
  paseoHome: string;
  activeWorkspaces: ActiveWorkspaceRef[];
  paseoWorktreesBaseRoot?: string;
  findWorkspaceIdForCwd?: (cwd: string) => Promise<string | null>;
}

interface ArchiveTestDependencies extends ArchiveDependencies {
  activeWorkspaces: ActiveWorkspaceRef[];
  archivedAgentIds: string[];
  archivedSnapshotIds: string[];
}

function createArchiveDeps(input: ArchiveDepsInput): ArchiveTestDependencies {
  const archivedWorkspaceIds = new Set<string>();
  const active = [...input.activeWorkspaces];
  const archivedAgentIds: string[] = [];
  const archivedSnapshotIds: string[] = [];

  return {
    paseoHome: input.paseoHome,
    paseoWorktreesBaseRoot: input.paseoWorktreesBaseRoot,
    github: createGitHubServiceStub(),
    workspaceGitService: {
      invalidateWorktrees: () => {},
      scheduleRefreshForCwd: () => {},
    } as Pick<WorkspaceGitService, "invalidateWorktrees" | "scheduleRefreshForCwd">,
    projectConfigStore: createTestProjectConfigStore(),
    agentManager: {
      listAgents: () => [],
      getAgent: () => null,
      archiveAgent: vi.fn(async (agentId: string) => {
        archivedAgentIds.push(agentId);
        return { archivedAt: new Date().toISOString() };
      }),
      archiveSnapshot: vi.fn(async (agentId: string, _archivedAt: string) => {
        archivedSnapshotIds.push(agentId);
        return {};
      }),
    },
    agentStorage: {
      listByWorkspace: async (): Promise<StoredAgentRecord[]> => [],
    } as Pick<AgentStorage, "listByWorkspace">,
    findWorkspaceIdForCwd: input.findWorkspaceIdForCwd ?? vi.fn(async () => null),
    listActiveWorkspaces: async () =>
      active.filter((workspace) => !archivedWorkspaceIds.has(workspace.workspaceId)),
    archiveWorkspaceRecord: async (workspaceId: string) => {
      archivedWorkspaceIds.add(workspaceId);
      const index = active.findIndex((workspace) => workspace.workspaceId === workspaceId);
      if (index !== -1) {
        active.splice(index, 1);
      }
    },
    emitWorkspaceUpdatesForWorkspaceIds: vi.fn(async () => {}),
    markWorkspaceArchiving: vi.fn(),
    clearWorkspaceArchiving: vi.fn(),
    killTerminalsForWorkspace: vi.fn(async () => {}),
    assertWorkspaceAutomationAllowed: async () => {},
    isCheckoutUntrusted: async () => false,
    sessionLogger: createLogger(),
    activeWorkspaces: active,
    archivedAgentIds,
    archivedSnapshotIds,
  };
}

function assertArchiveResult(
  result: ArchiveResult,
  expected: {
    archivedWorkspaceIds: string[];
    removedDirectory: boolean;
  },
): void {
  expect(result.archivedWorkspaceIds).toEqual(expected.archivedWorkspaceIds);
  expect(result.removedDirectory).toBe(expected.removedDirectory);
}

describe("archiveByScope", () => {
  test.each(["workspace", "worktree"] as const)(
    "%s archive preserves a restored external worktree despite its marker",
    async (kind) => {
      const { tempDir, repoDir } = createGitRepo();
      const paseoHome = path.join(tempDir, ".paseo");
      const recordedPath = path.join(tempDir, "external");
      execFileSync("git", ["worktree", "add", "-b", "external", recordedPath], {
        cwd: repoDir,
        stdio: "pipe",
      });
      execFileSync("git", ["worktree", "remove", recordedPath], { cwd: repoDir, stdio: "pipe" });
      const restored = await createWorktree({
        cwd: repoDir,
        paseoHome,
        worktreeSlug: "external",
        worktreePath: recordedPath,
        source: { kind: "restore", branchName: "external", baseRef: "main" },
      });
      expect(existsSync(await getPaseoWorktreeMetadataPath(restored.worktreePath))).toBe(true);
      const workspaceId = "external-workspace";
      const result = await archiveByScope(
        createArchiveDeps({
          paseoHome,
          activeWorkspaces: [
            {
              workspaceId,
              cwd: restored.worktreePath,
              kind: "worktree",
              worktreeRoot: restored.worktreePath,
              mainRepoRoot: repoDir,
              isPaseoOwnedWorktree: false,
            },
          ],
        }),
        {
          scope:
            kind === "workspace"
              ? { kind, workspaceId }
              : { kind, targetPath: restored.worktreePath },
          requestId: "archive-external",
        },
      );
      expect(result.removedDirectory).toBe(false);
      expect(existsSync(restored.worktreePath)).toBe(true);
      expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
    },
  );

  test("workspace scope archives the record and removes the directory on last reference", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "last-ref-workspace");
    const workspaceId = "ws-last-ref";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId,
            cwd: worktree.worktreePath,
            kind: "worktree",
          },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-last-ref-workspace",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [workspaceId],
      removedDirectory: true,
    });
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  test("workspace scope archives the record but leaves a plugin-placed directory whose marker is gone", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "unproven-workspace",
      source: { kind: "branch-off", baseBranch: "main", branchName: "unproven-workspace" },
      paseoHome,
      worktreePath: path.join(tempDir, "placed-worktree"),
    });
    // Remove the ownership marker: no proof remains for this path.
    rmSync(await getPaseoWorktreeMetadataPath(worktree.worktreePath), { force: true });
    const workspaceId = "ws-unproven";

    const logs: Array<{ targetPath: string; msg: string }> = [];
    const dependencies = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: worktree.worktreePath, kind: "worktree" }],
    });
    dependencies.sessionLogger = pino(
      { level: "warn" },
      {
        write(message) {
          logs.push(JSON.parse(message));
        },
      },
    );
    const result = await archiveByScope(dependencies, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-unproven-workspace",
    });

    assertArchiveResult(result, { archivedWorkspaceIds: [workspaceId], removedDirectory: false });
    expect(result.directoryLeftBehind?.path).toBe(worktree.worktreePath);
    expect(result.directoryLeftBehind?.reason).toContain("no ownership proof");
    expect(existsSync(worktree.worktreePath)).toBe(true);
    expect(logs).toContainEqual(
      expect.objectContaining({
        targetPath: worktree.worktreePath,
        msg: expect.stringContaining("no ownership proof"),
      }),
    );
  });

  test("archives a plugin-placed worktree by its discovered directory name", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktreePath = path.join(tempDir, "sibling-feature");
    await createWorktree({
      cwd: repoDir,
      paseoHome,
      worktreePath,
      worktreeSlug: "original-slug",
      source: { kind: "branch-off", branchName: "feature", baseBranch: "main" },
    });
    const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [] });
    const result = await archiveCommand(
      {
        ...dependencies,
        workspaceGitService: {
          ...dependencies.workspaceGitService,
          listWorktrees: (cwd) => listPaseoWorktrees({ cwd, paseoHome }),
        },
      },
      {
        repoRoot: repoDir,
        worktreeSlug: "sibling-feature",
        scope: "worktree",
        requestId: "slug-archive",
      },
    );
    expect(result).toMatchObject({ ok: true, removedAgents: [], removedDirectory: true });
    expect(existsSync(worktreePath)).toBe(false);
  });

  test("workspace scope deletes a plugin-placed directory on registry proof even with the marker gone", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "registry-proven-workspace",
      source: {
        kind: "branch-off",
        baseBranch: "main",
        branchName: "registry-proven-workspace",
      },
      paseoHome,
      worktreePath: path.join(tempDir, "placed-worktree"),
    });
    rmSync(await getPaseoWorktreeMetadataPath(worktree.worktreePath), { force: true });
    const workspaceId = "ws-registry-proven";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId,
            cwd: worktree.worktreePath,
            kind: "worktree",
            isPaseoOwnedWorktree: true,
            worktreeRoot: worktree.worktreePath,
            mainRepoRoot: repoDir,
          },
        ],
      }),
      { scope: { kind: "workspace", workspaceId }, requestId: "req-registry-proven-workspace" },
    );

    assertArchiveResult(result, { archivedWorkspaceIds: [workspaceId], removedDirectory: true });
    expect(result.directoryLeftBehind).toBeUndefined();
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  test("workspace scope runs teardown while keeping a directory referenced by a sibling", async () => {
    const { tempDir, repoDir } = createGitRepo();
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [
            "node -e \"require('fs').writeFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH + '/shared-teardown.log', 'ok')\"",
          ],
        },
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "shared teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "sibling-workspace");
    const workspaceA = "ws-sibling-a";
    const workspaceB = "ws-sibling-b";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          { workspaceId: workspaceA, cwd: worktree.worktreePath, kind: "worktree" },
          { workspaceId: workspaceB, cwd: worktree.worktreePath, kind: "local_checkout" },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId: workspaceA },
        requestId: "req-sibling-workspace",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [workspaceA],
      removedDirectory: false,
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
    expect(readFileSync(path.join(repoDir, "shared-teardown.log"), "utf8")).toBe("ok");
  });

  test("workspace scope skips teardown while repository automation is blocked", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const marker = path.join(repoDir, "blocked-teardown.log");
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [`node -e "require('fs').writeFileSync('${marker}', 'unsafe')"`],
        },
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "blocked teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "blocked-teardown");
    const workspaceId = "ws-blocked-teardown";
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [
        {
          workspaceId,
          cwd: worktree.worktreePath,
          kind: "worktree",
          worktreeRoot: worktree.worktreePath,
          isPaseoOwnedWorktree: true,
          mainRepoRoot: repoDir,
        },
      ],
    });
    deps.assertWorkspaceAutomationAllowed = async () => {
      throw new WorkspaceAutomationBlockedError({
        kind: "change_request",
        forge: "github",
        number: 42,
        headRepository: "contributor/paseo",
      });
    };

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-blocked-teardown",
    });

    expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
    expect(existsSync(marker)).toBe(false);
  });

  describe("teardown approval gating", () => {
    const sampleBlockedSource = (number = 42) => ({
      kind: "change_request" as const,
      forge: "github",
      number,
      headRepository: "contributor/paseo",
    });

    async function createTeardownWorktree(slug: string, options?: { nestedRelative?: string }) {
      const { tempDir, repoDir } = createGitRepo();
      const markerName = `${slug}-teardown.log`;
      const marker = path.join(repoDir, markerName);
      const configDir = options?.nestedRelative
        ? path.join(repoDir, options.nestedRelative)
        : repoDir;
      mkdirSync(configDir, { recursive: true });
      writeFileSync(
        path.join(configDir, "paseo.json"),
        JSON.stringify({
          worktree: {
            teardown: [
              `node -e "require('fs').writeFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH + '/${markerName}', 'ran')"`,
            ],
          },
        }),
      );
      execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", `teardown ${slug}`], {
        cwd: repoDir,
        stdio: "pipe",
      });
      const paseoHome = path.join(tempDir, ".paseo");
      const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, slug);
      return { repoDir, paseoHome, worktreePath: worktree.worktreePath, marker };
    }

    function makeWorktreeWorkspace(
      workspaceId: string,
      fixture: { repoDir: string; worktreePath: string },
      overrides: Partial<ActiveWorkspaceRef> = {},
    ): ActiveWorkspaceRef {
      return {
        workspaceId,
        cwd: fixture.worktreePath,
        kind: "worktree",
        worktreeRoot: fixture.worktreePath,
        isPaseoOwnedWorktree: true,
        mainRepoRoot: fixture.repoDir,
        ...overrides,
      };
    }

    test("a failed trust scan rejects worktree removal with no active records", async () => {
      const fixture = await createTeardownWorktree("trust-retry");
      const deps = createArchiveDeps({ paseoHome: fixture.paseoHome, activeWorkspaces: [] });
      deps.isCheckoutUntrusted = async () => {
        throw new Error("Cannot read trust");
      };
      await expect(
        archiveByScope(deps, {
          scope: { kind: "worktree", targetPath: fixture.worktreePath },
          requestId: "trust-retry",
        }),
      ).rejects.toThrow("Cannot read trust");
      expect(existsSync(fixture.worktreePath)).toBe(true);
    });

    test("a failed trust scan retains the checkout and reports the committed archive", async () => {
      const fixture = await createTeardownWorktree("trust-error");
      const workspaceId = "trust-error";
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [makeWorktreeWorkspace(workspaceId, fixture)],
      });
      deps.isCheckoutUntrusted = async () => {
        throw Object.assign(new Error("Cannot read trust"), { code: "EIO" });
      };
      const result = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId },
        requestId: "trust-error",
      });
      expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
      expect(result.directoryLeftBehind?.path).toBe(fixture.worktreePath);
      expect(existsSync(fixture.worktreePath)).toBe(true);
      expect(existsSync(fixture.marker)).toBe(false);
    });

    test("workspace scope skips teardown when the workspace record carries untrustedSource", async () => {
      const fixture = await createTeardownWorktree("untrusted-record");
      const workspaceId = "ws-untrusted-record";
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [
          makeWorktreeWorkspace(workspaceId, fixture, { untrustedSource: sampleBlockedSource() }),
        ],
      });

      const result = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-untrusted-record",
      });

      expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
      expect(result.removedDirectory).toBe(true);
      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(existsSync(fixture.marker)).toBe(false);
    });

    test("workspace scope runs teardown for a fresh worktree reusing the path of an archived unapproved checkout", async () => {
      const fixture = await createTeardownWorktree("reused-slug");
      const workspaceId = "ws-fresh-reused-slug";
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [makeWorktreeWorkspace(workspaceId, fixture)],
      });
      // Simulates an earlier archived unapproved workspace that previously used the same path.
      deps.isCheckoutUntrusted = async () => true;

      const result = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-fresh-reused-slug",
      });

      expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
      expect(result.removedDirectory).toBe(true);
      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(readFileSync(fixture.marker, "utf8")).toBe("ran");
    });

    test("retrying archive on an already-archived unapproved workspace does not mark a fresh worktree at the same path", async () => {
      const fixture = await createTeardownWorktree("reused-after-retry");
      const oldArchivedId = "ws-old-archived-unapproved";
      const freshWorkspaceId = "ws-fresh-approved";
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [makeWorktreeWorkspace(freshWorkspaceId, fixture)],
      });
      deps.getWorkspace = async (workspaceId) =>
        workspaceId === oldArchivedId
          ? {
              ...makeWorktreeWorkspace(oldArchivedId, fixture, {
                untrustedSource: sampleBlockedSource(),
              }),
              projectId: "proj-1",
              archivedAt: "2026-11-24T00:00:00.000Z",
              createdAt: "2026-11-24T00:00:00.000Z",
              updatedAt: "2026-11-24T00:00:00.000Z",
            }
          : null;
      deps.isCheckoutUntrusted = async () => true;

      const retry = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId: oldArchivedId },
        requestId: "req-retry-archived",
      });
      expect(retry.archivedWorkspaceIds).toEqual([]);
      expect(retry.removedDirectory).toBe(false);
      expect(
        (await readPaseoWorktreeMetadata(fixture.worktreePath))?.untrustedSource,
      ).toBeUndefined();

      const fresh = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId: freshWorkspaceId },
        requestId: "req-archive-fresh",
      });
      expect(fresh.archivedWorkspaceIds).toEqual([freshWorkspaceId]);
      expect(fresh.removedDirectory).toBe(true);
      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(readFileSync(fixture.marker, "utf8")).toBe("ran");
    });

    test("workspace scope skips teardown when retained checkout metadata carries untrustedSource", async () => {
      const fixture = await createTeardownWorktree("retained-metadata");
      await setPaseoWorktreeUntrustedSource(fixture.worktreePath, sampleBlockedSource(88));
      const workspaceId = "ws-reopened-on-retained";
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [makeWorktreeWorkspace(workspaceId, fixture)],
      });

      const result = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-retained-metadata",
      });

      expect(result.archivedWorkspaceIds).toEqual([workspaceId]);
      expect(result.removedDirectory).toBe(true);
      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(existsSync(fixture.marker)).toBe(false);
    });

    test("workspace scope backfills checkout metadata when archiving a pre-upgrade unapproved worktree whose directory stays on disk", async () => {
      const fixture = await createTeardownWorktree("pre-upgrade-retained");
      expect(
        (await readPaseoWorktreeMetadata(fixture.worktreePath))?.untrustedSource,
      ).toBeUndefined();
      const untrustedSource = sampleBlockedSource(91);
      const blockedWorkspaceId = "ws-pre-upgrade-blocked";
      const keptSiblingId = "ws-pre-upgrade-sibling";
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [
          makeWorktreeWorkspace(blockedWorkspaceId, fixture, { untrustedSource }),
          makeWorktreeWorkspace(keptSiblingId, fixture),
        ],
      });

      const first = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId: blockedWorkspaceId },
        requestId: "req-pre-upgrade-first",
      });
      expect(first.removedDirectory).toBe(false);
      expect(existsSync(fixture.marker)).toBe(false);
      expect((await readPaseoWorktreeMetadata(fixture.worktreePath))?.untrustedSource).toEqual(
        untrustedSource,
      );

      const second = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId: keptSiblingId },
        requestId: "req-pre-upgrade-second",
      });
      expect(second.removedDirectory).toBe(true);
      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(existsSync(fixture.marker)).toBe(false);
    });

    test.each(["approval-first", "archive-first"] as const)(
      "serializing archive and setup approval through withCheckout preserves completed approval (%s)",
      async (order) => {
        const fixture = await createTeardownWorktree(`serialized-${order}`);
        const untrustedSource = sampleBlockedSource(92);
        const registry = new FileBackedWorkspaceRegistry(
          path.join(fixture.paseoHome, "workspaces.json"),
          createLogger(),
        );
        const operations = new WorkspaceArchiveOperations();
        const now = "2026-11-24T00:00:00.000Z";
        const ws1 = createPersistedWorkspaceRecord({
          workspaceId: "ws-archive-target",
          projectId: "proj-1",
          displayName: "ws-archive-target",
          cwd: fixture.worktreePath,
          kind: "worktree",
          worktreeRoot: fixture.worktreePath,
          isPaseoOwnedWorktree: true,
          mainRepoRoot: fixture.repoDir,
          untrustedSource,
          createdAt: now,
          updatedAt: now,
        });
        const ws2 = createPersistedWorkspaceRecord({
          workspaceId: "ws-approve-sibling",
          projectId: "proj-1",
          displayName: "ws-approve-sibling",
          cwd: fixture.worktreePath,
          kind: "worktree",
          worktreeRoot: fixture.worktreePath,
          isPaseoOwnedWorktree: true,
          mainRepoRoot: fixture.repoDir,
          untrustedSource,
          createdAt: now,
          updatedAt: now,
        });
        await registry.upsert(ws1);
        await registry.upsert(ws2);

        const deps = createArchiveDeps({
          paseoHome: fixture.paseoHome,
          activeWorkspaces: [],
        });
        deps.workspaceArchiveOperations = operations;
        deps.getWorkspace = (id) => registry.get(id);
        deps.listActiveWorkspaces = () => registry.listActive();
        deps.archiveWorkspaceRecord = async (id, archivedAt) => {
          await registry.archive(id, archivedAt);
        };
        deps.assertWorkspaceAutomationAllowed = (id) =>
          assertWorkspaceAutomationAllowedForWorkspace(registry, id);
        deps.isCheckoutUntrusted = (checkoutPath) =>
          isCheckoutUntrusted({ registry, checkoutPath });

        async function clearInsideCheckoutLock() {
          return clearWorkspaceAutomationBlock(registry, ws2.workspaceId, {
            checkoutPath: fixture.worktreePath,
          });
        }

        if (order === "approval-first") {
          const [cleared, archived] = await Promise.all([
            operations.withCheckout(fixture.worktreePath, clearInsideCheckoutLock),
            archiveByScope(deps, {
              scope: { kind: "workspace", workspaceId: ws1.workspaceId },
              requestId: `req-${order}-ws1`,
            }),
          ]);
          expect(cleared).toBe(true);
          expect(archived.removedDirectory).toBe(false);
        } else {
          // Pause archive mid-flight (after resolving targets, before backfill) while Run setup
          // queues on the same checkout lock, ensuring approval runs after backfill and wins.
          let enteredStop!: () => void;
          let releaseStop!: () => void;
          const stopEntered = new Promise<void>((resolve) => {
            enteredStop = resolve;
          });
          const stopGate = new Promise<void>((resolve) => {
            releaseStop = resolve;
          });
          deps.stopWorkspaceSetup = async () => {
            enteredStop();
            await stopGate;
          };
          const archivePromise = archiveByScope(deps, {
            scope: { kind: "workspace", workspaceId: ws1.workspaceId },
            requestId: `req-${order}-ws1`,
          });
          await stopEntered;
          const approvalPromise = operations.withCheckout(
            fixture.worktreePath,
            clearInsideCheckoutLock,
          );
          releaseStop();
          const [archived, cleared] = await Promise.all([archivePromise, approvalPromise]);
          expect(archived.removedDirectory).toBe(false);
          expect(cleared).toBe(true);
          deps.stopWorkspaceSetup = undefined;
        }

        expect(
          (await readPaseoWorktreeMetadata(fixture.worktreePath))?.untrustedSource,
        ).toBeUndefined();
        expect((await registry.get(ws2.workspaceId))?.untrustedSource).toBeUndefined();

        const finalArchive = await archiveByScope(deps, {
          scope: { kind: "workspace", workspaceId: ws2.workspaceId },
          requestId: `req-${order}-ws2`,
        });
        expect(finalArchive.removedDirectory).toBe(true);
        expect(readFileSync(fixture.marker, "utf8")).toBe("ran");
      },
    );

    test("workspace scope skips teardown when an active sibling on the same checkout is blocked", async () => {
      const nestedRelative = path.join("packages", "app");
      const fixture = await createTeardownWorktree("shared-blocked-sibling", { nestedRelative });
      const blockedRootId = "ws-shared-blocked-root";
      const nestedWorkspaceId = "ws-shared-nested";
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [
          makeWorktreeWorkspace(blockedRootId, fixture),
          makeWorktreeWorkspace(nestedWorkspaceId, fixture, {
            cwd: path.join(fixture.worktreePath, nestedRelative),
          }),
        ],
      });
      deps.assertWorkspaceAutomationAllowed = async (workspaceId) => {
        if (workspaceId === blockedRootId) {
          throw new WorkspaceAutomationBlockedError(sampleBlockedSource());
        }
      };

      const result = await archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId: nestedWorkspaceId },
        requestId: "req-shared-blocked-sibling",
      });

      expect(result.archivedWorkspaceIds).toEqual([nestedWorkspaceId]);
      expect(result.removedDirectory).toBe(false);
      expect(existsSync(fixture.worktreePath)).toBe(true);
      expect(existsSync(fixture.marker)).toBe(false);
    });

    test("worktree scope skips teardown when archiving an unrecorded worktree directory", async () => {
      const fixture = await createTeardownWorktree("unrecorded-worktree");
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [],
      });

      const result = await archiveByScope(deps, {
        scope: { kind: "worktree", targetPath: fixture.worktreePath },
        requestId: "req-unrecorded-worktree",
      });

      expect(result.removedDirectory).toBe(true);
      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(existsSync(fixture.marker)).toBe(false);
    });

    test("worktree scope skips teardown for nested siblings when any workspace on the checkout is blocked", async () => {
      const nestedRelative = path.join("packages", "app");
      const fixture = await createTeardownWorktree("blocked-sibling", { nestedRelative });
      const rootWorkspaceId = "ws-blocked-root";
      const nestedWorkspaceId = "ws-nested-sibling";
      const deps = createArchiveDeps({
        paseoHome: fixture.paseoHome,
        activeWorkspaces: [
          makeWorktreeWorkspace(rootWorkspaceId, fixture),
          makeWorktreeWorkspace(nestedWorkspaceId, fixture, {
            cwd: path.join(fixture.worktreePath, nestedRelative),
          }),
        ],
      });
      deps.assertWorkspaceAutomationAllowed = async (workspaceId) => {
        if (workspaceId === rootWorkspaceId) {
          throw new WorkspaceAutomationBlockedError(sampleBlockedSource());
        }
      };

      const result = await archiveByScope(deps, {
        scope: { kind: "worktree", targetPath: fixture.worktreePath },
        requestId: "req-blocked-sibling",
      });

      expect(result.archivedWorkspaceIds).toEqual(
        expect.arrayContaining([rootWorkspaceId, nestedWorkspaceId]),
      );
      expect(result.removedDirectory).toBe(true);
      expect(existsSync(fixture.worktreePath)).toBe(false);
      expect(existsSync(fixture.marker)).toBe(false);
    });
  });

  test("workspace scope keeps a worktree for an active workspace in a subdirectory", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "subdirectory-sibling");
    const sourceWorkspaceId = "ws-subdirectory-source";
    const siblingWorkspaceId = "ws-subdirectory-sibling";
    const siblingDirectory = path.join(worktree.worktreePath, "packages", "app");
    mkdirSync(siblingDirectory, { recursive: true });

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId: sourceWorkspaceId,
            cwd: worktree.worktreePath,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
          {
            workspaceId: siblingWorkspaceId,
            cwd: siblingDirectory,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId: sourceWorkspaceId },
        requestId: "req-subdirectory-sibling",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [sourceWorkspaceId],
      removedDirectory: false,
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("archiving a subdirectory workspace keeps its active worktree root", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "subdirectory-target");
    const rootWorkspaceId = "ws-subdirectory-root";
    const subdirectoryWorkspaceId = "ws-subdirectory-target";
    const subdirectory = path.join(worktree.worktreePath, "packages", "app");
    mkdirSync(subdirectory, { recursive: true });

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId: rootWorkspaceId,
            cwd: worktree.worktreePath,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
          {
            workspaceId: subdirectoryWorkspaceId,
            cwd: subdirectory,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId: subdirectoryWorkspaceId },
        requestId: "req-subdirectory-target",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [subdirectoryWorkspaceId],
      removedDirectory: false,
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("workspace scope runs teardown from the exact nested workspace before deleting its worktree", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const nestedRelative = path.join("packages", "app");
    const sourceNested = path.join(repoDir, nestedRelative);
    mkdirSync(sourceNested, { recursive: true });
    writeFileSync(
      path.join(sourceNested, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [
            "node -e \"require('fs').writeFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH + '/nested-teardown.log', process.cwd())\"",
          ],
        },
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "nested teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });

    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "nested-teardown");
    const workspaceCwd = path.join(worktree.worktreePath, nestedRelative);
    const matchesWorkspaceCwd = createRealpathAwarePathMatcher(workspaceCwd);
    const workspaceId = "ws-nested-teardown";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId,
            cwd: workspaceCwd,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
            mainRepoRoot: repoDir,
          },
        ],
      }),
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-nested-teardown",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [workspaceId],
      removedDirectory: true,
    });
    expect(existsSync(worktree.worktreePath)).toBe(false);
    expect(
      matchesWorkspaceCwd(readFileSync(path.join(repoDir, "nested-teardown.log"), "utf8")),
    ).toBe(true);
  });

  test("worktree scope archives root and subdirectory workspaces before removing the backing worktree", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const nestedRelative = path.join("packages", "app");
    const sourceNested = path.join(repoDir, nestedRelative);
    mkdirSync(sourceNested, { recursive: true });
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [
            "node -e \"const fs=require('fs');const out=process.env.PASEO_SOURCE_CHECKOUT_PATH+'/root-scope-teardown.log';if(fs.existsSync(out))process.exit(2);fs.writeFileSync(out,'ok')\"",
          ],
        },
      }),
    );
    writeFileSync(
      path.join(sourceNested, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: [
            "node -e \"require('fs').writeFileSync(process.env.PASEO_SOURCE_CHECKOUT_PATH+'/nested-scope-teardown.log','ok')\"",
          ],
        },
      }),
    );
    execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "scope teardown"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "worktree-scope");
    const workspaceA = "ws-worktree-a";
    const workspaceB = "ws-worktree-b";
    const workspaceC = "ws-worktree-subdirectory";
    const subdirectory = path.join(worktree.worktreePath, nestedRelative);

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          {
            workspaceId: workspaceA,
            cwd: worktree.worktreePath,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
          {
            workspaceId: workspaceB,
            cwd: worktree.worktreePath,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
          {
            workspaceId: workspaceC,
            cwd: subdirectory,
            kind: "worktree",
            worktreeRoot: worktree.worktreePath,
            isPaseoOwnedWorktree: true,
          },
        ],
      }),
      {
        scope: { kind: "worktree", targetPath: worktree.worktreePath },
        requestId: "req-worktree-scope",
      },
    );

    expect(result.archivedWorkspaceIds).toEqual(
      expect.arrayContaining([workspaceA, workspaceB, workspaceC]),
    );
    expect(result.archivedWorkspaceIds).toHaveLength(3);
    expect(result.removedDirectory).toBe(true);
    expect(existsSync(worktree.worktreePath)).toBe(false);
    expect(readFileSync(path.join(repoDir, "root-scope-teardown.log"), "utf8")).toBe("ok");
    expect(readFileSync(path.join(repoDir, "nested-scope-teardown.log"), "utf8")).toBe("ok");
  });

  test("workspace scope never removes a non-Paseo-owned directory", async () => {
    const tempDir = createFixtureDirectory();
    const localCheckoutDir = mkdtempSync(path.join(tempDir, "local-checkout-"));
    const workspaceId = "ws-local-checkout";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome: path.join(tempDir, ".paseo"),
        activeWorkspaces: [{ workspaceId, cwd: localCheckoutDir, kind: "local_checkout" }],
      }),
      {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-local-checkout",
      },
    );

    assertArchiveResult(result, {
      archivedWorkspaceIds: [workspaceId],
      removedDirectory: false,
    });
    expect(existsSync(localCheckoutDir)).toBe(true);
  });

  test("worktree scope keeps the directory when one record teardown fails", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "partial-failure");
    const workspaceA = "ws-partial-a";
    const workspaceB = "ws-partial-b";

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [
        { workspaceId: workspaceA, cwd: worktree.worktreePath, kind: "worktree" },
        { workspaceId: workspaceB, cwd: worktree.worktreePath, kind: "worktree" },
      ],
    });
    const originalArchiveWorkspaceRecord = deps.archiveWorkspaceRecord;
    deps.archiveWorkspaceRecord = async (workspaceId: string) => {
      if (workspaceId === workspaceA) {
        throw new Error("intentional teardown failure");
      }
      return originalArchiveWorkspaceRecord(workspaceId);
    };

    const result = await archiveByScope(deps, {
      scope: { kind: "worktree", targetPath: worktree.worktreePath },
      requestId: "req-partial-failure",
    });

    expect(result.archivedWorkspaceIds).toEqual([workspaceB]);
    expect(result.archivedWorkspaceIds).not.toContain(workspaceA);
    expect(result.removedDirectory).toBe(false);
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });

  test("workspace scope with unknown workspace id is a clean no-op", async () => {
    const tempDir = createFixtureDirectory();
    const paseoHome = path.join(tempDir, ".paseo");

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [],
    });
    const originalArchiveWorkspaceRecord = deps.archiveWorkspaceRecord;
    deps.archiveWorkspaceRecord = vi.fn(async (workspaceId: string) => {
      return originalArchiveWorkspaceRecord(workspaceId);
    });

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId: "ws-does-not-exist" },
      requestId: "req-unknown-workspace",
    });

    assertArchiveResult(result, {
      archivedWorkspaceIds: [],
      removedDirectory: false,
    });
    expect(deps.markWorkspaceArchiving).not.toHaveBeenCalled();
    expect(deps.archiveWorkspaceRecord).not.toHaveBeenCalled();
    expect(deps.emitWorkspaceUpdatesForWorkspaceIds).not.toHaveBeenCalled();
  });

  test("worktree scope removes a clean worktree with intact Git administration when non-forced", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "zero-records-intact");
    const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [] });
    const invalidateWorktrees = vi.fn();
    dependencies.workspaceGitService.invalidateWorktrees = invalidateWorktrees;

    const result = await archiveByScope(dependencies, {
      scope: { kind: "worktree", targetPath: worktree.worktreePath },
      requestId: "req-zero-records-intact",
      force: false,
    });

    expect(result).toMatchObject({
      status: "archived",
      archivedWorkspaceIds: [],
      removedDirectory: true,
    });
    expect(existsSync(worktree.worktreePath)).toBe(false);
    expect(invalidateWorktrees).toHaveBeenCalledTimes(1);
  });

  test("worktree scope blocks with check_failed when Git administration is missing and non-forced", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "zero-records-missing");
    const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: worktree.worktreePath,
    })
      .toString()
      .trim();
    rmSync(gitDir, { recursive: true, force: true });
    const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [] });
    const invalidateWorktrees = vi.fn();
    dependencies.workspaceGitService.invalidateWorktrees = invalidateWorktrees;

    const result = await archiveByScope(dependencies, {
      scope: { kind: "worktree", targetPath: worktree.worktreePath },
      requestId: "req-zero-records-missing",
      force: false,
    });

    expect(result).toEqual({
      status: "blocked",
      warnings: [
        {
          code: "check_failed",
          message: "Git could not check the worktree for uncommitted changes.",
        },
      ],
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
    expect(invalidateWorktrees).not.toHaveBeenCalled();
  });

  test("worktree scope retains directory with directoryLeftBehind under legacy compat when Git administration is missing", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "zero-records-legacy");
    const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: worktree.worktreePath,
    })
      .toString()
      .trim();
    rmSync(gitDir, { recursive: true, force: true });
    const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [] });
    const invalidateWorktrees = vi.fn();
    dependencies.workspaceGitService.invalidateWorktrees = invalidateWorktrees;

    const result = await archiveByScope(dependencies, {
      scope: { kind: "worktree", targetPath: worktree.worktreePath },
      requestId: "req-zero-records-legacy",
      force: false,
      skipBuiltInChecks: true,
    });

    expect(result).toMatchObject({
      status: "archived",
      archivedWorkspaceIds: [],
      removedDirectory: false,
      directoryLeftBehind: {
        path: worktree.worktreePath,
        reason: "Git could not check the worktree for uncommitted changes.",
      },
    });
    expect(existsSync(worktree.worktreePath)).toBe(true);
    expect(invalidateWorktrees).not.toHaveBeenCalled();
  });

  test("worktree scope removes a worktree with missing Git administration when forced", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "zero-records-forced");
    const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: worktree.worktreePath,
    })
      .toString()
      .trim();
    rmSync(gitDir, { recursive: true, force: true });
    const dependencies = createArchiveDeps({ paseoHome, activeWorkspaces: [] });
    const invalidateWorktrees = vi.fn();
    dependencies.workspaceGitService.invalidateWorktrees = invalidateWorktrees;

    const result = await archiveByScope(dependencies, {
      scope: { kind: "worktree", targetPath: worktree.worktreePath },
      requestId: "req-zero-records-forced",
      force: true,
    });

    expect(result).toMatchObject({
      status: "archived",
      archivedWorkspaceIds: [],
      removedDirectory: true,
    });
    expect(existsSync(worktree.worktreePath)).toBe(false);
    expect(invalidateWorktrees).toHaveBeenCalledTimes(1);
  });

  test("marks archiving, emits an upsert carrying the archiving state, then clears it and emits a remove", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "lifecycle");
    const workspaceId = "ws-lifecycle";

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: worktree.worktreePath, kind: "worktree" }],
    });

    const archivingByWorkspaceId = new Map<string, string>();
    type LifecycleEvent =
      | { type: "mark"; workspaceIds: string[]; archivingAt: string }
      | {
          type: "emit";
          workspaceIds: string[];
          updates: Array<{
            kind: "upsert" | "remove";
            workspaceId: string;
            archivingAt: string | null;
          }>;
        }
      | { type: "archive"; workspaceId: string }
      | { type: "clear"; workspaceIds: string[] };
    const events: LifecycleEvent[] = [];

    const originalArchiveWorkspaceRecord = deps.archiveWorkspaceRecord;
    deps.archiveWorkspaceRecord = async (id: string) => {
      await originalArchiveWorkspaceRecord(id);
      events.push({ type: "archive", workspaceId: id });
    };
    deps.markWorkspaceArchiving = vi.fn((workspaceIds: Iterable<string>, archivingAt: string) => {
      for (const id of workspaceIds) {
        archivingByWorkspaceId.set(id, archivingAt);
      }
      events.push({ type: "mark", workspaceIds: Array.from(workspaceIds), archivingAt });
    });
    deps.clearWorkspaceArchiving = vi.fn((workspaceIds: Iterable<string>) => {
      for (const id of workspaceIds) {
        archivingByWorkspaceId.delete(id);
      }
      events.push({ type: "clear", workspaceIds: Array.from(workspaceIds) });
    });
    deps.emitWorkspaceUpdatesForWorkspaceIds = vi.fn(async (workspaceIds: Iterable<string>) => {
      const ids = Array.from(workspaceIds);
      const activeIds = new Set<string>();
      for (const workspace of deps.activeWorkspaces) {
        activeIds.add(workspace.workspaceId);
      }
      const updates: Array<{
        kind: "upsert" | "remove";
        workspaceId: string;
        archivingAt: string | null;
      }> = [];
      for (const id of ids) {
        const archivingAt = archivingByWorkspaceId.get(id) ?? null;
        if (archivingAt && activeIds.has(id)) {
          updates.push({ kind: "upsert", workspaceId: id, archivingAt });
        } else {
          updates.push({ kind: "remove", workspaceId: id, archivingAt: null });
        }
      }
      events.push({ type: "emit", workspaceIds: ids, updates });
    });

    await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-lifecycle",
    });

    expect(events.map((event) => event.type)).toEqual(["mark", "emit", "archive", "clear", "emit"]);

    const firstEmit = events[1] as Extract<LifecycleEvent, { type: "emit" }>;
    expect(firstEmit.workspaceIds).toEqual([workspaceId]);
    expect(firstEmit.updates).toEqual([
      { kind: "upsert", workspaceId, archivingAt: expect.any(String) },
    ]);

    const secondEmit = events[4] as Extract<LifecycleEvent, { type: "emit" }>;
    expect(secondEmit.workspaceIds).toEqual([workspaceId]);
    expect(secondEmit.updates).toEqual([{ kind: "remove", workspaceId, archivingAt: null }]);
  });

  test("archives stored snapshots only for the target workspace", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "snapshot-scope");
    const targetWorkspaceId = "ws-snapshot-target";
    const otherWorkspaceId = "ws-snapshot-other";
    const liveAgentId = "agent-live";
    const targetStoredAgentId = "agent-stored-target";
    const otherStoredAgentId = "agent-stored-other";

    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [
        { workspaceId: targetWorkspaceId, cwd: worktree.worktreePath, kind: "worktree" },
      ],
    });
    deps.agentManager = {
      listAgents: () => [{ id: liveAgentId, workspaceId: targetWorkspaceId }] as ManagedAgent[],
      getAgent: (agentId: string) =>
        agentId === liveAgentId ? ({ id: liveAgentId } as ManagedAgent) : null,
      archiveAgent: vi.fn(async (agentId: string) => {
        deps.archivedAgentIds.push(agentId);
        return { archivedAt: new Date().toISOString() };
      }),
      archiveSnapshot: vi.fn(async (agentId: string, _archivedAt: string) => {
        deps.archivedSnapshotIds.push(agentId);
        return {};
      }),
    };
    deps.agentStorage = {
      listByWorkspace: async (workspaceId: string) =>
        workspaceId === targetWorkspaceId
          ? ([
              { id: targetStoredAgentId, workspaceId: targetWorkspaceId, archivedAt: null },
            ] as StoredAgentRecord[])
          : ([
              { id: otherStoredAgentId, workspaceId: otherWorkspaceId, archivedAt: null },
            ] as StoredAgentRecord[]),
    } as Pick<AgentStorage, "listByWorkspace">;

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId: targetWorkspaceId },
      requestId: "req-snapshot-scope",
    });

    assertArchiveResult(result, {
      archivedWorkspaceIds: [targetWorkspaceId],
      removedDirectory: true,
    });
    expect(result.archivedAgentIds).toContain(liveAgentId);
    expect(result.archivedAgentIds).toContain(targetStoredAgentId);
    expect(result.archivedAgentIds).not.toContain(otherStoredAgentId);
    expect(deps.archivedSnapshotIds).toEqual([targetStoredAgentId]);
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });

  test("archives the durable snapshot when an observed live agent closes before teardown", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const workspaceId = "ws-live-teardown-race";
    const agentId = "agent-live-teardown-race";
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: repoDir, kind: "local_checkout" }],
    });
    deps.agentManager = {
      listAgents: () => [{ id: agentId, workspaceId }] as ManagedAgent[],
      getAgent: () => null,
      archiveAgent: vi.fn(async () => ({ archivedAt: new Date().toISOString() })),
      archiveSnapshot: vi.fn(async (id: string) => {
        deps.archivedSnapshotIds.push(id);
        return {};
      }),
    };
    deps.agentStorage = {
      listByWorkspace: async () =>
        [{ id: agentId, workspaceId, archivedAt: null }] as StoredAgentRecord[],
    } as Pick<AgentStorage, "listByWorkspace">;

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-live-teardown-race",
    });

    expect(result.archivedAgentIds).toContain(agentId);
    expect(deps.archivedSnapshotIds).toEqual([agentId]);
    expect(deps.agentManager.archiveAgent).not.toHaveBeenCalled();
  });

  test("worktree scope archives three workspaces on the directory and removes it", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "worktree-scope-n3");
    const workspaceA = "ws-worktree-n3-a";
    const workspaceB = "ws-worktree-n3-b";
    const workspaceC = "ws-worktree-n3-c";

    const result = await archiveByScope(
      createArchiveDeps({
        paseoHome,
        activeWorkspaces: [
          { workspaceId: workspaceA, cwd: worktree.worktreePath, kind: "worktree" },
          { workspaceId: workspaceB, cwd: worktree.worktreePath, kind: "worktree" },
          { workspaceId: workspaceC, cwd: worktree.worktreePath, kind: "local_checkout" },
        ],
      }),
      {
        scope: { kind: "worktree", targetPath: worktree.worktreePath },
        requestId: "req-worktree-scope-n3",
      },
    );

    expect(result.archivedWorkspaceIds).toEqual(
      expect.arrayContaining([workspaceA, workspaceB, workspaceC]),
    );
    expect(result.archivedWorkspaceIds).toHaveLength(3);
    expect(result.removedDirectory).toBe(true);
    expect(existsSync(worktree.worktreePath)).toBe(false);
  });
});

function gate(): {
  wait: Promise<void>;
  open: () => void;
  reached: Promise<void>;
  reach: () => void;
} {
  let open!: () => void;
  let reach!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  const reached = new Promise<void>((resolve) => {
    reach = resolve;
  });
  return { wait, open, reached, reach };
}

async function canceledArchive(promise: Promise<unknown>): Promise<WorkspaceArchiveCanceledError> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof WorkspaceArchiveCanceledError)) {
    throw new Error(`Expected the archive to be canceled, got ${String(error)}`);
  }
  return error;
}

describe("archiveByScope cancellation", () => {
  function storedAgents(
    workspaceId: string,
    agents: Array<{ id: string; archivedAt: string | null }>,
  ) {
    return {
      listByWorkspace: async () =>
        agents.map((agent) => ({ ...agent, workspaceId })) as StoredAgentRecord[],
    } as Pick<AgentStorage, "listByWorkspace">;
  }

  test("an abort while agents archive keeps the workspace record active", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "cancel-agents");
    const workspaceId = "ws-cancel-agents";
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: worktree.worktreePath, kind: "worktree" }],
    });
    deps.agentStorage = storedAgents(workspaceId, [
      { id: "agent-active", archivedAt: null },
      { id: "agent-already-archived", archivedAt: "2026-01-01T00:00:00.000Z" },
    ]);
    const agentArchive = gate();
    deps.agentManager.archiveSnapshot = vi.fn(async (agentId: string) => {
      agentArchive.reach();
      await agentArchive.wait;
      deps.archivedSnapshotIds.push(agentId);
      return {} as StoredAgentRecord;
    });
    const controller = new AbortController();

    const archive = archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-cancel-agents",
      signal: controller.signal,
    });
    await agentArchive.reached;
    controller.abort();
    agentArchive.open();
    await canceledArchive(archive);

    expect({
      activeWorkspaceIds: (await deps.listActiveWorkspaces()).map((w) => w.workspaceId),
      directoryExists: existsSync(worktree.worktreePath),
    }).toEqual({
      activeWorkspaceIds: [workspaceId],
      directoryExists: true,
    });
    // The archiving marker never outlives a canceled archive.
    expect(deps.clearWorkspaceArchiving).toHaveBeenCalledWith([workspaceId]);
  });

  test("an abort after the record archived keeps the worktree directory", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "cancel-record");
    const workspaceId = "ws-cancel-record";
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: worktree.worktreePath, kind: "worktree" }],
    });
    const recordArchive = gate();
    const archiveRecord = deps.archiveWorkspaceRecord;
    deps.archiveWorkspaceRecord = async (id: string) => {
      recordArchive.reach();
      await recordArchive.wait;
      await archiveRecord(id);
    };
    const controller = new AbortController();

    const archive = archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId },
      requestId: "req-cancel-record",
      signal: controller.signal,
    });
    await recordArchive.reached;
    controller.abort();
    recordArchive.open();
    await canceledArchive(archive);

    expect({
      activeWorkspaceIds: (await deps.listActiveWorkspaces()).map((w) => w.workspaceId),
      directoryExists: existsSync(worktree.worktreePath),
    }).toEqual({ activeWorkspaceIds: [], directoryExists: true });
  });

  test("an archive aborted before it starts touches nothing", async () => {
    const { tempDir, repoDir } = createGitRepo();
    const paseoHome = path.join(tempDir, ".paseo");
    const worktree = await createPaseoOwnedWorktree(repoDir, paseoHome, "cancel-before");
    const workspaceId = "ws-cancel-before";
    const deps = createArchiveDeps({
      paseoHome,
      activeWorkspaces: [{ workspaceId, cwd: worktree.worktreePath, kind: "worktree" }],
    });
    deps.agentStorage = storedAgents(workspaceId, [{ id: "agent-active", archivedAt: null }]);
    const controller = new AbortController();
    controller.abort();

    await canceledArchive(
      archiveByScope(deps, {
        scope: { kind: "workspace", workspaceId },
        requestId: "req-cancel-before",
        signal: controller.signal,
      }),
    );

    expect(deps.archivedSnapshotIds).toEqual([]);
    expect(deps.markWorkspaceArchiving).not.toHaveBeenCalled();
    expect(existsSync(worktree.worktreePath)).toBe(true);
  });
});

describe("resolveWorkspaceIdAtPath", () => {
  test("lets other requests run while scanning saved checkout paths", async () => {
    const workspaces: ActiveWorkspaceRef[] = Array.from({ length: 100 }, (_, i) => ({
      workspaceId: String(i),
      cwd: path.join(tmpdir(), `missing-checkout-${i}`),
      kind: "worktree",
    }));
    let yielded = false;
    setImmediate(() => {
      yielded = true;
    });

    const result = await resolveWorkspaceIdAtPath(
      {
        listActiveWorkspaces: async () => workspaces,
        findWorkspaceIdForCwd: async () => null,
      },
      path.join(tmpdir(), "another-checkout"),
    );

    expect(result).toBeNull();
    expect(yielded).toBe(true);
  });

  test.skipIf(process.platform === "win32")(
    "stops at the first matching worktree before an inaccessible path",
    async () => {
      const target = tmpdir();
      expect(
        await resolveWorkspaceIdAtPath(
          {
            listActiveWorkspaces: async () => [
              { workspaceId: "first", cwd: target, kind: "worktree" },
              { workspaceId: "other", cwd: path.join(target, "x".repeat(5000)), kind: "worktree" },
            ],
            findWorkspaceIdForCwd: async () => null,
          },
          target,
        ),
      ).toBe("first");
    },
  );

  test("prefers the worktree-kind record on an exact cwd tie", async () => {
    const targetPath = "/worktrees/repo/feature";

    const result = await resolveWorkspaceIdAtPath(
      {
        listActiveWorkspaces: async () => [
          { workspaceId: "ws-local", cwd: targetPath, kind: "local_checkout" },
          { workspaceId: "ws-worktree", cwd: targetPath, kind: "worktree" },
        ],
        findWorkspaceIdForCwd: vi.fn(async () => "ws-local"),
      },
      targetPath,
    );

    expect(result).toBe("ws-worktree");
  });

  test("falls back to the path resolver when there is no exact match", async () => {
    const targetPath = "/worktrees/repo/feature";

    const result = await resolveWorkspaceIdAtPath(
      {
        listActiveWorkspaces: async () => [
          { workspaceId: "ws-nested", cwd: "/worktrees/repo", kind: "worktree" },
        ],
        findWorkspaceIdForCwd: vi.fn(async () => "ws-nested"),
      },
      targetPath,
    );

    expect(result).toBe("ws-nested");
  });
});

test("uses the operation timestamp for live agents, snapshots, and the workspace", async () => {
  const { repoDir } = createGitRepo();
  const deps = createArchiveDeps({
    paseoHome: repoDir,
    activeWorkspaces: [{ workspaceId: "stamped", cwd: repoDir, kind: "local_checkout" }],
  });
  const stamps: Array<string | undefined> = [];
  deps.agentManager.listAgents = () => [{ id: "live", workspaceId: "stamped" }] as ManagedAgent[];
  deps.agentManager.getAgent = () => ({ id: "live" }) as ManagedAgent;
  deps.agentManager.archiveAgent = async (_id, stamp) => {
    stamps.push(stamp);
    return { archivedAt: stamp! };
  };
  deps.agentStorage.listByWorkspace = async () =>
    [
      { id: "stored", workspaceId: "stamped", archivedAt: null },
      { id: "closed", workspaceId: "stamped", archivedAt: "2020-01-01T00:00:00.000Z" },
    ] as StoredAgentRecord[];
  deps.agentManager.getAgent = (id) => (id === "live" ? ({ id } as ManagedAgent) : null);
  deps.agentManager.archiveSnapshot = async (_id, stamp) => {
    stamps.push(stamp);
    return {} as StoredAgentRecord;
  };
  deps.archiveWorkspaceRecord = async (_id, stamp) => {
    stamps.push(stamp);
  };
  await archiveByScope(deps, {
    scope: { kind: "workspace", workspaceId: "stamped" },
    requestId: "stamp",
  });
  expect(stamps).toHaveLength(3);
  expect(typeof stamps[0]).toBe("string");
  expect(new Set(stamps).size).toBe(1);
});

test.each([
  {
    stamp: "2026-11-09T10:00:00.000Z",
    agents: [
      ["a", "2026-11-09T10:00:00.000Z"],
      ["b", "2026-11-09T10:00:00.000Z"],
      ["closed", "2026-11-09T09:59:50.000Z"],
      ["rearchived", "2026-11-09T10:00:00.001Z"],
    ],
    expected: ["a", "b"],
  },
  {
    stamp: "2026-11-09T10:00:00.000Z",
    agents: [
      ["a", "2026-11-09T09:59:00.000Z"],
      ["b", "2026-11-09T09:59:59.000Z"],
      ["closed", "2026-11-09T09:58:59.999Z"],
      ["later", "2026-11-09T10:00:00.001Z"],
    ],
    expected: ["a", "b"],
  },
])(
  "restores only agents belonging to the workspace archive ($expected)",
  async ({ stamp, agents, expected }) => {
    const restored: string[] = [];
    await unarchiveWorkspaceAgents({
      workspaceId: "workspace",
      archivedAt: stamp,
      agentStorage: {
        listByWorkspace: async () =>
          agents.map(([id, archivedAt]) => ({ id, archivedAt })) as StoredAgentRecord[],
      },
      unarchiveAgent: async (id) => {
        restored.push(id);
      },
    });
    expect(restored).toEqual(expected);
  },
);

test("a canceled archive with no matching agents leaves earlier closed agents archived", async () => {
  const restored: string[] = [];
  await unarchiveWorkspaceAgents({
    workspaceId: "workspace",
    archivedAt: "2026-11-09T10:00:00.000Z",
    allowLegacyFallback: false,
    agentStorage: {
      listByWorkspace: async () =>
        [{ id: "closed", archivedAt: "2026-11-09T09:59:59.000Z" }] as StoredAgentRecord[],
    },
    unarchiveAgent: async (id) => {
      restored.push(id);
    },
  });
  expect(restored).toEqual([]);
});

test.each(["outer", "inner"])(
  "archive keeps nested workspace when %s is managed",
  async (managed) => {
    const { repoDir } = createGitRepo();
    const rootDir = path.dirname(repoDir);
    const outerPath = path.join(rootDir, "worktrees", "team");
    const innerPath = path.join(outerPath, "topic");
    mkdirSync(path.dirname(outerPath), { recursive: true });
    execFileSync("git", ["worktree", "add", "-b", "team", outerPath], {
      cwd: repoDir,
      stdio: "pipe",
    });
    execFileSync("git", ["worktree", "add", "-b", "topic", innerPath], {
      cwd: repoDir,
      stdio: "pipe",
    });
    const dirtyFile = path.join(innerPath, "uncommitted.txt");
    writeFileSync(dirtyFile, "keep-inner");

    const activeWorkspaces: ActiveWorkspaceRef[] = [
      {
        workspaceId: "ws-team",
        cwd: outerPath,
        kind: "worktree",
        worktreeRoot: outerPath,
        worktreeManagerPluginId: managed === "outer" ? "manager" : null,
        isPaseoOwnedWorktree: true,
        mainRepoRoot: repoDir,
      },
      {
        workspaceId: "ws-topic",
        cwd: innerPath,
        kind: "worktree",
        worktreeRoot: innerPath,
        worktreeManagerPluginId: managed === "inner" ? "manager" : null,
        isPaseoOwnedWorktree: true,
        mainRepoRoot: repoDir,
      },
    ];
    const deps = createArchiveDeps({
      paseoHome: rootDir,
      activeWorkspaces,
    });

    const result = await archiveByScope(deps, {
      scope: { kind: "workspace", workspaceId: "ws-team" },
      requestId: "archive-outer",
    });

    expect(result.archivedWorkspaceIds).toEqual(["ws-team"]);
    expect(result.removedDirectory).toBe(false);
    expect(existsSync(outerPath)).toBe(true);
    expect(readFileSync(dirtyFile, "utf8")).toBe("keep-inner");
  },
);

test("removes only the empty managed directory, never the enclosing Paseo worktree around it", async () => {
  const { repoDir } = createGitRepo();
  const outerHome = path.dirname(repoDir);
  const enclosing = await createWorktree({
    cwd: repoDir,
    worktreeSlug: "enclosing",
    source: { kind: "branch-off", baseBranch: "main", branchName: "enclosing" },
    paseoHome: outerHome,
  });
  const nestedHome = path.join(enclosing.worktreePath, ".dev", "paseo-home");
  const managedDir = path.join(nestedHome, "workspaces", "wks_1111111111111111");
  mkdirSync(managedDir, { recursive: true });
  writeFileSync(path.join(enclosing.worktreePath, "keep.txt"), "enclosing-worktree");

  const activeWorkspaces: ActiveWorkspaceRef[] = [
    {
      workspaceId: "wks_1111111111111111",
      cwd: managedDir,
      // Simulate corrupted stale worktree placement persisted by an unguarded reconciliation pass.
      kind: "worktree",
      worktreeRoot: enclosing.worktreePath,
      isPaseoOwnedWorktree: true,
      isPaseoOwnedDirectory: true,
      mainRepoRoot: repoDir,
    },
  ];
  const deps = createArchiveDeps({
    paseoHome: nestedHome,
    activeWorkspaces,
  });

  const result = await archiveByScope(deps, {
    scope: { kind: "workspace", workspaceId: "wks_1111111111111111" },
    requestId: "archive-managed-inside-worktree",
  });

  expect(result.archivedWorkspaceIds).toEqual(["wks_1111111111111111"]);
  expect(result.removedDirectory).toBe(true);
  expect(existsSync(enclosing.worktreePath)).toBe(true);
  expect(existsSync(managedDir)).toBe(false);
  expect(existsSync(path.join(nestedHome, "workspaces"))).toBe(true);
  expect(readFileSync(path.join(enclosing.worktreePath, "keep.txt"), "utf8")).toBe(
    "enclosing-worktree",
  );
  expect(await listPaseoWorktrees({ cwd: repoDir, paseoHome: outerHome })).toHaveLength(1);
});
