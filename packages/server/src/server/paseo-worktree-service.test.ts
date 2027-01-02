import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";

import type { ForgeService } from "../services/forge-service.js";
import type { PluginLifecycle } from "./plugins/lifecycle/index.js";
import type { WorkspaceGitRuntimeSnapshot, WorkspaceGitService } from "./workspace-git-service.js";
import type {
  PersistedProjectRecord,
  PersistedWorkspaceRecord,
  ProjectRegistry,
  WorkspaceRegistry,
} from "./workspace-registry.js";
import { createWorkspaceProvisioningService } from "./session/workspace-provisioning/workspace-provisioning-service.js";
import { createTestLogger } from "../test-utils/test-logger.js";
import {
  attemptFirstAgentBranchAutoName,
  createPaseoWorktree,
  type CreatePaseoWorktreeDeps,
} from "./paseo-worktree-service.js";
import { readPaseoWorktreeMetadata } from "../utils/worktree-metadata.js";
import { createWorktree, getPaseoWorktreesRoot } from "../utils/worktree.js";
import { isPlatform } from "../test-utils/platform.js";
import { areEquivalentPaths, createRealpathAwarePathMatcher } from "../utils/path.js";
import { deriveProjectKey } from "./project-key.js";
import { workspaceReadsFromListAll } from "./test-utils/workspace-reads.js";

const cleanupPaths: string[] = [];

afterEach(() => {
  for (const target of cleanupPaths.splice(0)) {
    rmSync(target, { recursive: true, force: true });
  }
});

test("creates a worktree and registers it in the source workspace project without git snapshot lookup", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const events: string[] = [];
  const deps = createDeps({ events });
  const sourceProject = createPersistedProjectRecordForTest({
    projectId: "remote:github.com/acme/repo",
    rootPath: repoDir,
    displayName: "acme/repo",
  });
  const sourceWorkspace = createPersistedWorkspaceRecordForTest({
    workspaceId: "ws-main-checkout",
    projectId: sourceProject.projectId,
    cwd: repoDir,
    kind: "local_checkout",
    displayName: "main",
  });
  deps.projects.set(sourceProject.projectId, sourceProject);
  deps.workspaces.set(sourceWorkspace.workspaceId, sourceWorkspace);
  deps.workspaceGitService.getSnapshot = vi.fn(deps.workspaceGitService.getSnapshot);

  const result = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "feature-one",
      title: "Feature One",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(result.created).toBe(true);
  expect(result.workspace.cwd).toBe(result.worktree.worktreePath);
  expect(result.workspace.kind).toBe("worktree");
  expect(result.workspace.workspaceId).toMatch(/^wks_[0-9a-f]{16}$/);
  expect(result.workspace.projectId).toBe("remote:github.com/acme/repo");
  expect(result.workspace.displayName).toBe("feature-one");
  expect(result.workspace.baseBranch).toBe("refs/heads/main");
  expect(result.workspace.title).toBe("Feature One");
  expect(deps.workspaceGitService.getSnapshot).not.toHaveBeenCalled();
  expect(deps.projects.get(sourceProject.projectId)).toEqual({
    ...sourceProject,
    projectKey: deriveProjectKey({
      rootPath: result.repoRoot,
      remoteUrl: null,
      worktreeRoot: null,
      mainRepoRoot: null,
    }),
    updatedAt: expect.any(String),
  });
  expect(events).toEqual([`workspace:${result.workspace.workspaceId}`]);
});

test("refreshes a source project that became Git while creating a worktree", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const deps = createDeps();
  const sourceProject = {
    ...createPersistedProjectRecordForTest({
      projectId: "prj_existing-source",
      rootPath: repoDir,
      displayName: "Repository",
    }),
    kind: "non_git" as const,
    customName: "My project",
  };
  const sourceWorkspace = createPersistedWorkspaceRecordForTest({
    workspaceId: "ws-main-checkout",
    projectId: sourceProject.projectId,
    cwd: repoDir,
    kind: "local_checkout",
    displayName: "main",
  });
  deps.projects.set(sourceProject.projectId, sourceProject);
  deps.workspaces.set(sourceWorkspace.workspaceId, sourceWorkspace);

  const result = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "project-became-git",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(result.workspace.projectId).toBe(sourceProject.projectId);
  expect(deps.projects.get(sourceProject.projectId)).toMatchObject({
    projectId: sourceProject.projectId,
    rootPath: repoDir,
    kind: "git",
    displayName: "Repository",
    customName: "My project",
    archivedAt: null,
  });
});

test("repairs a legacy source workspace whose project record is missing", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const deps = createDeps();
  const sourceWorkspace = createPersistedWorkspaceRecordForTest({
    workspaceId: "ws-missing-project",
    projectId: "project-missing",
    cwd: repoDir,
    kind: "local_checkout",
    displayName: "main",
  });
  deps.workspaces.set(sourceWorkspace.workspaceId, sourceWorkspace);

  const result = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "repaired-source",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(result.workspace.projectId).toMatch(/^prj_[0-9a-f]{16}$/);
  expect(result.workspace.projectId).not.toBe(sourceWorkspace.projectId);
  const repairedProject = deps.projects.get(result.workspace.projectId);
  expect(repairedProject).toMatchObject({
    projectId: result.workspace.projectId,
    kind: "git",
    archivedAt: null,
  });
  expect(createRealpathAwarePathMatcher(repoDir)(repairedProject?.rootPath ?? "")).toBe(true);
});

