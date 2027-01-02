import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";

import { ProjectRemoveBlockedError } from "@getpaseo/client/internal/daemon-client";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";

import {
  createDaemonTestContext,
  DaemonClient,
  type DaemonTestContext,
} from "../test-utils/index.js";

let ctx: DaemonTestContext;
const tempRoots: string[] = [];

beforeEach(async () => {
  ctx = await createDaemonTestContext();
});

afterEach(async () => {
  await ctx.cleanup();
  for (const tempRoot of tempRoots.splice(0)) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createGitRepo(): string {
  const tempRoot = makeTempDir("archive-safety-repo-");
  const repoDir = path.join(tempRoot, "repo");
  execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  return repoDir;
}

async function connectCapableClient(): Promise<DaemonClient> {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    capabilities: {
      [CLIENT_CAPS.workspaceArchiveWarnings]: true,
      [CLIENT_CAPS.projectlessWorkspaces]: true,
    },
  });
  await client.connect();
  return client;
}

async function runCli(
  args: string[],
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const result = await promisify(execFile)(
      process.execPath,
      [
        "--conditions=source",
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("../../../../cli/src/index.ts", import.meta.url)),
        "--host",
        `127.0.0.1:${ctx.daemon.port}`,
        ...args,
      ],
      {
        cwd,
        env: {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([key]) => !key.startsWith("PASEO_")),
          ),
          PASEO_HOME: ctx.daemon.paseoHome,
        },
        timeout: 30_000,
      },
    );
    return { exitCode: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const execError = error as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof execError.code === "number" ? execError.code : 1,
      stdout: execError.stdout ?? "",
      stderr: execError.stderr ?? "",
    };
  }
}

async function createNestedWorktree(capable: DaemonClient) {
  const repoDir = createGitRepo();
  const created = await capable.createPaseoWorktree({
    cwd: repoDir,
    worktreeSlug: "nested-e2e",
    action: "branch-off",
    refName: "main",
  });
  const workspaceId = created.workspace!.id;
  const worktreePath = created.workspace!.workspaceDirectory;
  writeFileSync(path.join(repoDir, ".git", "info", "exclude"), ".claude/\n");
  const nestedPath = path.join(worktreePath, ".claude", "worktrees", "agent-1");
  execFileSync("git", ["worktree", "add", "-b", "agent-1", nestedPath], {
    cwd: worktreePath,
    stdio: "pipe",
  });
  return { workspaceId, worktreePath, nestedPath };
}

test.each(["original", "renamed", "reused", "mixed"])(
  "archive protects dirty nested worktrees (%s)",
  async (scenario) => {
    const capable = await connectCapableClient();
    try {
      const {
        workspaceId,
        worktreePath,
        nestedPath: original,
      } = await createNestedWorktree(capable);
      const moved = scenario === "renamed" || scenario === "reused";
      const nestedPath = moved ? original + "-moved" : original;
      if (moved) renameSync(original, nestedPath);
      if (scenario === "reused") execFileSync("git", ["init", original], { stdio: "pipe" });
      if (scenario === "mixed") {
        const tracked = path.join(worktreePath, "parent.txt");
        writeFileSync(tracked, "one\ntwo\nthree\n");
        execFileSync("git", ["add", "parent.txt"], { cwd: worktreePath });
        execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "track parent"], {
          cwd: worktreePath,
        });
        rmSync(tracked);
      }

      const unsaved = path.join(nestedPath, "result.txt");
      writeFileSync(unsaved, "do not lose\n");

      const blocked = await capable.archiveWorkspace(workspaceId);
      expect(blocked.archivedAt).toBeNull();
      expect(blocked.warnings).toEqual([
        {
          code: "worktree.uncommitted_changes",
          params:
            scenario === "mixed"
              ? { files: 2, additions: 1, deletions: 3 }
              : { files: 1, additions: 1, deletions: 0 },
          message:
            scenario === "mixed"
              ? "2 files have uncommitted changes that will be deleted."
              : "1 file has uncommitted changes that will be deleted.",
        },
      ]);
      expect(readFileSync(unsaved, "utf8")).toBe("do not lose\n");

      // An older client gets no warnings, so the archive keeps the folder instead.
      const legacy = await ctx.client.archiveWorkspace(workspaceId);
      expect(legacy.error).toBeNull();
      expect(legacy.archivedAt).toBeTruthy();
      expect(legacy.removedDirectory).toBe(false);
      expect(legacy.directoryLeftBehind?.path).toBe(worktreePath);
      expect(readFileSync(unsaved, "utf8")).toBe("do not lose\n");
    } finally {
      await capable.close();
    }
  },
  60_000,
);

function gitWithSubmodules(cwd: string, ...args: string[]): string {
  const config = [
    "protocol.file.allow=always",
    "commit.gpgsign=false",
    "user.name=Paseo Test",
    "user.email=test@getpaseo.local",
  ].flatMap((entry) => ["-c", entry]);
  return execFileSync("git", [...config, ...args], {
    cwd,
    stdio: "pipe",
    encoding: "utf8",
  }).trim();
}

