import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";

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
    capabilities: { [CLIENT_CAPS.workspaceArchiveWarnings]: true },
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