test("uses an equivalent source workspace path when creating a worktree", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const sourceDir = path.join(repoDir, "app");
  mkdirSync(sourceDir);
  writeFileSync(path.join(repoDir, "app", ".gitkeep"), "");
  commitAll(repoDir, "add app");
  const deps = createDeps();
  const sourceProject = createPersistedProjectRecordForTest({
    projectId: "prj_source-folder",
    rootPath: sourceDir,
    displayName: "app",
  });
  const sourceWorkspace = createPersistedWorkspaceRecordForTest({
    workspaceId: "ws-source-folder",
    projectId: sourceProject.projectId,
    cwd: `${sourceDir}${path.sep}`,
    kind: "local_checkout",
    displayName: "app",
  });
  deps.projects.set(sourceProject.projectId, sourceProject);
  deps.workspaces.set(sourceWorkspace.workspaceId, sourceWorkspace);

  const result = await createPaseoWorktree(
    {
      cwd: sourceDir,
      worktreeSlug: "equivalent-source",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(result.workspace.projectId).toBe(sourceProject.projectId);
});

test("creates a worktree workspace at the selected project subdirectory", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const sourceDir = path.join(repoDir, "packages", "app");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(path.join(sourceDir, "package.json"), "{}\n");
  commitAll(repoDir, "add subproject");
  const deps = createDeps();
  const project = createPersistedProjectRecordForTest({
    projectId: "prj_selected-subdirectory",
    rootPath: sourceDir,
    displayName: "app",
  });
  deps.projects.set(project.projectId, project);

  const result = await createPaseoWorktree(
    {
      cwd: sourceDir,
      projectId: project.projectId,
      worktreeSlug: "selected-subdirectory",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(result.workspace).toMatchObject({
    projectId: project.projectId,
    cwd: path.join(result.worktree.worktreePath, "packages", "app"),
    worktreeRoot: result.worktree.worktreePath,
    kind: "worktree",
  });
});

test("seeds an uncommitted exact-project config into the mapped worktree directory", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const sourceDir = path.join(repoDir, "packages", "app");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(path.join(sourceDir, "package.json"), "{}\n");
  commitAll(repoDir, "add subproject");
  const config = JSON.stringify({ worktree: { setup: ["npm install"] } });
  writeFileSync(path.join(sourceDir, "paseo.json"), config);

  const result = await createPaseoWorktree(
    {
      cwd: sourceDir,
      worktreeSlug: "seed-nested-config",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    createDeps(),
  );

  expect(readFileSync(path.join(result.workspace.cwd, "paseo.json"), "utf8")).toBe(config);
  expect(existsSync(path.join(result.worktree.worktreePath, "paseo.json"))).toBe(false);
});

test("does not overwrite a committed exact-project config with source checkout edits", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const sourceDir = path.join(repoDir, "packages", "app");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(path.join(sourceDir, "package.json"), "{}\n");
  const committedConfig = JSON.stringify({ worktree: { setup: ["npm ci"] } });
  writeFileSync(path.join(sourceDir, "paseo.json"), committedConfig);
  commitAll(repoDir, "add subproject config");
  writeFileSync(
    path.join(sourceDir, "paseo.json"),
    JSON.stringify({ worktree: { setup: ["npm install"] } }),
  );

  const result = await createPaseoWorktree(
    {
      cwd: sourceDir,
      worktreeSlug: "preserve-nested-config",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    createDeps(),
  );

  expect(readFileSync(path.join(result.workspace.cwd, "paseo.json"), "utf8")).toBe(committedConfig);
  expect(
    execFileSync("git", ["status", "--porcelain"], {
      cwd: result.worktree.worktreePath,
      encoding: "utf8",
    }),
  ).toBe("");
});

test("removes a new worktree when its ref does not contain the selected project directory", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  execFileSync("git", ["branch", "without-subproject"], { cwd: repoDir, stdio: "pipe" });
  const sourceDir = path.join(repoDir, "packages", "app");
  mkdirSync(sourceDir, { recursive: true });
  writeFileSync(path.join(sourceDir, "package.json"), "{}\n");
  commitAll(repoDir, "add subproject");
  const deps = createDeps();
  const paseoHome = path.join(tempDir, ".paseo");
  const worktreePath = path.join(
    await getPaseoWorktreesRoot(repoDir, paseoHome),
    "missing-subproject",
  );

  await expect(
    createPaseoWorktree(
      {
        cwd: sourceDir,
        action: "checkout",
        refName: "without-subproject",
        worktreeSlug: "missing-subproject",

        paseoHome,
      },
      deps,
    ),
  ).rejects.toThrow("Selected project directory is missing from the worktree");

  expect(deps.workspaces.size).toBe(0);
  expect(existsSync(worktreePath)).toBe(false);
  expect(
    execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repoDir, stdio: "pipe" })
      .toString()
      .includes("missing-subproject"),
  ).toBe(false);
  expect(readBranchTip(repoDir, "without-subproject")).toBeTruthy();
});

test("removes a new worktree when workspace persistence fails", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const paseoHome = path.join(tempDir, ".paseo");
  const worktreePath = path.join(
    await getPaseoWorktreesRoot(repoDir, paseoHome),
    "persistence-failure",
  );

  await expect(
    createPaseoWorktree(
      {
        cwd: repoDir,
        projectId: "missing-project",
        worktreeSlug: "persistence-failure",

        paseoHome,
      },
      createDeps(),
    ),
  ).rejects.toThrow("Unknown project: missing-project");

  expect(existsSync(worktreePath)).toBe(false);
  expect(
    execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repoDir, stdio: "pipe" })
      .toString()
      .includes("persistence-failure"),
  ).toBe(false);
  expect(readBranchTip(repoDir, "persistence-failure")).toBeNull();
});

test("maps a nested cwd from an existing Paseo worktree into the next worktree", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const paseoHome = path.join(tempDir, ".paseo");
  const projectDir = path.join(repoDir, "packages", "app");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(path.join(projectDir, "package.json"), "{}\n");
  commitAll(repoDir, "add subproject");
  const deps = createDeps();
  const source = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "source-worktree",

      paseoHome,
    },
    deps,
  );
  const sourceCwd = path.join(source.worktree.worktreePath, "packages", "app");

  const created = await createPaseoWorktree(
    {
      cwd: sourceCwd,
      worktreeSlug: "nested-worktree",

      paseoHome,
    },
    deps,
  );

  expect(created.workspace.cwd).toBe(path.join(created.worktree.worktreePath, "packages", "app"));
  expect(deps.workspaces.get(created.workspace.workspaceId)).toEqual(created.workspace);
});