async function createWorktreeWithSubmodule(client: DaemonClient) {
  const run = gitWithSubmodules;
  const repoDir = createGitRepo();
  const source = createGitRepo();
  // No branch has the pinned commit, so Git fetches it by its id.
  run(source, "commit", "--allow-empty", "-m", "pinned");
  run(repoDir, "submodule", "add", source, "lib");
  run(repoDir, "commit", "-m", "add submodule");
  run(source, "reset", "--hard", "HEAD~1");

  const created = await client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, branchName: "with-submodule" },
  });
  expect(created.error).toBeNull();
  const worktreePath = created.workspace!.workspaceDirectory;
  run(worktreePath, "submodule", "update", "--init", "--depth", "1");
  const lib = path.join(worktreePath, "lib");
  return {
    repoDir,
    workspaceId: created.workspace!.id,
    worktreePath,
    lib,
    libGitDir: run(lib, "rev-parse", "--absolute-git-dir"),
  };
}

test.each([
  "checked out",
  "tagged",
  "tagged, without a reflog",
  "tagged only, without a reflog",
  "left behind",
  "deinitialized",
  "removed",
  "stashed",
  "stashed, without a reflog",
])(
  "archive warns about commits that exist only in the worktree's submodule (%s)",
  async (scenario) => {
    const run = gitWithSubmodules;
    const capable = await connectCapableClient();
    try {
      const { repoDir, workspaceId, worktreePath, lib, libGitDir } =
        await createWorktreeWithSubmodule(capable);
      if (scenario.startsWith("stashed")) {
        writeFileSync(path.join(lib, "draft.txt"), "only here\n");
        run(lib, "add", "draft.txt");
        run(lib, "stash");
      } else {
        run(lib, "commit", "--allow-empty", "-m", "only here");
        run(worktreePath, "commit", "-am", "use it");
      }
      const commit = run(lib, "rev-parse", scenario.startsWith("stashed") ? "refs/stash" : "HEAD");
      if (scenario.startsWith("tagged")) run(lib, "tag", "local-tag");
      if (scenario === "left behind" || scenario === "tagged only, without a reflog") {
        run(worktreePath, "checkout", "--detach", "HEAD~1");
        run(worktreePath, "submodule", "update");
      }
      if (scenario.endsWith("without a reflog")) {
        run(lib, "reflog", "expire", "--expire=now", "--all");
      }
      if (scenario === "deinitialized") run(worktreePath, "submodule", "deinit", "lib");
      if (scenario === "removed") {
        run(worktreePath, "rm", "lib");
        run(worktreePath, "commit", "-m", "remove submodule");
      }
      expect(run(worktreePath, "status", "--porcelain")).toBe("");

      const blocked = await capable.archiveWorkspace(workspaceId);
      expect(blocked.archivedAt).toBeNull();
      expect(blocked.warnings).toEqual([
        {
          code: "worktree.unpushed_submodule_commits",
          params: { count: 1 },
          message: "1 unpushed commit in a submodule will be deleted.",
        },
      ]);

      // An older client gets no warnings, so the archive keeps the folder instead.
      const legacy = await ctx.client.archiveWorkspace(workspaceId);
      expect(legacy).toMatchObject({
        error: null,
        archivedAt: expect.any(String),
        removedDirectory: false,
        directoryLeftBehind: { path: worktreePath },
      });
      expect(
        run(repoDir, "--git-dir", libGitDir, "--work-tree", ".", "cat-file", "-t", commit),
      ).toBe("commit");
    } finally {
      await capable.close();
    }
  },
  60_000,
);

test("archive does not warn about a submodule commit that Git fetched", async () => {
  const run = gitWithSubmodules;
  const capable = await connectCapableClient();
  try {
    const { workspaceId, worktreePath, lib } = await createWorktreeWithSubmodule(capable);
    const expectNoWarnings = async () => {
      const inspected = await capable.inspectWorkspaceArchive([workspaceId]);
      expect(inspected.results).toMatchObject([{ error: null, warnings: [] }]);
    };
    await expectNoWarnings();

    // The pinned commit is no longer the last thing that was fetched.
    run(lib, "fetch", "origin");
    await expectNoWarnings();

    run(lib, "reflog", "expire", "--expire=now", "--all");
    await expectNoWarnings();

    // Git keeps the repositories of a removed submodule and of one it could not check out.
    run(worktreePath, "rm", "lib");
    run(worktreePath, "commit", "-m", "remove submodule");
    const empty = path.join(makeTempDir("archive-safety-empty-"), "repo");
    run(tmpdir(), "init", empty);
    expect(() => run(worktreePath, "submodule", "add", empty, "empty")).toThrow();
    rmSync(path.join(worktreePath, "empty"), { recursive: true });
    await expectNoWarnings();

    const archived = await capable.archiveWorkspace(workspaceId);
    expect(archived).toMatchObject({ error: null, archivedAt: expect.any(String) });
    expect(existsSync(worktreePath)).toBe(false);
  } finally {
    await capable.close();
  }
}, 60_000);

function addTagOnlyRelease(source: string, tag: string): string {
  const run = gitWithSubmodules;
  run(source, "checkout", "--detach", "main");
  run(source, "commit", "--allow-empty", "-m", `release ${tag}`);
  const commit = run(source, "rev-parse", "HEAD");
  run(source, "tag", tag);
  run(source, "checkout", "main");
  return commit;
}

async function createWorktreeWithTaggedReleaseSubmodule(client: DaemonClient) {
  const run = gitWithSubmodules;
  const repoDir = createGitRepo();
  const source = createGitRepo();
  addTagOnlyRelease(source, "v1");
  run(repoDir, "submodule", "add", source, "lib");
  run(repoDir, "commit", "-m", "add submodule");

  const created = await client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, branchName: "with-tagged-release" },
  });
  expect(created.error).toBeNull();
  const worktreePath = created.workspace!.workspaceDirectory;
  // Full clone (not --depth 1) so the submodule's HEAD reflog ends with `clone:` and fetches tags.
  run(worktreePath, "submodule", "update", "--init");
  const lib = path.join(worktreePath, "lib");
  expect(run(lib, "rev-parse", "--verify", "refs/tags/v1")).toBeTruthy();
  return {
    source,
    workspaceId: created.workspace!.id,
    worktreePath,
    lib,
  };
}

test("archive does not warn about a submodule's fetched tag-only remote releases", async () => {
  const run = gitWithSubmodules;
  const capable = await connectCapableClient();
  try {
    const { source, workspaceId, worktreePath, lib } =
      await createWorktreeWithTaggedReleaseSubmodule(capable);
    const expectNoWarnings = async () => {
      const inspected = await capable.inspectWorkspaceArchive([workspaceId]);
      expect(inspected.results).toMatchObject([{ error: null, warnings: [] }]);
    };
    await expectNoWarnings();

    // A later tag-only release fetched from the remote must not warn either.
    const v2 = addTagOnlyRelease(source, "v2");
    run(lib, "fetch", "--tags", "origin");
    expect(run(lib, "rev-parse", "--verify", "refs/tags/v2")).toBe(v2);
    await expectNoWarnings();

    const archived = await capable.archiveWorkspace(workspaceId);
    expect(archived).toMatchObject({ error: null, archivedAt: expect.any(String) });
    expect(existsSync(worktreePath)).toBe(false);
  } finally {
    await capable.close();
  }
}, 60_000);

test("archive warns about only the local commit when a submodule also has fetched tag-only releases", async () => {
  const run = gitWithSubmodules;
  const capable = await connectCapableClient();
  try {
    const { workspaceId, worktreePath, lib } =
      await createWorktreeWithTaggedReleaseSubmodule(capable);
    run(lib, "commit", "--allow-empty", "-m", "local work");
    run(lib, "tag", "local-tag");
    run(worktreePath, "commit", "-am", "use local commit");
    expect(run(worktreePath, "status", "--porcelain")).toBe("");

    const blocked = await capable.archiveWorkspace(workspaceId);
    expect(blocked.archivedAt).toBeNull();
    expect(blocked.warnings).toEqual([
      {
        code: "worktree.unpushed_submodule_commits",
        params: { count: 1 },
        message: "1 unpushed commit in a submodule will be deleted.",
      },
    ]);
    expect(existsSync(worktreePath)).toBe(true);
  } finally {
    await capable.close();
  }
}, 60_000);

test("archive keeps a worktree when Git cannot read a submodule", async () => {
  const capable = await connectCapableClient();
  try {
    const { workspaceId, worktreePath, libGitDir } = await createWorktreeWithSubmodule(capable);
    gitWithSubmodules(worktreePath, "submodule", "deinit", "lib");
    writeFileSync(path.join(libGitDir, "config"), "[broken\n");

    const blocked = await capable.archiveWorkspace(workspaceId);
    expect(blocked.archivedAt).toBeNull();
    expect(blocked.error).toBeTruthy();

    const legacy = await ctx.client.archiveWorkspace(workspaceId);
    expect(legacy.removedDirectory).toBe(false);
    expect(existsSync(libGitDir)).toBe(true);
  } finally {
    await capable.close();
  }
}, 60_000);

test("archive checks a repository that was added in place without .gitmodules", async () => {
  const repoDir = createGitRepo();
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
  const capable = await connectCapableClient();
  try {
    const created = await capable.createWorkspace({
      source: { kind: "worktree", cwd: repoDir, branchName: "with-embedded" },
    });
    const workspaceId = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;
    const embedded = path.join(worktreePath, "embedded");
    renameSync(createGitRepo(), embedded);
    run(worktreePath, "add", "embedded");
    run(worktreePath, "commit", "-m", "add embedded");

    const blocked = await capable.archiveWorkspace(workspaceId);
    expect(blocked).toMatchObject({
      archivedAt: null,
      warnings: [{ code: "worktree.unpushed_submodule_commits", params: { count: 1 } }],
    });

    rmSync(embedded, { recursive: true });
    mkdirSync(embedded);
    const archived = await capable.archiveWorkspace(workspaceId);
    expect(archived).toMatchObject({ error: null, archivedAt: expect.any(String) });
    expect(existsSync(worktreePath)).toBe(false);
  } finally {
    await capable.close();
  }
}, 60_000);