test("rejects source checkout planning before creating a worktree", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const paseoHome = path.join(tempDir, ".paseo");
  const deps = createDeps();
  deps.workspaceGitService.getCheckout = async () => {
    throw new Error("source checkout unavailable");
  };

  await expect(
    createPaseoWorktree(
      {
        cwd: repoDir,
        worktreeSlug: "must-not-create",

        paseoHome,
      },
      deps,
    ),
  ).rejects.toThrow("source checkout unavailable");

  expect(existsSync(path.join(paseoHome, "worktrees"))).toBe(false);
  expect(Array.from(deps.workspaces.values())).toEqual([]);
});

test("registers a new worktree in the existing root project after the main checkout workspace is removed", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const deps = createDeps();
  const sourceProject = createPersistedProjectRecordForTest({
    projectId: "remote:github.com/acme/repo",
    rootPath: repoDir,
    displayName: "acme/repo",
  });
  const existingWorktree = createPersistedWorkspaceRecordForTest({
    workspaceId: "ws-existing-worktree",
    projectId: sourceProject.projectId,
    cwd: path.join(tempDir, "existing-worktree"),
    kind: "worktree",
    displayName: "existing-worktree",
  });
  deps.projects.set(sourceProject.projectId, sourceProject);
  deps.workspaces.set(existingWorktree.workspaceId, existingWorktree);

  const result = await createPaseoWorktree(
    {
      cwd: repoDir,
      projectId: sourceProject.projectId,
      worktreeSlug: "second-worktree",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(result.workspace.projectId).toBe("remote:github.com/acme/repo");
  expect(Array.from(deps.projects.keys()).sort()).toEqual(["remote:github.com/acme/repo"]);
});

test("an explicit project FK remains unchanged when its worktree comes from another checkout", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const deps = createDeps();
  const project = {
    ...createPersistedProjectRecordForTest({
      projectId: "prj_explicitproject",
      rootPath: path.join(tempDir, "unrelated"),
      displayName: "unrelated",
    }),
    kind: "non_git" as const,
  };
  deps.projects.set(project.projectId, project);

  const result = await createPaseoWorktree(
    {
      cwd: repoDir,
      projectId: project.projectId,
      worktreeSlug: "attached-worktree",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(result.workspace.projectId).toBe(project.projectId);
  expect(deps.projects.get(project.projectId)).toEqual({
    ...project,
    projectKey: deriveProjectKey({
      rootPath: project.rootPath,
      remoteUrl: null,
      worktreeRoot: null,
      mainRepoRoot: null,
    }),
    updatedAt: expect.any(String),
  });
});

test.skipIf(isPlatform("win32"))(
  "creates a suffixed worktree when the preferred slug is occupied",
  async () => {
    const { repoDir, tempDir } = createGitRepo();
    cleanupPaths.push(tempDir);
    const paseoHome = path.join(tempDir, ".paseo");
    const firstDeps = createDeps();
    const first = await createPaseoWorktree(
      {
        cwd: repoDir,
        worktreeSlug: "reuse-me",

        paseoHome,
      },
      firstDeps,
    );
    const events: string[] = [];
    const deps = createDeps({
      events,
      projects: firstDeps.projects,
      workspaces: firstDeps.workspaces,
    });

    const second = await createPaseoWorktree(
      {
        cwd: repoDir,
        worktreeSlug: "reuse-me",

        paseoHome,
      },
      deps,
    );

    expect(second.created).toBe(true);
    expect(second.worktree.worktreePath).not.toBe(first.worktree.worktreePath);
    expect(path.basename(second.worktree.worktreePath)).toBe("reuse-me-1");
    expect(events).toContain(`workspace:${second.workspace.workspaceId}`);
    expect(second.workspace.workspaceId).not.toBe(first.workspace.workspaceId);
  },
);

test("renames an eligible unnamed branch-off worktree once on first agent context", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const deps = createDeps();

  const created = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "dazzling-yak",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(created.worktree.branchName).toBe("dazzling-yak");
  expect(await readPaseoWorktreeMetadata(created.worktree.worktreePath)).toMatchObject({
    version: 2,
    firstAgentBranchAutoName: {
      status: "pending",
      placeholderBranchName: "dazzling-yak",
    },
  });

  const first = await attemptFirstAgentBranchAutoName({
    cwd: created.worktree.worktreePath,
    firstAgentContext: { prompt: "Build the agent context name" },
    generateBranchNameFromContext: async ({ firstAgentContext }) =>
      firstAgentContext.prompt ? "renamed-from-agent-context" : null,
  });
  const branchAfterFirst = execFileSync("git", ["branch", "--show-current"], {
    cwd: created.worktree.worktreePath,
    stdio: "pipe",
  })
    .toString()
    .trim();

  expect(first).toEqual({
    attempted: true,
    renamed: true,
    branchName: "renamed-from-agent-context",
  });
  expect(branchAfterFirst).toBe("renamed-from-agent-context");
  expect(await readPaseoWorktreeMetadata(created.worktree.worktreePath)).toMatchObject({
    version: 2,
    firstAgentBranchAutoName: {
      status: "attempted",
      placeholderBranchName: "dazzling-yak",
    },
  });

  const second = await attemptFirstAgentBranchAutoName({
    cwd: created.worktree.worktreePath,
    firstAgentContext: { prompt: "Try another name" },
    generateBranchNameFromContext: async () => "second-agent-name",
  });
  const branchAfterSecond = execFileSync("git", ["branch", "--show-current"], {
    cwd: created.worktree.worktreePath,
    stdio: "pipe",
  })
    .toString()
    .trim();

  expect(second).toEqual({ attempted: false, renamed: false, branchName: null });
  expect(branchAfterSecond).toBe("renamed-from-agent-context");
});

test("falls back to a numeric suffix when the desired branch name already exists", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);

  execFileSync("git", ["branch", "renamed-from-agent-context"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["branch", "renamed-from-agent-context-2"], { cwd: repoDir, stdio: "pipe" });

  const created = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "dazzling-yak",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    createDeps(),
  );

  const result = await attemptFirstAgentBranchAutoName({
    cwd: created.worktree.worktreePath,
    firstAgentContext: { prompt: "Build the agent context name" },
    generateBranchNameFromContext: async () => "renamed-from-agent-context",
  });

  expect(result).toEqual({
    attempted: true,
    renamed: true,
    branchName: "renamed-from-agent-context-3",
  });
  expect(
    execFileSync("git", ["branch", "--show-current"], {
      cwd: created.worktree.worktreePath,
      stdio: "pipe",
    })
      .toString()
      .trim(),
  ).toBe("renamed-from-agent-context-3");
});

test("renames the branch even when the app supplies a random placeholder slug", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const deps = createDeps();

  const created = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "dazzling-yak",
      firstAgentContext: { prompt: "Investigate the failing login flow" },

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(created.worktree.branchName).toBe("dazzling-yak");
  expect(created.workspace.displayName).toBe("dazzling-yak");

  await attemptFirstAgentBranchAutoName({
    cwd: created.worktree.worktreePath,
    firstAgentContext: { prompt: "Investigate the failing login flow" },
    generateBranchNameFromContext: async ({ firstAgentContext }) =>
      firstAgentContext.prompt === "Investigate the failing login flow"
        ? "renamed-from-prompt"
        : null,
  });

  const branchAfter = execFileSync("git", ["branch", "--show-current"], {
    cwd: created.worktree.worktreePath,
    stdio: "pipe",
  })
    .toString()
    .trim();

  expect(branchAfter).toBe("renamed-from-prompt");
});

test("keeps a branch the caller named instead of renaming it from the first agent context", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);

  const created = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "dazzling-yak",
      branchName: "pas-101-slow-sidebar",
      firstAgentContext: { prompt: "Investigate the failing login flow" },

      paseoHome: path.join(tempDir, ".paseo"),
    },
    createDeps(),
  );

  expect(created.worktree.branchName).toBe("pas-101-slow-sidebar");
  await expect(
    attemptFirstAgentBranchAutoName({
      cwd: created.worktree.worktreePath,
      firstAgentContext: { prompt: "Investigate the failing login flow" },
      generateBranchNameFromContext: async () => "must-not-rename",
    }),
  ).resolves.toEqual({ attempted: false, renamed: false, branchName: null });
  expect(
    execFileSync("git", ["branch", "--show-current"], {
      cwd: created.worktree.worktreePath,
      stdio: "pipe",
    })
      .toString()
      .trim(),
  ).toBe("pas-101-slow-sidebar");
});

test("renames the branch from a github_pr attachment when no prompt is supplied", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const deps = createDeps();

  const created = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "dazzling-yak",
      firstAgentContext: {
        attachments: [
          {
            type: "github_pr",
            mimeType: "application/github-pr",
            number: 42,
            title: "Investigate flaky checkout test",
            url: "https://github.com/acme/repo/pull/42",
          },
        ],
      },

      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );

  expect(created.worktree.branchName).toBe("dazzling-yak");

  await attemptFirstAgentBranchAutoName({
    cwd: created.worktree.worktreePath,
    firstAgentContext: {
      attachments: [
        {
          type: "github_pr",
          mimeType: "application/github-pr",
          number: 42,
          title: "Investigate flaky checkout test",
          url: "https://github.com/acme/repo/pull/42",
        },
      ],
    },
    generateBranchNameFromContext: async ({ firstAgentContext }) =>
      firstAgentContext.attachments?.[0]?.type === "github_pr"
        ? "renamed-from-pr-attachment"
        : null,
  });

  const branchAfter = execFileSync("git", ["branch", "--show-current"], {
    cwd: created.worktree.worktreePath,
    stdio: "pipe",
  })
    .toString()
    .trim();

  expect(branchAfter).toBe("renamed-from-pr-attachment");
});

test("leaves the branch alone when generated branch text is invalid", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const created = await createPaseoWorktree(
    {
      cwd: repoDir,
      worktreeSlug: "dazzling-yak",
      firstAgentContext: { prompt: "Name this branch" },

      paseoHome: path.join(tempDir, ".paseo"),
    },
    createDeps(),
  );

  await expect(
    attemptFirstAgentBranchAutoName({
      cwd: created.worktree.worktreePath,
      firstAgentContext: { prompt: "Name this branch" },
      generateBranchNameFromContext: async () => "Invalid Branch Name",
    }),
  ).resolves.toEqual({ attempted: true, renamed: false, branchName: null });

  expect(
    execFileSync("git", ["branch", "--show-current"], {
      cwd: created.worktree.worktreePath,
      stdio: "pipe",
    })
      .toString()
      .trim(),
  ).toBe("dazzling-yak");
  expect(await readPaseoWorktreeMetadata(created.worktree.worktreePath)).toMatchObject({
    version: 2,
    firstAgentBranchAutoName: {
      status: "attempted",
      placeholderBranchName: "dazzling-yak",
    },
  });
});