test("archive retains a nested worktree when Git cannot read its config", async () => {
  const capable = await connectCapableClient();
  try {
    const { workspaceId, nestedPath } = await createNestedWorktree(capable);
    const unsaved = path.join(nestedPath, "result.txt");
    writeFileSync(unsaved, "keep me\n");
    execFileSync("git", ["config", "extensions.worktreeConfig", "true"], { cwd: nestedPath });
    const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: nestedPath,
      encoding: "utf8",
    }).trim();
    writeFileSync(path.join(gitDir, "config.worktree"), "[broken\n");

    const blocked = await capable.archiveWorkspace(workspaceId);
    expect(blocked.archivedAt).toBeNull();
    expect(blocked.error).toContain("Git could not check");
    expect(readFileSync(unsaved, "utf8")).toBe("keep me\n");

    const legacy = await ctx.client.archiveWorkspace(workspaceId);
    expect(legacy.removedDirectory).toBe(false);
    expect(readFileSync(unsaved, "utf8")).toBe("keep me\n");
  } finally {
    await capable.close();
  }
}, 60_000);

test("archive removes a worktree whose nested worktree is clean", async () => {
  const capable = await connectCapableClient();
  try {
    const { workspaceId, worktreePath } = await createNestedWorktree(capable);
    const archived = await capable.archiveWorkspace(workspaceId);
    expect(archived).toMatchObject({ error: null, archivedAt: expect.any(String) });
    expect(existsSync(worktreePath)).toBe(false);
  } finally {
    await capable.close();
  }
}, 60_000);

test("dirty worktree non-forced archive blocks capable client with zero mutations, while legacy client keeps legacy behavior", async () => {
  const repoDir = createGitRepo();
  const capable = await connectCapableClient();
  try {
    expect(capable.getLastServerInfoMessage()?.features?.workspaceArchiveWarnings).toBe(true);

    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "dirty-e2e",
      action: "branch-off",
      refName: "main",
    });
    const workspaceId = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;
    const dirtyFile = path.join(worktreePath, "unsaved.txt");
    writeFileSync(dirtyFile, "do not lose\n");

    const terminal = await capable.createTerminal(worktreePath, "keep-term", undefined, {
      workspaceId,
    });
    expect(terminal.terminal?.id).toBeTruthy();

    // Capable client: non-forced archive is blocked with nothing changed.
    const blocked = await capable.archiveWorkspace(workspaceId);
    expect(blocked.archivedAt).toBeNull();
    expect(blocked.error).toBe("1 file has uncommitted changes that will be deleted.");
    expect(blocked.warnings).toEqual([
      {
        code: "worktree.uncommitted_changes",
        params: { files: 1, additions: 1, deletions: 0 },
        message: "1 file has uncommitted changes that will be deleted.",
      },
    ]);

    // Workspace is still active, terminal is still alive, file is untouched.
    const workspaces = await capable.fetchWorkspaces();
    expect(workspaces.entries.some((w) => w.id === workspaceId)).toBe(true);
    const terminals = await capable.listTerminals(worktreePath, undefined, { workspaceId });
    expect(terminals.terminals.some((t) => t.id === terminal.terminal!.id)).toBe(true);
    expect(readFileSync(dirtyFile, "utf8")).toBe("do not lose\n");

    // Legacy client (without workspace_archive_warnings capability): preserves legacy behavior.
    const legacyArchived = await ctx.client.archiveWorkspace(workspaceId);
    expect(legacyArchived.error).toBeNull();
    expect(legacyArchived.archivedAt).toBeTruthy();
    expect(legacyArchived.removedDirectory).toBe(false);
    expect(legacyArchived.directoryLeftBehind).toEqual({
      path: worktreePath,
      reason: "The worktree has uncommitted changes.",
    });
    expect(existsSync(dirtyFile)).toBe(true);
  } finally {
    await capable.close();
  }
}, 30_000);

test("a main checkout whose Git directory lives elsewhere is a local checkout, not a worktree (#13508)", async () => {
  const normalRepo = createGitRepo();
  const tempRoot = makeTempDir("archive-safety-separate-");
  const separateRepo = path.join(tempRoot, "repo");
  execFileSync(
    "git",
    [
      "init",
      "-b",
      "main",
      `--separate-git-dir=${path.join(tempRoot, "repo-gitdir")}`,
      separateRepo,
    ],
    { stdio: "pipe" },
  );
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: separateRepo,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], { cwd: separateRepo, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "initial"], {
    cwd: separateRepo,
    stdio: "pipe",
  });
  const capable = await connectCapableClient();
  try {
    // The app asks for the dirty-worktree archive confirmation only for workspaces of kind "worktree".
    const kinds: string[] = [];
    for (const repo of [normalRepo, separateRepo]) {
      const created = await capable.createWorkspace({ source: { kind: "directory", path: repo } });
      expect(created.error).toBeNull();
      kinds.push(created.workspace!.workspaceKind);
    }
    expect(kinds).toEqual(["local_checkout", "local_checkout"]);
  } finally {
    await capable.close();
  }
}, 30_000);