test("does not mark checkout branch worktrees as eligible for first-agent rename", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  execFileSync("git", ["checkout", "-b", "dev"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "dev branch\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "dev"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "pipe" });

  const created = await createPaseoWorktree(
    {
      cwd: repoDir,
      action: "checkout",
      refName: "dev",

      paseoHome: path.join(tempDir, ".paseo"),
    },
    createDeps(),
  );

  // baseRefName must be the repo's default branch, not the checked-out branch
  // itself — otherwise the diff panel compares the branch against itself and
  // always shows no changes.
  expect(await readPaseoWorktreeMetadata(created.worktree.worktreePath)).toMatchObject({
    version: 1,
    baseRefName: "main",
    baseRef: "refs/heads/main",
  });
  expect(created.workspace.baseBranch).toBe("refs/heads/main");
  await expect(
    attemptFirstAgentBranchAutoName({
      cwd: created.worktree.worktreePath,
      firstAgentContext: { prompt: "Rename checkout branch" },
      generateBranchNameFromContext: async () => "must-not-rename",
    }),
  ).resolves.toEqual({ attempted: false, renamed: false, branchName: null });
  expect(
    execFileSync("git", ["branch", "--show-current"], {
      cwd: created.worktree.worktreePath,
      stdio: "pipe",
    })
      .toString()
      .trim(),
  ).toBe("dev");
});

test("does not mark GitHub PR checkout worktrees as eligible for first-agent rename", async () => {
  const { repoDir, tempDir } = createGitHubPrRemoteRepo();
  cleanupPaths.push(tempDir);

  const created = await createPaseoWorktree(
    {
      cwd: repoDir,
      action: "checkout",
      githubPrNumber: 123,

      paseoHome: path.join(tempDir, ".paseo"),
    },
    createDeps(),
  );

  expect(await readPaseoWorktreeMetadata(created.worktree.worktreePath)).toMatchObject({
    version: 1,
    baseRefName: "main",
  });
  await expect(
    attemptFirstAgentBranchAutoName({
      cwd: created.worktree.worktreePath,
      firstAgentContext: { prompt: "Rename PR checkout" },
      generateBranchNameFromContext: async () => "must-not-rename",
    }),
  ).resolves.toEqual({ attempted: false, renamed: false, branchName: null });
  expect(
    execFileSync("git", ["branch", "--show-current"], {
      cwd: created.worktree.worktreePath,
      stdio: "pipe",
    })
      .toString()
      .trim(),
  ).toBe("pr-123");
});

test("does not mutate registries or broadcast when core worktree creation fails", async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-worktree-service-"));
  cleanupPaths.push(tempDir);
  const deps = createDeps();

  await expect(
    createPaseoWorktree(
      {
        cwd: tempDir,
        worktreeSlug: "not-git",

        paseoHome: path.join(tempDir, ".paseo"),
      },
      deps,
    ),
  ).rejects.toThrow("Create worktree requires a git repository");

  expect(deps.projects.size).toBe(0);
  expect(deps.workspaces.size).toBe(0);
});

// Worktree restore (Unit 3): recreate a deleted Paseo-owned worktree from its
// kept branch via createWorktree's checkout-branch source.
test.skipIf(isPlatform("win32"))(
  "recreates a deleted worktree on the same kept branch without creating a suffixed branch",
  async () => {
    const { repoDir, tempDir } = createGitRepo();
    cleanupPaths.push(tempDir);
    const paseoHome = path.join(tempDir, ".paseo");

    execFileSync("git", ["branch", "restore-me"], { cwd: repoDir, stdio: "pipe" });

    const created = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "restore-me",
      source: { kind: "checkout-branch", branchName: "restore-me" },

      paseoHome,
    });
    expect(existsSync(created.worktreePath)).toBe(true);

    execFileSync("git", ["worktree", "remove", created.worktreePath, "--force"], {
      cwd: repoDir,
      stdio: "pipe",
    });
    expect(existsSync(created.worktreePath)).toBe(false);

    const recreated = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "restore-me",
      source: { kind: "checkout-branch", branchName: "restore-me" },

      paseoHome,
    });

    expect(recreated.worktreePath).toBe(created.worktreePath);
    expect(existsSync(recreated.worktreePath)).toBe(true);
    expect(
      execFileSync("git", ["branch", "--show-current"], {
        cwd: recreated.worktreePath,
        stdio: "pipe",
      })
        .toString()
        .trim(),
    ).toBe("restore-me");
    const branches = execFileSync("git", ["branch", "--list", "restore-me*"], {
      cwd: repoDir,
      stdio: "pipe",
    })
      .toString()
      .split("\n")
      .map((line) => line.replace(/^[*+ ]+/, "").trim())
      .filter(Boolean);
    expect(branches).toEqual(["restore-me"]);
  },
);

// The default archive path (scope "workspace", worktreePath only) resolves
// repoRoot=null, so deletePaseoWorktree's `git worktree remove`/`prune` is
// skipped: the directory is rm-ed but the admin registration survives, pinning
// the branch as "already checked out". Restore must self-heal by pruning the
// stale registration before recreating, regardless of how it was archived.
test.skipIf(isPlatform("win32"))(
  "recreates a worktree whose dir was rm-ed without git worktree remove (stale registration)",
  async () => {
    const { repoDir, tempDir } = createGitRepo();
    cleanupPaths.push(tempDir);
    const paseoHome = path.join(tempDir, ".paseo");

    execFileSync("git", ["branch", "restore-me"], { cwd: repoDir, stdio: "pipe" });

    const created = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "restore-me",
      source: { kind: "checkout-branch", branchName: "restore-me" },

      paseoHome,
    });
    expect(existsSync(created.worktreePath)).toBe(true);

    // Simulate the default-archive teardown: remove the working directory but
    // leave the git worktree registration intact.
    rmSync(created.worktreePath, { recursive: true, force: true });
    expect(existsSync(created.worktreePath)).toBe(false);

    const worktreeList = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoDir,
      stdio: "pipe",
    }).toString();
    expect(worktreeList).toContain(created.worktreePath);

    // Recreating without pruning fails with the stale registration pinning the
    // path — this is the case restore must heal.
    await expect(
      createWorktree({
        cwd: repoDir,
        worktreeSlug: "restore-me",
        source: { kind: "checkout-branch", branchName: "restore-me" },

        paseoHome,
      }),
    ).rejects.toThrow("missing but already registered worktree");

    // The restore-side prune frees the stale registration; recreate then succeeds.
    execFileSync("git", ["worktree", "prune"], { cwd: repoDir, stdio: "pipe" });

    const recreated = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "restore-me",
      source: { kind: "checkout-branch", branchName: "restore-me" },

      paseoHome,
    });

    expect(recreated.worktreePath).toBe(created.worktreePath);
    expect(existsSync(recreated.worktreePath)).toBe(true);
    expect(
      execFileSync("git", ["branch", "--show-current"], {
        cwd: recreated.worktreePath,
        stdio: "pipe",
      })
        .toString()
        .trim(),
    ).toBe("restore-me");
  },
);

test.skipIf(isPlatform("win32"))(
  "rejects with UnknownBranchError when the kept branch no longer exists",
  async () => {
    const { repoDir, tempDir } = createGitRepo();
    cleanupPaths.push(tempDir);

    await expect(
      createWorktree({
        cwd: repoDir,
        worktreeSlug: "gone-branch",
        source: { kind: "checkout-branch", branchName: "gone-branch" },

        paseoHome: path.join(tempDir, ".paseo"),
      }),
    ).rejects.toMatchObject({ name: "UnknownBranchError" });
  },
);

test.skipIf(isPlatform("win32"))(
  "creates a suffixed branch when the requested branch is checked out elsewhere",
  async () => {
    const { repoDir, tempDir } = createGitRepo();
    cleanupPaths.push(tempDir);
    const paseoHome = path.join(tempDir, ".paseo");

    execFileSync("git", ["branch", "busy-branch"], { cwd: repoDir, stdio: "pipe" });
    const first = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "busy-branch",
      source: { kind: "checkout-branch", branchName: "busy-branch" },

      paseoHome,
    });
    expect(existsSync(first.worktreePath)).toBe(true);

    const second = await createWorktree({
      cwd: repoDir,
      worktreeSlug: "busy-branch-again",
      source: { kind: "checkout-branch", branchName: "busy-branch" },

      paseoHome,
    });

    expect(second.branchName).toBe("busy-branch-1");
    expect(existsSync(second.worktreePath)).toBe(true);
  },
);

test("passes untrusted: true to worktree.create.after and workspace.create.after for cross-repository checkouts and false for normal workspaces", async () => {
  const { repoDir, tempDir } = createGitHubPrRemoteRepo();
  cleanupPaths.push(tempDir);

  const worktreeAfterPayloads: unknown[] = [];
  const workspaceAfterPayloads: unknown[] = [];
  const lifecycle: PluginLifecycle = {
    wait: async (_name, payload) => {
      worktreeAfterPayloads.push(payload);
    },
    emit: (name, event) => {
      if (name === "workspace.create.after") {
        workspaceAfterPayloads.push(event);
      }
    },
    before: async (_name, request) => request,
  };

  const deps = createDeps({ lifecycle });
  deps.github.getPullRequestCheckoutTarget = async ({ number }) => ({
    number,
    baseRefName: "main",
    headRefName: `pr-${number}`,
    headOwnerLogin: "fork-owner",
    headRepositorySshUrl: null,
    headRepositoryUrl: "https://github.com/fork-owner/repo.git",
    isCrossRepository: true,
    headTrust: { trusted: false, headRepository: "fork-owner/repo" },
    checkoutRefs: [{ remoteName: "origin", remoteRef: `refs/pull/${number}/head` }],
  });

  // 1. Cross-repository PR checkout -> untrusted: true
  const forkCheckout = await createPaseoWorktree(
    {
      cwd: repoDir,
      action: "checkout",
      checkoutSource: { kind: "change_request", forge: "github", number: 123 },
      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );
  expect(forkCheckout.created).toBe(true);

  // 2. Normal branch-off worktree -> untrusted: false
  const normalWorktree = await createPaseoWorktree(
    {
      cwd: repoDir,
      branchName: "feature/trusted",
      worktreeSlug: "feature-trusted",
      paseoHome: path.join(tempDir, ".paseo"),
    },
    deps,
  );
  expect(normalWorktree.created).toBe(true);

  // 3. Normal local directory workspace -> untrusted: false
  const localWorkspace = await deps.workspaceProvisioning.createWorkspaceForDirectory(repoDir);

  const matchesRepoDir = createRealpathAwarePathMatcher(repoDir);
  expect(worktreeAfterPayloads).toEqual([
    {
      worktree: {
        path: forkCheckout.worktree.worktreePath,
        branch: forkCheckout.worktree.branchName,
        sourceCheckout: expect.any(String),
        untrusted: true,
      },
    },
    {
      worktree: {
        path: normalWorktree.worktree.worktreePath,
        branch: normalWorktree.worktree.branchName,
        sourceCheckout: expect.any(String),
        untrusted: false,
      },
    },
  ]);
  for (const payload of worktreeAfterPayloads as { worktree: { sourceCheckout: string } }[]) {
    expect(matchesRepoDir(payload.worktree.sourceCheckout)).toBe(true);
  }
  expect(workspaceAfterPayloads).toEqual([
    {
      workspace: expect.objectContaining({
        id: forkCheckout.workspace.workspaceId,
        untrusted: true,
      }),
    },
    {
      workspace: expect.objectContaining({
        id: normalWorktree.workspace.workspaceId,
        untrusted: false,
      }),
    },
    {
      workspace: expect.objectContaining({
        id: localWorkspace.workspaceId,
        untrusted: false,
      }),
    },
  ]);
});

test("removes the newly minted local branch when worktree.create.after fails on PR checkout", async () => {
  const { repoDir, tempDir } = createGitHubPrRemoteRepo();
  cleanupPaths.push(tempDir);
  execFileSync("git", ["branch", "pr-123"], { cwd: repoDir, stdio: "pipe" });
  const existingPrTip = readBranchTip(repoDir, "pr-123");

  await expect(
    createPaseoWorktree(
      {
        cwd: repoDir,
        action: "checkout",
        checkoutSource: { kind: "change_request", forge: "github", number: 123 },
        paseoHome: path.join(tempDir, ".paseo"),
      },
      createDeps({ lifecycle: createFailingAfterHook("worktree.create.after boom") }),
    ),
  ).rejects.toThrow("worktree.create.after boom");

  expect(readBranchTip(repoDir, "pr-123-1")).toBeNull();
  expect(readBranchTip(repoDir, "pr-123")).toBe(existingPrTip);
});

test("keeps a pre-existing local branch when worktree.create.after fails on checkout", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  execFileSync("git", ["branch", "existing-feature"], { cwd: repoDir, stdio: "pipe" });
  const existingTip = readBranchTip(repoDir, "existing-feature");

  await expect(
    createPaseoWorktree(
      {
        cwd: repoDir,
        action: "checkout",
        refName: "existing-feature",
        paseoHome: path.join(tempDir, ".paseo"),
      },
      createDeps({ lifecycle: createFailingAfterHook("hook failed") }),
    ),
  ).rejects.toThrow("hook failed");

  expect(readBranchTip(repoDir, "existing-feature")).toBe(existingTip);
});