test("workspace.archive.inspect evaluates shared worktree disposal against the inspected set", async () => {
  const repoDir = createGitRepo();
  const capable = await connectCapableClient();
  try {
    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "shared-inspect",
      action: "branch-off",
      refName: "main",
    });
    const wsA = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;
    const second = await capable.createWorkspace({
      source: { kind: "directory", path: worktreePath },
    });
    const wsB = second.workspace!.id;
    writeFileSync(path.join(worktreePath, "draft.txt"), "hello\n");

    const one = await capable.inspectWorkspaceArchive([wsA]);
    expect(one.error).toBeNull();
    expect(one.results).toEqual([{ workspaceId: wsA, warnings: [], error: null }]);

    const both = await capable.inspectWorkspaceArchive([wsA, wsB]);
    expect(both.error).toBeNull();
    expect(both.results).toEqual([
      {
        workspaceId: wsA,
        warnings: [
          {
            code: "worktree.uncommitted_changes",
            params: { files: 1, additions: 1, deletions: 0 },
            message: "1 file has uncommitted changes that will be deleted.",
          },
        ],
        error: null,
      },
      {
        workspaceId: wsB,
        warnings: [
          {
            code: "worktree.uncommitted_changes",
            params: { files: 1, additions: 1, deletions: 0 },
            message: "1 file has uncommitted changes that will be deleted.",
          },
        ],
        error: null,
      },
    ]);
  } finally {
    await capable.close();
  }
}, 30_000);

test("failed WorktreeTeardownError surfaces in directoryLeftBehind (#8599)", async () => {
  const repoDir = createGitRepo();
  writeFileSync(
    path.join(repoDir, "paseo.json"),
    JSON.stringify({
      worktree: { teardown: ["node -e \"console.error('td-failed'); process.exit(1)\""] },
    }),
  );
  execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "failing teardown"], {
    cwd: repoDir,
    stdio: "pipe",
  });

  const capable = await connectCapableClient();
  try {
    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "teardown-surface",
      action: "branch-off",
      refName: "main",
    });
    const workspaceId = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;

    const archived = await capable.archiveWorkspace(workspaceId);
    expect(archived.error).toBeNull();
    expect(archived.archivedAt).toBeTruthy();
    expect(archived.removedDirectory).toBe(false);
    expect(archived.directoryLeftBehind).toEqual({
      path: worktreePath,
      reason: expect.stringContaining("td-failed"),
    });
    expect(existsSync(worktreePath)).toBe(true);
  } finally {
    await capable.close();
  }
}, 30_000);

test("CLI workspace archive and worktree archive exit 1 with *_ARCHIVE_BLOCKED and succeed with --force", async () => {
  const repoDir = createGitRepo();
  const capable = await connectCapableClient();
  try {
    const created1 = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "cli-ws-dirty",
      action: "branch-off",
      refName: "main",
    });
    const ws1 = created1.workspace!.id;
    const wt1 = created1.workspace!.workspaceDirectory;
    writeFileSync(path.join(wt1, "dirty.txt"), "keep\n");

    const blockedWs = await runCli(["workspace", "archive", ws1, "--json"], repoDir);
    expect(blockedWs.exitCode).toBe(1);
    const blockedWsJson = JSON.parse(blockedWs.stderr);
    expect(blockedWsJson.error.code).toBe("WORKSPACE_ARCHIVE_BLOCKED");
    expect(blockedWsJson.error.message).toContain(
      "Nothing was changed. Re-run with --force to archive anyway.",
    );
    expect(blockedWsJson.error.details).toEqual({
      workspaceId: ws1,
      warnings: [
        {
          code: "worktree.uncommitted_changes",
          params: { files: 1, additions: 1, deletions: 0 },
          message: "1 file has uncommitted changes that will be deleted.",
        },
      ],
    });
    expect(existsSync(wt1)).toBe(true);

    const forcedWs = await runCli(["workspace", "archive", ws1, "--force", "--json"], repoDir);
    expect(forcedWs.exitCode).toBe(0);
    expect(existsSync(wt1)).toBe(false);

    const created2 = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "cli-wt-dirty",
      action: "branch-off",
      refName: "main",
    });
    const wt2 = created2.workspace!.workspaceDirectory;
    writeFileSync(path.join(wt2, "dirty2.txt"), "keep2\n");

    const blockedWt = await runCli(["worktree", "archive", wt2, "--json"], repoDir);
    expect(blockedWt.exitCode).toBe(1);
    const blockedWtJson = JSON.parse(blockedWt.stderr);
    expect(blockedWtJson.error.code).toBe("WORKTREE_ARCHIVE_BLOCKED");
    expect(blockedWtJson.error.details.warnings).toHaveLength(1);
    expect(existsSync(wt2)).toBe(true);

    const forcedWt = await runCli(["worktree", "archive", wt2, "--force", "--json"], repoDir);
    expect(forcedWt.exitCode).toBe(0);
    expect(existsSync(wt2)).toBe(false);
  } finally {
    await capable.close();
  }
}, 60_000);