test("removes only the newly minted suffixed branch when checkout of a checked-out branch rolls back", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  const mainTip = readBranchTip(repoDir, "main");

  await expect(
    createPaseoWorktree(
      {
        cwd: repoDir,
        action: "checkout",
        refName: "main",
        paseoHome: path.join(tempDir, ".paseo"),
      },
      createDeps({ lifecycle: createFailingAfterHook("hook failed") }),
    ),
  ).rejects.toThrow("hook failed");

  expect(readBranchTip(repoDir, "main-1")).toBeNull();
  expect(readBranchTip(repoDir, "main")).toBe(mainTip);
});

test("keeps a newly minted branch if worktree.create.after committed to it before failing", async () => {
  const { repoDir, tempDir } = createGitRepo();
  cleanupPaths.push(tempDir);
  let committedSha: string | null = null;

  const lifecycle = createFailingAfterHook("hook failed after committing", (worktreePath) => {
    writeFileSync(path.join(worktreePath, "hook-file.txt"), "from hook\n");
    execFileSync("git", ["add", "hook-file.txt"], { cwd: worktreePath, stdio: "pipe" });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "hook commit"], {
      cwd: worktreePath,
      stdio: "pipe",
    });
    committedSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: worktreePath,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  });

  await expect(
    createPaseoWorktree(
      {
        cwd: repoDir,
        branchName: "hook-committed-branch",
        worktreeSlug: "hook-committed-branch",
        paseoHome: path.join(tempDir, ".paseo"),
      },
      createDeps({ lifecycle }),
    ),
  ).rejects.toThrow("hook failed after committing");

  expect(committedSha).toBeTruthy();
  expect(readBranchTip(repoDir, "hook-committed-branch")).toBe(committedSha);
});

function readBranchTip(repoDir: string, branchName: string): string | null {
  const tip = execFileSync(
    "git",
    ["for-each-ref", "--format=%(objectname)", `refs/heads/${branchName}`],
    {
      cwd: repoDir,
      encoding: "utf8",
      stdio: "pipe",
    },
  ).trim();
  return tip.length > 0 ? tip : null;
}

function createFailingAfterHook(
  message: string,
  onAfter?: (worktreePath: string) => void,
): PluginLifecycle {
  return {
    wait: async (name, payload) => {
      if (name === "worktree.create.after") {
        onAfter?.((payload as { worktree: { path: string } }).worktree.path);
        throw new Error(message);
      }
    },
    before: async (_name, request) => request,
  };
}

interface TestDeps extends CreatePaseoWorktreeDeps {
  projects: Map<string, PersistedProjectRecord>;
  workspaces: Map<string, PersistedWorkspaceRecord>;
  workspaceProvisioning: ReturnType<typeof createWorkspaceProvisioningService>;
}