async function createProjectlessWorkspace(
  client: DaemonClient,
  title: string,
): Promise<{ workspaceId: string; directory: string }> {
  const created = await client.createWorkspace({ source: { kind: "managed_directory" }, title });
  return { workspaceId: created.workspace!.id, directory: created.workspace!.workspaceDirectory };
}

async function activeWorkspaceIds(client: DaemonClient): Promise<string[]> {
  return (await client.fetchWorkspaces()).entries.map((entry) => entry.id);
}

test("an empty projectless workspace archives silently, and Undo and Restore recreate its folder", async () => {
  const capable = await connectCapableClient();
  try {
    const { workspaceId, directory } = await createProjectlessWorkspace(capable, "Empty chat");
    expect(readdirSync(directory)).toEqual([]);

    const inspected = await capable.inspectWorkspaceArchive([workspaceId]);
    expect(inspected.results).toEqual([{ workspaceId, warnings: [], error: null }]);

    const archived = await capable.archiveWorkspace(workspaceId);
    expect(archived.error).toBeNull();
    expect(archived.warnings ?? []).toEqual([]);
    expect(archived.removedDirectory).toBe(true);
    expect(archived.directoryLeftBehind).toBeUndefined();
    expect(existsSync(directory)).toBe(false);
    expect(await activeWorkspaceIds(capable)).not.toContain(workspaceId);

    await capable.undoWorkspaceArchive(workspaceId);
    expect(existsSync(directory)).toBe(true);
    expect(readdirSync(directory)).toEqual([]);
    expect(await activeWorkspaceIds(capable)).toContain(workspaceId);

    await capable.archiveWorkspace(workspaceId);
    expect(existsSync(directory)).toBe(false);
    await expect(capable.inspectWorkspaceRecovery(workspaceId)).resolves.toMatchObject({
      kind: "recoverable",
      action: "recreate_directory",
    });
    await capable.restoreWorkspace(workspaceId);
    expect(readdirSync(directory)).toEqual([]);
    expect(await activeWorkspaceIds(capable)).toContain(workspaceId);
  } finally {
    await capable.close();
  }
}, 30_000);

test("a non-empty projectless workspace blocks until forced, then Restore recreates it empty", async () => {
  const capable = await connectCapableClient();
  try {
    const { workspaceId, directory } = await createProjectlessWorkspace(capable, "Has work");
    writeFileSync(path.join(directory, "notes.txt"), "do not lose\n");
    execFileSync("git", ["init", "-b", "main"], { cwd: directory, stdio: "pipe" });
    const message = "This workspace's folder contains 2 items that will be permanently deleted.";

    // The app asks first and only archives once the host has listed what it would delete.
    const inspected = await capable.inspectWorkspaceArchive([workspaceId]);
    expect(inspected.results).toEqual([
      {
        workspaceId,
        warnings: [{ code: "directory.not_empty", params: { entries: 2 }, message }],
        error: null,
      },
    ]);

    const blocked = await capable.archiveWorkspace(workspaceId);
    expect(blocked.archivedAt).toBeNull();
    expect(blocked.warnings).toEqual([
      { code: "directory.not_empty", params: { entries: 2 }, message },
    ]);
    expect(readFileSync(path.join(directory, "notes.txt"), "utf8")).toBe("do not lose\n");
    expect(await activeWorkspaceIds(capable)).toContain(workspaceId);

    const forced = await capable.archiveWorkspace(workspaceId, undefined, { force: true });
    expect(forced.error).toBeNull();
    expect(forced.removedDirectory).toBe(true);
    expect(existsSync(directory)).toBe(false);

    await capable.restoreWorkspace(workspaceId);
    expect(readdirSync(directory)).toEqual([]);
    expect(await activeWorkspaceIds(capable)).toContain(workspaceId);
  } finally {
    await capable.close();
  }
}, 30_000);

test("a client without workspace_archive_warnings never loses a non-empty projectless folder", async () => {
  const projectless = await connectCapableClient();
  try {
    const { workspaceId, directory } = await createProjectlessWorkspace(projectless, "Legacy");
    mkdirSync(path.join(directory, "src"));
    writeFileSync(path.join(directory, "src", "app.ts"), "keep\n");
    const legacy = new DaemonClient({
      url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
      capabilities: { [CLIENT_CAPS.projectlessWorkspaces]: true },
    });
    await legacy.connect();
    try {
      const archived = await legacy.archiveWorkspace(workspaceId);
      expect(archived.error).toBeNull();
      expect(archived.archivedAt).toBeTruthy();
      expect(archived.removedDirectory).toBe(false);
      expect(archived.directoryLeftBehind?.path).toBe(directory);
      expect(readFileSync(path.join(directory, "src", "app.ts"), "utf8")).toBe("keep\n");
    } finally {
      await legacy.close();
    }
  } finally {
    await projectless.close();
  }
}, 30_000);