function createDeps(options?: {
  events?: string[];
  projects?: Map<string, PersistedProjectRecord>;
  workspaces?: Map<string, PersistedWorkspaceRecord>;
  lifecycle?: PluginLifecycle;
}): TestDeps {
  const events = options?.events ?? [];
  const projects = options?.projects ?? new Map<string, PersistedProjectRecord>();
  const workspaces = options?.workspaces ?? new Map<string, PersistedWorkspaceRecord>();
  const projectRegistry: ProjectRegistry = {
    initialize: async () => {},
    existsOnDisk: async () => true,
    list: async () => Array.from(projects.values()),
    get: async (projectId) => projects.get(projectId) ?? null,
    getOrCreateActiveByRoot: async (input) => {
      const existing = Array.from(projects.values()).find(
        (project) => !project.archivedAt && areEquivalentPaths(project.rootPath, input.rootPath),
      );
      if (existing) return existing;
      const project = createPersistedProjectRecordForTest({
        projectId: `prj_${projects.size.toString().padStart(16, "0")}`,
        rootPath: input.rootPath,
        displayName: input.displayName,
      });
      projects.set(project.projectId, project);
      return project;
    },
    upsert: async (project) => {
      projects.set(project.projectId, project);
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
    listActive: async () => Array.from(workspaces.values()).filter((record) => !record.archivedAt),
    get: async (workspaceId) => workspaces.get(workspaceId) ?? null,
    update: async (workspaceId, updater) => {
      const workspace = workspaces.get(workspaceId);
      if (!workspace) return null;
      const updated = updater(workspace);
      workspaces.set(workspaceId, updated);
      return updated;
    },
    upsert: async (record) => {
      events.push(`workspace:${record.workspaceId}`);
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
  const workspaceGitService = createWorkspaceGitServiceStub();
  const workspaceProvisioning = createWorkspaceProvisioningService({
    unarchiveWorkspaceAgents: async () => {},
    projectRegistry,
    workspaceRegistry,
    workspaceGitService,
    isDirectory: async () => true,
    logger: createTestLogger(),
    lifecycle: options?.lifecycle,
  });

  return {
    github: createGitHubServiceStub(),
    lifecycle: options?.lifecycle,
    projects,
    workspaces,
    workspaceGitService,
    workspaceProvisioning,
  };
}

function createPersistedProjectRecordForTest(input: {
  projectId: string;
  rootPath: string;
  displayName: string;
}): PersistedProjectRecord {
  return {
    projectId: input.projectId,
    rootPath: input.rootPath,
    kind: "git",
    displayName: input.displayName,
    createdAt: "2026-04-22T00:00:00.000Z",
    updatedAt: "2026-04-22T00:00:00.000Z",
    archivedAt: null,
  };
}

function createPersistedWorkspaceRecordForTest(input: {
  workspaceId: string;
  projectId: string;
  cwd: string;
  kind: PersistedWorkspaceRecord["kind"];
  displayName: string;
}): PersistedWorkspaceRecord {
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    cwd: input.cwd,
    kind: input.kind,
    displayName: input.displayName,
    createdAt: "2026-04-22T00:00:00.000Z",
    updatedAt: "2026-04-22T00:00:00.000Z",
    archivedAt: null,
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

function createWorkspaceGitServiceStub(): WorkspaceGitService {
  return {
    registerWorkspace: () => ({
      unsubscribe: () => {},
    }),

    getCheckout: async (cwd) => {
      try {
        const snapshot = createWorkspaceGitSnapshot(cwd);
        return {
          cwd,
          isGit: snapshot.git.isGit,
          currentBranch: snapshot.git.currentBranch,
          remoteUrl: snapshot.git.remoteUrl,
          worktreeRoot: snapshot.git.repoRoot,
          isPaseoOwnedWorktree: snapshot.git.isPaseoOwnedWorktree,
          mainRepoRoot: snapshot.git.mainRepoRoot,
        };
      } catch {
        return {
          cwd,
          isGit: false,
          currentBranch: null,
          remoteUrl: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
        };
      }
    },
    getGitSnapshot: async (cwd) => {
      const { cwd: snapshotCwd, git, forgeWeb } = createWorkspaceGitSnapshot(cwd);
      return { cwd: snapshotCwd, git, ...(forgeWeb ? { forgeWeb } : {}) };
    },
    getSnapshot: async (cwd) => createWorkspaceGitSnapshot(cwd),
    resolveForge: async () => null,
    resolveRepoRoot: async (cwd) => {
      try {
        return createWorkspaceGitSnapshot(cwd).git.repoRoot ?? cwd;
      } catch {
        throw new Error("Create worktree requires a git repository");
      }
    },
    refresh: async () => {},
    requestWorkingTreeWatch: async (cwd) => ({
      repoRoot: cwd,
      unsubscribe: () => {},
    }),
    scheduleRefreshForCwd: () => {},
    onWorkspaceStateMayHaveChanged: () => {},
    invalidateForge: () => {},
    dispose: () => {},
  };
}

function createWorkspaceGitSnapshot(cwd: string): WorkspaceGitRuntimeSnapshot {
  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: "pipe" })
    .toString()
    .trim();
  const mainRepoRoot = execFileSync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    {
      cwd,
      stdio: "pipe",
    },
  )
    .toString()
    .trim()
    .replace(/\/\.git$/, "");
  const currentBranch = execFileSync("git", ["branch", "--show-current"], {
    cwd,
    stdio: "pipe",
  })
    .toString()
    .trim();

  return {
    cwd,
    git: {
      isGit: true,
      repoRoot,
      mainRepoRoot,
      currentBranch,
      remoteUrl: null,
      isPaseoOwnedWorktree: repoRoot !== mainRepoRoot,
      isDirty: false,
      baseRef: "main",
      aheadBehind: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      hasRemote: false,
      diffStat: null,
    },
    forge: {
      featuresEnabled: false,
      pullRequest: null,
      error: null,
    },
  };
}

function createGitRepo(): { tempDir: string; repoDir: string } {
  const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-worktree-service-"));
  const repoDir = path.join(tempDir, "repo");
  execFileSync("git", ["init", repoDir], { stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@example.com"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["branch", "-M", "main"], { cwd: repoDir, stdio: "pipe" });
  return { tempDir, repoDir };
}

function commitAll(repoDir: string, message: string): void {
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", message], { cwd: repoDir, stdio: "pipe" });
}

function createGitHubPrRemoteRepo(): { tempDir: string; repoDir: string } {
  const { tempDir, repoDir } = createGitRepo();
  execFileSync("git", ["checkout", "-b", "pr-123"], { cwd: repoDir, stdio: "pipe" });
  writeFileSync(path.join(repoDir, "README.md"), "pr branch\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "pr-branch"], { cwd: repoDir, stdio: "pipe" });
  const prHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, stdio: "pipe" })
    .toString()
    .trim();
  execFileSync("git", ["checkout", "main"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["branch", "-D", "pr-123"], { cwd: repoDir, stdio: "pipe" });

  const remoteDir = path.join(tempDir, "remote.git");
  execFileSync("git", ["clone", "--bare", repoDir, remoteDir], {
    stdio: "pipe",
  });
  execFileSync("git", [`--git-dir=${remoteDir}`, "update-ref", "refs/pull/123/head", prHead], {
    stdio: "pipe",
  });
  execFileSync("git", ["remote", "add", "origin", remoteDir], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["fetch", "origin"], { cwd: repoDir, stdio: "pipe" });
  return { tempDir, repoDir };
}