test("project.remove.request disposes clean Paseo worktrees cleanly with zero stranded dirs", async () => {
  const repoDir = createGitRepo();
  const capable = await connectCapableClient();
  try {
    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "project-clean-dispose",
      action: "branch-off",
      refName: "main",
    });
    const projectId = created.workspace!.projectId!;
    const workspaceId = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;
    expect(existsSync(worktreePath)).toBe(true);

    const removed = await capable.removeProject(projectId);
    expect(removed.removedWorkspaceIds).toContain(workspaceId);
    expect(existsSync(worktreePath)).toBe(false);
    expect(existsSync(repoDir)).toBe(true);

    const projects = await capable.listProjects();
    expect(projects.projects.some((project) => project.projectId === projectId)).toBe(false);
  } finally {
    await capable.close();
  }
}, 30_000);

test("project.remove.request blocks on dirty worktree without mutating anything, and force disposes it", async () => {
  const repoDir = createGitRepo();
  const capable = await connectCapableClient();
  try {
    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "project-dirty-block",
      action: "branch-off",
      refName: "main",
    });
    const projectId = created.workspace!.projectId!;
    const workspaceId = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;
    const dirtyFile = path.join(worktreePath, "unsaved.txt");
    writeFileSync(dirtyFile, "keep me\n");

    const terminal = await capable.createTerminal(worktreePath, "proj-keep-term", undefined, {
      workspaceId,
    });
    expect(terminal.terminal?.id).toBeTruthy();

    await expect(capable.removeProject(projectId)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ProjectRemoveBlockedError);
      const blockedError = error as ProjectRemoveBlockedError;
      expect(blockedError.projectId).toBe(projectId);
      expect(blockedError.removedWorkspaceIds).toEqual([]);
      expect(blockedError.blocked).toEqual([
        {
          workspaceId,
          warnings: [
            {
              code: "worktree.uncommitted_changes",
              params: { files: 1, additions: 1, deletions: 0 },
              message: "1 file has uncommitted changes that will be deleted.",
            },
          ],
        },
      ]);
      return true;
    });

    // Nothing was mutated: project, workspace, terminal, and file all remain intact.
    expect((await capable.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(
      true,
    );
    expect(await activeWorkspaceIds(capable)).toContain(workspaceId);
    const terminals = await capable.listTerminals(worktreePath, undefined, { workspaceId });
    expect(terminals.terminals.some((t) => t.id === terminal.terminal!.id)).toBe(true);
    expect(readFileSync(dirtyFile, "utf8")).toBe("keep me\n");

    // Forced removal disposes the dirty worktree and removes the project.
    const forced = await capable.removeProject(projectId, { force: true });
    expect(forced.removedWorkspaceIds).toContain(workspaceId);
    expect(existsSync(worktreePath)).toBe(false);
    expect((await capable.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(
      false,
    );
  } finally {
    await capable.close();
  }
}, 30_000);

test("project.remove.request inspects two workspaces sharing one dirty worktree as a set and blocks", async () => {
  const repoDir = createGitRepo();
  const capable = await connectCapableClient();
  try {
    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "project-shared-dirty",
      action: "branch-off",
      refName: "main",
    });
    const projectId = created.workspace!.projectId!;
    const wsA = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;
    const second = await capable.createWorkspace({
      source: { kind: "directory", path: worktreePath, projectId },
    });
    const wsB = second.workspace!.id;
    expect(second.workspace!.projectId).toBe(projectId);
    writeFileSync(path.join(worktreePath, "shared.txt"), "unsaved\n");

    await expect(capable.removeProject(projectId)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(ProjectRemoveBlockedError);
      const blockedError = error as ProjectRemoveBlockedError;
      expect(blockedError.blocked.map((entry) => entry.workspaceId).sort()).toEqual(
        [wsA, wsB].sort(),
      );
      for (const entry of blockedError.blocked) {
        expect(entry.warnings).toEqual([
          {
            code: "worktree.uncommitted_changes",
            params: { files: 1, additions: 1, deletions: 0 },
            message: "1 file has uncommitted changes that will be deleted.",
          },
        ]);
      }
      return true;
    });

    // Neither workspace nor the project was mutated.
    expect((await capable.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(
      true,
    );
    const active = await activeWorkspaceIds(capable);
    expect(active).toContain(wsA);
    expect(active).toContain(wsB);
    expect(existsSync(path.join(worktreePath, "shared.txt"))).toBe(true);

    // Forced removal disposes the shared worktree cleanly.
    await capable.removeProject(projectId, { force: true });
    expect(existsSync(worktreePath)).toBe(false);
  } finally {
    await capable.close();
  }
}, 30_000);

test("project.remove.request from a legacy client without workspace_archive_warnings keeps legacy behavior", async () => {
  const repoDir = createGitRepo();
  const created = await ctx.client.createPaseoWorktree({
    cwd: repoDir,
    worktreeSlug: "project-legacy-remove",
    action: "branch-off",
    refName: "main",
  });
  const projectId = created.workspace!.projectId!;
  const workspaceId = created.workspace!.id;
  const worktreePath = created.workspace!.workspaceDirectory;
  writeFileSync(path.join(worktreePath, "legacy.txt"), "untouched\n");

  const removed = await ctx.client.removeProject(projectId);
  expect(removed.removedWorkspaceIds).toContain(workspaceId);
  expect((await ctx.client.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(
    false,
  );
  // Legacy behavior: records archived, worktree directory left untouched on disk.
  expect(existsSync(worktreePath)).toBe(true);
  expect(readFileSync(path.join(worktreePath, "legacy.txt"), "utf8")).toBe("untouched\n");
}, 30_000);

test("CLI project delete exits 1 with PROJECT_REMOVE_BLOCKED and succeeds with --force", async () => {
  const repoDir = createGitRepo();
  const capable = await connectCapableClient();
  try {
    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "cli-project-dirty",
      action: "branch-off",
      refName: "main",
    });
    const projectId = created.workspace!.projectId!;
    const workspaceId = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;
    writeFileSync(path.join(worktreePath, "dirty-project.txt"), "keep\n");

    const blocked = await runCli(["project", "delete", projectId, "--json"], repoDir);
    expect(blocked.exitCode).toBe(1);
    const blockedJson = JSON.parse(blocked.stderr);
    expect(blockedJson.error.code).toBe("PROJECT_REMOVE_BLOCKED");
    expect(blockedJson.error.message).toContain(
      "Nothing was changed. Re-run with --force to remove anyway.",
    );
    expect(blockedJson.error.details).toEqual({
      projectId,
      blocked: [
        {
          workspaceId,
          warnings: [
            {
              code: "worktree.uncommitted_changes",
              params: { files: 1, additions: 1, deletions: 0 },
              message: "1 file has uncommitted changes that will be deleted.",
            },
          ],
        },
      ],
    });
    expect(existsSync(worktreePath)).toBe(true);
    expect((await capable.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(
      true,
    );

    const forced = await runCli(["project", "delete", projectId, "--force", "--json"], repoDir);
    expect(forced.exitCode).toBe(0);
    expect(existsSync(worktreePath)).toBe(false);
    expect((await capable.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(
      false,
    );
  } finally {
    await capable.close();
  }
}, 60_000);

test("project.remove.request keeps the project when worktree disposal leaves a directory behind", async () => {
  const repoDir = createGitRepo();
  writeFileSync(
    path.join(repoDir, "paseo.json"),
    JSON.stringify({
      worktree: { teardown: ["node -e \"console.error('proj-td-failed'); process.exit(1)\""] },
    }),
  );
  execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "failing teardown"], {
    cwd: repoDir,
    stdio: "pipe",
  });

  const capable = await connectCapableClient();
  try {
    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "project-teardown-fail",
      action: "branch-off",
      refName: "main",
    });
    const projectId = created.workspace!.projectId!;
    const workspaceId = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;

    await expect(capable.removeProject(projectId)).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain(worktreePath);
      expect(message).toContain("proj-td-failed");
      return true;
    });

    // Project stays in projectRegistry so the archived workspace remains restorable.
    expect((await capable.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(
      true,
    );
    expect(existsSync(worktreePath)).toBe(true);
    await expect(capable.inspectWorkspaceRecovery(workspaceId)).resolves.toMatchObject({
      kind: "recoverable",
    });
  } finally {
    await capable.close();
  }
}, 30_000);

test("project.remove.request neither warns nor disposes a worktree shared with an active workspace outside the project", async () => {
  const repoDir = createGitRepo();
  const capable = await connectCapableClient();
  try {
    const created = await capable.createPaseoWorktree({
      cwd: repoDir,
      worktreeSlug: "project-shared-outside",
      action: "branch-off",
      refName: "main",
    });
    const projectId = created.workspace!.projectId!;
    const wsInside = created.workspace!.id;
    const worktreePath = created.workspace!.workspaceDirectory;

    // A second workspace pointing at the same worktree under a different project.
    const outside = await capable.createWorkspace({
      source: { kind: "directory", path: worktreePath },
    });
    const wsOutside = outside.workspace!.id;
    expect(outside.workspace!.projectId).not.toBe(projectId);

    const dirtyFile = path.join(worktreePath, "shared-outside.txt");
    writeFileSync(dirtyFile, "still referenced outside project\n");

    const removed = await capable.removeProject(projectId);
    expect(removed.removedWorkspaceIds).toEqual([wsInside]);
    expect((await capable.listProjects()).projects.some((p) => p.projectId === projectId)).toBe(
      false,
    );
    expect(await activeWorkspaceIds(capable)).toContain(wsOutside);
    expect(existsSync(worktreePath)).toBe(true);
    expect(readFileSync(dirtyFile, "utf8")).toBe("still referenced outside project\n");
  } finally {
    await capable.close();
  }
}, 30_000);
