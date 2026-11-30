import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPaseoApi } from "@getpaseo/client";
import { afterEach, beforeEach, expect, test } from "vitest";

import { getFullAccessConfig } from "./daemon-e2e/agent-configs.js";
import { expandTilde } from "../utils/path.js";
import { createWorktree } from "../utils/worktree.js";
import { readPaseoWorktreeMetadata } from "../utils/worktree-metadata.js";
import {
  createDaemonTestContext,
  DaemonClient,
  type DaemonTestContext,
} from "./test-utils/index.js";

// Model B archive is scoped to a single workspace RECORD (by workspaceId), not
// to a directory on disk. A directory can back multiple workspaces, so archiving
// one must never tear down a sibling's agents/terminals, and must never delete a
// directory another workspace still references. On-disk worktree removal is
// gated on scope, the last active reference, ownership, and checkout cleanliness.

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
  const tempRoot = makeTempDir("workspace-archive-repo-");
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

async function runCli(args: string[], cwd: string): Promise<string> {
  const result = await promisify(execFile)(
    process.execPath,
    [
      "--conditions=source",
      "--import",
      import.meta.resolve("tsx"),
      fileURLToPath(new URL("../../../cli/src/index.ts", import.meta.url)),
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
      timeout: 20000,
    },
  );
  return result.stdout;
}

async function listCliWorktrees(cwd: string): Promise<unknown> {
  return JSON.parse(await runCli(["worktree", "ls", "--json"], cwd), (key, value: unknown) =>
    key === "cwd" && typeof value === "string" ? expandTilde(value) : value,
  );
}

async function createLocalWorkspace(cwd: string, title: string): Promise<string> {
  const result = await ctx.client.createWorkspace({
    source: { kind: "directory", path: cwd },
    title,
  });
  if (!result.workspace) {
    throw new Error(result.error ?? "Failed to create local workspace");
  }
  return result.workspace.id;
}

async function activeWorkspaceIds(): Promise<Set<string>> {
  const workspaces = await ctx.client.fetchWorkspaces();
  return new Set(workspaces.entries.map((entry) => entry.id));
}

async function activeAgentIds(): Promise<Set<string>> {
  const agents = await ctx.client.fetchAgents();
  return new Set(agents.entries.map((entry) => entry.agent.id));
}

async function archivedAgentIds(): Promise<Set<string>> {
  const agents = await ctx.client.fetchAgents({ filter: { includeArchived: true } });
  return new Set(
    agents.entries
      .filter((entry) => entry.agent.archivedAt !== null && entry.agent.archivedAt !== undefined)
      .map((entry) => entry.agent.id),
  );
}

async function terminalIdsForWorkspace(cwd: string, workspaceId: string): Promise<Set<string>> {
  const listed = await ctx.client.listTerminals(cwd, undefined, { workspaceId });
  return new Set(listed.terminals.map((terminal) => terminal.id));
}

function collectWorkspaceRemovals(client: DaemonClient): {
  workspaceIds: string[];
  stop: () => void;
} {
  const workspaceIds: string[] = [];
  const stop = client.on("workspace_update", (message) => {
    if (message.payload.kind === "remove") {
      workspaceIds.push(message.payload.id);
    }
  });
  return { workspaceIds, stop };
}

function collectWorkspaceTitles(client: DaemonClient): {
  workspaces: Array<{ id: string; name: string; title: string | null }>;
  stop: () => void;
} {
  const workspaces: Array<{ id: string; name: string; title: string | null }> = [];
  const stop = client.on("workspace_update", (message) => {
    if (message.payload.kind === "upsert") {
      const { id, name, title } = message.payload.workspace;
      workspaces.push({ id, name, title });
    }
  });
  return { workspaces, stop };
}

test("record-only archive keeps the linked worktree and returns the same receipt after restart", async () => {
  const homeRoot = makeTempDir("workspace-archive-restart-");
  const staticDir = makeTempDir("workspace-archive-static-");
  await ctx.cleanup();
  ctx = await createDaemonTestContext({ paseoHomeRoot: homeRoot, staticDir, cleanup: false });

  const { workspaceId, worktreePath: cwd } = await createWorktreeWithTeardown("preserved", {
    teardown: "node -e \"require('fs').writeFileSync('teardown-ran', 'ran')\"",
  });
  const gitMarker = path.join(cwd, ".git");
  const markerContents = readFileSync(gitMarker, "utf8");
  const markerInode = statSync(gitMarker).ino;
  const originalDirectory = statSync(cwd);

  const agent = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd,
    workspaceId,
    initialPrompt: "Say done.",
  });
  const terminal = await ctx.client.createTerminal(cwd, "Workspace terminal", undefined, {
    workspaceId,
  });
  expect(terminal.terminal?.id).toBeTruthy();

  const requestId = "preserve-worktree";
  const terminalId = terminal.terminal?.id;
  const workspaces = createPaseoApi(ctx.client).workspaces;
  const removals = collectWorkspaceRemovals(ctx.client);
  await ctx.client.fetchWorkspaces({ subscribe: {} });
  expect(await workspaces.getArchiveRecordReceipt(workspaceId, requestId)).toMatchObject({
    workspaceId,
    archiveRequestId: requestId,
    archivedAt: null,
    error: expect.any(String),
  });
  expect(await activeWorkspaceIds()).toContain(workspaceId);
  expect(await activeAgentIds()).toContain(agent.id);
  expect(await terminalIdsForWorkspace(cwd, workspaceId)).toContain(terminalId);
  expect(removals.workspaceIds).toEqual([]);
  removals.stop();

  const receipt = await ctx.client.archiveWorkspaceRecord(workspaceId, requestId);
  expect(receipt).toEqual({
    requestId,
    workspaceId,
    archivedAt: expect.any(String),
    error: null,
    removedDirectory: false,
  });
  expect(await activeWorkspaceIds()).not.toContain(workspaceId);
  expect(await archivedAgentIds()).toContain(agent.id);
  expect(await terminalIdsForWorkspace(cwd, workspaceId)).toEqual(new Set());
  expect(existsSync(path.join(cwd, "teardown-ran"))).toBe(false);
  expect(readFileSync(gitMarker, "utf8")).toBe(markerContents);
  expect(statSync(gitMarker).ino).toBe(markerInode);
  expect(statSync(cwd).ino).toBe(originalDirectory.ino);

  await ctx.cleanup();
  ctx = await createDaemonTestContext({ paseoHomeRoot: homeRoot, staticDir, cleanup: false });
  const restartedWorkspaces = createPaseoApi(ctx.client).workspaces;
  const restartedRemovals = collectWorkspaceRemovals(ctx.client);
  await ctx.client.fetchWorkspaces({ subscribe: {} });
  expect(await restartedWorkspaces.getArchiveRecordReceipt(workspaceId, requestId)).toEqual({
    requestId: expect.any(String),
    workspaceId,
    archiveRequestId: requestId,
    archivedAt: receipt.archivedAt,
    error: null,
    removedDirectory: false,
  });
  expect(
    await restartedWorkspaces.getArchiveRecordReceipt(workspaceId, "wrong-request"),
  ).toMatchObject({
    workspaceId,
    archiveRequestId: "wrong-request",
    archivedAt: null,
    error: expect.any(String),
  });
  expect(await activeWorkspaceIds()).not.toContain(workspaceId);
  expect(restartedRemovals.workspaceIds).toEqual([]);
  restartedRemovals.stop();

  expect(await ctx.client.archiveWorkspaceRecord(workspaceId, requestId)).toEqual(receipt);
  const unrelated = await ctx.client.archiveWorkspaceRecord(workspaceId, "unrelated-request");
  expect(unrelated.archivedAt).toBeNull();
  expect(unrelated.error).toBeTruthy();
  expect(existsSync(path.join(cwd, "teardown-ran"))).toBe(false);
  expect(readFileSync(gitMarker, "utf8")).toBe(markerContents);
  expect(statSync(gitMarker).ino).toBe(markerInode);
  expect(statSync(cwd).ino).toBe(originalDirectory.ino);
});

test("archiving one of two workspaces sharing a cwd spares the sibling and the directory", async () => {
  const cwd = makeTempDir("workspace-archive-shared-cwd-");

  const workspaceA = await createLocalWorkspace(cwd, "workspace-a");
  const workspaceB = await createLocalWorkspace(cwd, "workspace-b");
  expect(workspaceA).not.toBe(workspaceB);

  const agentA = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd,
    workspaceId: workspaceA,
    title: "A agent",
    initialPrompt: "Say done.",
  });
  const agentB = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd,
    workspaceId: workspaceB,
    title: "B agent",
    initialPrompt: "Say done.",
  });
  expect(agentA.workspaceId).toBe(workspaceA);
  expect(agentB.workspaceId).toBe(workspaceB);

  const terminalA = await ctx.client.createTerminal(cwd, "A terminal", undefined, {
    workspaceId: workspaceA,
  });
  const terminalB = await ctx.client.createTerminal(cwd, "B terminal", undefined, {
    workspaceId: workspaceB,
  });
  const terminalAId = terminalA.terminal?.id;
  const terminalBId = terminalB.terminal?.id;
  if (!terminalAId || !terminalBId) {
    throw new Error("Expected both terminals to be created");
  }

  // Both workspaces, both agents, and both terminals exist before the archive.
  expect(await activeWorkspaceIds()).toContain(workspaceA);
  expect(await activeWorkspaceIds()).toContain(workspaceB);
  expect(await activeAgentIds()).toContain(agentA.id);
  expect(await activeAgentIds()).toContain(agentB.id);
  expect(await terminalIdsForWorkspace(cwd, workspaceA)).toContain(terminalAId);
  expect(await terminalIdsForWorkspace(cwd, workspaceB)).toContain(terminalBId);

  // Archive workspace A by its workspaceId. Because two workspaces share the cwd,
  // teardown must be scoped to A's workspaceId, not the directory.
  const archive = await ctx.client.archiveWorkspace(workspaceA);
  expect(archive.error).toBe(null);

  await expect
    .poll(async () => (await activeWorkspaceIds()).has(workspaceA), {
      timeout: 10000,
      interval: 100,
    })
    .toBe(false);

  // A's record is gone; B's survives.
  const remainingWorkspaces = await activeWorkspaceIds();
  expect(remainingWorkspaces.has(workspaceA)).toBe(false);
  expect(remainingWorkspaces.has(workspaceB)).toBe(true);

  // A's agent is archived; B's agent stays active.
  expect((await activeAgentIds()).has(agentA.id)).toBe(false);
  expect(await archivedAgentIds()).toContain(agentA.id);
  expect((await activeAgentIds()).has(agentB.id)).toBe(true);

  // A's terminal is killed; B's terminal survives.
  expect((await terminalIdsForWorkspace(cwd, workspaceA)).has(terminalAId)).toBe(false);
  expect((await terminalIdsForWorkspace(cwd, workspaceB)).has(terminalBId)).toBe(true);

  // The shared directory is never deleted — a sibling still references it.
  expect(existsSync(cwd)).toBe(true);

  await ctx.client.killTerminal(terminalBId);
}, 60000);

test("archiving a workspace removes it from every subscribed client", async () => {
  const cwd = makeTempDir("workspace-archive-global-");
  const workspaceId = await createLocalWorkspace(cwd, "shared workspace");
  const observer = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    reconnect: { enabled: false },
  });

  await observer.connect();
  const initiatingClientRemovals = collectWorkspaceRemovals(ctx.client);
  const removals = collectWorkspaceRemovals(observer);

  try {
    await ctx.client.fetchWorkspaces({ subscribe: {} });
    await observer.fetchWorkspaces({ subscribe: {} });

    const archive = await ctx.client.archiveWorkspace(workspaceId);
    await observer.ping({ requestId: "archive-observer-barrier" });

    expect(archive.error).toBe(null);
    expect(initiatingClientRemovals.workspaceIds).toEqual([workspaceId]);
    expect(removals.workspaceIds).toEqual([workspaceId]);
  } finally {
    initiatingClientRemovals.stop();
    removals.stop();
    await observer.close();
  }
});

test("renaming a workspace updates every subscribed client", async () => {
  const cwd = makeTempDir("workspace-rename-global-");
  const workspaceId = await createLocalWorkspace(cwd, "shared workspace");
  const observer = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    reconnect: { enabled: false },
  });

  await observer.connect();
  const titles = collectWorkspaceTitles(observer);

  try {
    await observer.fetchWorkspaces({ subscribe: {} });

    const renamed = await ctx.client.setWorkspaceTitle(workspaceId, "Renamed workspace");
    await observer.ping({ requestId: "rename-observer-barrier" });

    expect(renamed).toEqual({ title: "Renamed workspace" });
    expect(titles.workspaces).toEqual([
      { id: workspaceId, name: "Renamed workspace", title: "Renamed workspace" },
    ]);
  } finally {
    titles.stop();
    await observer.close();
  }
});

test("a local checkout rejects a base change without creating worktree metadata", async () => {
  const repo = createGitRepo();
  const id = await createLocalWorkspace(repo, "Local");
  await expect(
    ctx.client.setWorkspaceBaseBranch({ workspaceId: id, baseRef: "refs/heads/main" }),
  ).rejects.toThrow("not a Paseo worktree");
  expect(await readPaseoWorktreeMetadata(repo)).toBeNull();
});

test("changing a worktree base refreshes its diff and persists across restart", async () => {
  const repo = createGitRepo();
  execFileSync("git", ["checkout", "-b", "release"], { cwd: repo });
  writeFileSync(path.join(repo, "release.txt"), "release\n");
  execFileSync("git", ["add", "release.txt"], { cwd: repo });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "release"], { cwd: repo });
  const created = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repo, worktreeSlug: "base-refresh", baseBranch: "main" },
  });
  const workspace = created.workspace;
  if (!workspace) throw new Error(created.error ?? "Failed to create workspace");
  const cwd = workspace.workspaceDirectory;
  execFileSync("git", ["merge", "--ff-only", "release"], { cwd });
  expect(
    (await ctx.client.getCheckoutDiff(cwd, { mode: "base" })).files.map((file) => file.path),
  ).toContain("release.txt");
  await ctx.client.setWorkspaceBaseBranch({
    workspaceId: workspace.id,
    baseRef: "refs/heads/release",
  });
  expect(
    (await ctx.client.getCheckoutDiff(cwd, { mode: "base" })).files.map((file) => file.path),
  ).not.toContain("release.txt");
  await expect(
    ctx.client.setWorkspaceBaseBranch({ workspaceId: workspace.id, baseRef: "refs/heads/missing" }),
  ).rejects.toThrow("Base branch not found");
  execFileSync("git", ["update-ref", "refs/remotes/origin/vanished", "release"], { cwd });
  await ctx.client.setWorkspaceBaseBranch({
    workspaceId: workspace.id,
    baseRef: "refs/remotes/origin/vanished",
  });
  execFileSync("git", ["update-ref", "-d", "refs/remotes/origin/vanished"], { cwd });
  await ctx.client.setWorkspaceBaseBranch({
    workspaceId: workspace.id,
    baseRef: "refs/heads/main",
  });
  expect(
    (await ctx.client.getCheckoutDiff(cwd, { mode: "base" })).files.map((file) => file.path),
  ).toContain("release.txt");
  await ctx.client.setWorkspaceBaseBranch({
    workspaceId: workspace.id,
    baseRef: "refs/heads/release",
  });
  const previous = ctx;
  const paseoHomeRoot = path.dirname(previous.daemon.paseoHome);
  await previous.client.close();
  await previous.daemon.daemon.stop();
  tempRoots.push(previous.daemon.staticDir);
  ctx = await createDaemonTestContext({ paseoHomeRoot });
  expect((await ctx.client.getCheckoutStatus(cwd)).baseRefExact).toBe("refs/heads/release");
}, 30_000);

test("a managed workspace restores its changed base after archival removes the checkout", async () => {
  const repo = createGitRepo();
  execFileSync("git", ["branch", "release"], { cwd: repo });
  const created = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repo, worktreeSlug: "changed-base", baseBranch: "main" },
  });
  const workspace = created.workspace;
  if (!workspace) throw new Error(created.error ?? "Failed to create workspace");
  await ctx.client.setWorkspaceBaseBranch({
    workspaceId: workspace.id,
    baseRef: "refs/heads/release",
  });
  const joinedId = await createLocalWorkspace(
    workspace.workspaceDirectory,
    "Joined after changing base",
  );
  expect((await ctx.client.archiveWorkspace(workspace.id)).error).toBe(null);
  expect(existsSync(workspace.workspaceDirectory)).toBe(true);
  expect((await ctx.client.archiveWorkspace(joinedId)).error).toBe(null);
  expect(existsSync(workspace.workspaceDirectory)).toBe(false);
  await ctx.client.restoreWorkspace(joinedId);
  expect((await readPaseoWorktreeMetadata(workspace.workspaceDirectory))?.baseRef).toBe(
    "refs/heads/release",
  );
  expect((await ctx.client.getCheckoutStatus(workspace.workspaceDirectory)).baseRefExact).toBe(
    "refs/heads/release",
  );
});

test("an archived workspace keeps its base when a later workspace reuses its path", async () => {
  const repo = createGitRepo();
  execFileSync("git", ["branch", "release"], { cwd: repo });
  const source = { kind: "worktree", cwd: repo, worktreeSlug: "reused-path", baseBranch: "main" };
  const first = (await ctx.client.createWorkspace({ source })).workspace;
  if (!first) throw new Error("Failed to create first workspace");
  expect((await ctx.client.archiveWorkspace(first.id)).error).toBe(null);
  expect(existsSync(first.workspaceDirectory)).toBe(false);
  const second = (await ctx.client.createWorkspace({ source })).workspace;
  if (!second) throw new Error("Failed to create second workspace");
  expect(second.workspaceDirectory).toBe(first.workspaceDirectory);
  await ctx.client.setWorkspaceBaseBranch({
    workspaceId: second.id,
    baseRef: "refs/heads/release",
  });
  expect((await ctx.client.archiveWorkspace(second.id)).error).toBe(null);
  await ctx.client.restoreWorkspace(first.id);
  expect((await readPaseoWorktreeMetadata(first.workspaceDirectory))?.baseRef).toBe(
    "refs/heads/main",
  );
});

test.each([
  { command: "workspace", mode: "default", force: false },
  { command: "workspace", mode: "forced", force: true },
  { command: "worktree", mode: "default", force: false },
  { command: "worktree", mode: "forced", force: true },
])("$command archive handles a late untracked file in $mode mode", async ({ command, force }) => {
  const repoDir = createGitRepo();
  const sibling = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, baseBranch: "main", worktreeSlug: "control" },
  });
  if (!sibling.workspace) throw new Error(sibling.error ?? "Failed to create control worktree");

  const created = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, baseBranch: "main", worktreeSlug: "late-file" },
  });
  const workspace = created.workspace;
  if (!workspace) throw new Error(created.error ?? "Failed to create worktree workspace");

  const cwd = workspace.workspaceDirectory;
  const status = () =>
    execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd }).toString();
  expect(status()).toBe("");
  const lateFile = path.join(cwd, "late-untracked.txt");
  writeFileSync(lateFile, "disposable fixture\n");
  expect(status()).toBe("?? late-untracked.txt\n");

  const target = command === "workspace" ? workspace.id : path.basename(cwd);
  const archived = JSON.parse(
    await runCli([command, "archive", target, "--json", ...(force ? ["--force"] : [])], repoDir),
  );
  expect(archived.status).toBe("archived");
  expect(await activeWorkspaceIds()).not.toContain(workspace.id);
  expect(await activeWorkspaceIds()).toContain(sibling.workspace.id);
  expect(existsSync(sibling.workspace.workspaceDirectory)).toBe(true);
  expect(existsSync(lateFile)).toBe(!force);
  expect(archived.removedDirectory).toBe(force);
  if (!force) {
    expect(readFileSync(lateFile, "utf8")).toBe("disposable fixture\n");
    expect(archived.directoryLeftBehind).toEqual({
      path: cwd,
      reason: "The worktree has uncommitted changes.",
    });
  }
});

test("worktree archive by absolute path keeps an orphaned directory until forced", async () => {
  const repoDir = createGitRepo();
  const { workspace, error } = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, baseBranch: "main", worktreeSlug: "orphaned" },
  });
  if (!workspace) throw new Error(error ?? "Failed to create worktree workspace");

  const cwd = workspace.workspaceDirectory;
  const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], { cwd })
    .toString()
    .trim();
  rmSync(gitDir, { recursive: true, force: true });

  const archive = ["worktree", "archive", cwd, "--json"];
  expect(JSON.parse(await runCli(archive, repoDir))).toMatchObject({
    status: "archived",
    removedDirectory: false,
    directoryLeftBehind: {
      path: cwd,
      reason: "Git could not check the worktree for uncommitted changes.",
    },
  });
  expect(await activeWorkspaceIds()).not.toContain(workspace.id);
  expect(existsSync(cwd)).toBe(true);

  expect(JSON.parse(await runCli([...archive, "--force"], repoDir))).toMatchObject({
    status: "archived",
    removedDirectory: true,
  });
  expect(existsSync(cwd)).toBe(false);
});

test.each(["worktree", "workspace"] as const)(
  "%s archive immediately removes the deleted worktree from a warm CLI listing",
  async (command) => {
    const repoDir = createGitRepo();
    const created = await ctx.client.createWorkspace({
      source: {
        kind: "worktree",
        cwd: repoDir,
        worktreeSlug: "cached-worktree",
        baseBranch: "main",
      },
    });
    const workspace = created.workspace;
    if (!workspace?.workspaceDirectory) {
      throw new Error(created.error ?? "Failed to create worktree workspace");
    }
    const worktreePath = workspace.workspaceDirectory;
    const name = path.basename(worktreePath);
    const before = await listCliWorktrees(repoDir);
    expect(before).toEqual([expect.objectContaining({ name, cwd: worktreePath })]);

    await runCli(
      [command, "archive", command === "worktree" ? name : workspace.id, "--json"],
      repoDir,
    );
    expect(existsSync(worktreePath)).toBe(false);
    expect(
      execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repoDir }).toString(),
    ).not.toContain(worktreePath);
    const after = await listCliWorktrees(repoDir);
    console.log(
      `${command} archive: warm listing=${JSON.stringify(before)}\nimmediate listing=${JSON.stringify(after)}`,
    );
    expect(after).toEqual([]);
  },
  60000,
);

test("archiving an unregistered worktree in a bare repo clears the main checkout listing", async () => {
  const sourceRepo = createGitRepo();
  const repoRoot = makeTempDir("workspace-archive-bare-");
  const bareRepo = path.join(repoRoot, "repo.git");
  const mainCheckout = path.join(repoRoot, "main");
  execFileSync("git", ["clone", "--bare", sourceRepo, bareRepo], { stdio: "pipe" });
  execFileSync("git", ["worktree", "add", mainCheckout, "main"], {
    cwd: bareRepo,
    stdio: "pipe",
  });
  const { worktreePath } = await createWorktree({
    cwd: mainCheckout,
    source: { kind: "branch-off", baseBranch: "main", branchName: "cached-bare-worktree" },
    worktreeSlug: "cached-bare-worktree",

    paseoHome: ctx.daemon.paseoHome,
  });
  expect(await activeWorkspaceIds()).toEqual(new Set());
  const name = path.basename(worktreePath);
  const before = await listCliWorktrees(mainCheckout);
  expect(before).toEqual([expect.objectContaining({ name, cwd: worktreePath })]);

  await runCli(["worktree", "archive", name, "--json"], mainCheckout);
  expect(existsSync(worktreePath)).toBe(false);
  expect(
    execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: mainCheckout }).toString(),
  ).not.toContain(worktreePath);
  const after = await listCliWorktrees(mainCheckout);
  console.log(
    `bare repo archive: warm listing=${JSON.stringify(before)}\nimmediate listing=${JSON.stringify(after)}`,
  );
  expect(after).toEqual([]);
}, 60000);

test("archiving the last reference to a worktree removes it from disk regardless of the disk flag", async () => {
  const repoDir = createGitRepo();

  const keepResult = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, worktreeSlug: "keep-on-disk", baseBranch: "main" },
  });
  const keepWorkspace = keepResult.workspace;
  if (!keepWorkspace?.workspaceDirectory) {
    throw new Error(keepResult.error ?? "Failed to create worktree workspace");
  }
  const keepDir = keepWorkspace.workspaceDirectory;
  expect(existsSync(keepDir)).toBe(true);

  // Last reference, deleteWorktreeFromDisk omitted (defaults ignored) → dir removed.
  const keepArchive = await ctx.client.archivePaseoWorktree({ worktreePath: keepDir });
  expect(keepArchive.success).toBe(true);
  await expect
    .poll(async () => (await activeWorkspaceIds()).has(keepWorkspace.id), {
      timeout: 10000,
      interval: 100,
    })
    .toBe(false);
  await expect.poll(() => existsSync(keepDir), { timeout: 10000, interval: 100 }).toBe(false);

  const deleteResult = await ctx.client.createWorkspace({
    source: {
      kind: "worktree",
      cwd: repoDir,
      worktreeSlug: "delete-from-disk",
      baseBranch: "main",
    },
  });
  const deleteWorkspace = deleteResult.workspace;
  if (!deleteWorkspace?.workspaceDirectory) {
    throw new Error(deleteResult.error ?? "Failed to create worktree workspace");
  }
  const deleteDir = deleteWorkspace.workspaceDirectory;
  expect(existsSync(deleteDir)).toBe(true);

  // Last reference on a fresh worktree still removes the directory without any
  // caller-supplied disk-deletion flag.
  const deleteArchive = await ctx.client.archivePaseoWorktree({ worktreePath: deleteDir });
  expect(deleteArchive.success).toBe(true);
  await expect
    .poll(async () => (await activeWorkspaceIds()).has(deleteWorkspace.id), {
      timeout: 10000,
      interval: 100,
    })
    .toBe(false);
  await expect.poll(() => existsSync(deleteDir), { timeout: 10000, interval: 100 }).toBe(false);
}, 60000);

test.skipIf(process.platform === "win32")(
  "archiving a worktree is repeatable while background setup is still writing into it",
  async () => {
    const repoDir = createGitRepo();
    const setupStartedPath = path.join(repoDir, "setup-started");
    const stopSetupPath = path.join(repoDir, "stop-setup");
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          setup: [
            `node -e "const fs=require('fs'),path=require('path');const source=process.env.PASEO_SOURCE_CHECKOUT_PATH;const worktree=process.env.PASEO_WORKTREE_PATH;const target=path.join(worktree,'node_modules/react-native-svg/lib/typescript');fs.writeFileSync(path.join(source,'setup-started'),'started');while(!fs.existsSync(path.join(source,'stop-setup'))){try{fs.mkdirSync(target,{recursive:true});fs.writeFileSync(path.join(target,'active'),String(Date.now()))}catch{}}"`,
          ],
        },
      }),
    );
    execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-m", "add active worktree setup"],
      { cwd: repoDir, stdio: "pipe" },
    );

    const result = await ctx.client.createWorkspace({
      source: {
        kind: "worktree",
        cwd: repoDir,
        worktreeSlug: "archive-during-setup",
        baseBranch: "main",
      },
    });
    const workspace = result.workspace;
    if (!workspace?.workspaceDirectory) {
      throw new Error(result.error ?? "Failed to create worktree workspace");
    }

    try {
      await expect.poll(() => existsSync(setupStartedPath), { timeout: 10000 }).toBe(true);

      const archive = await ctx.client.archiveWorkspace(workspace.id);
      const retry = await ctx.client.archiveWorkspace(workspace.id);

      for (const response of [archive, retry]) {
        expect(response).toMatchObject({
          error: null,
          removedDirectory: false,
          directoryLeftBehind: { path: workspace.workspaceDirectory },
        });
      }
      expect((await activeWorkspaceIds()).has(workspace.id)).toBe(false);
      expect(existsSync(workspace.workspaceDirectory)).toBe(true);
    } finally {
      writeFileSync(stopSetupPath, "stop\n");
    }
  },
  60000,
);

async function createWorktreeWithTeardown(
  slug: string,
  worktreeConfig: { teardown: string; teardownTimeoutMs?: number },
): Promise<{ workspaceId: string; worktreePath: string }> {
  const repoDir = createGitRepo();
  writeFileSync(path.join(repoDir, "paseo.json"), JSON.stringify({ worktree: worktreeConfig }));
  execFileSync("git", ["add", "paseo.json"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "add teardown"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  const result = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, worktreeSlug: slug, baseBranch: "main" },
  });
  const workspace = result.workspace;
  if (!workspace?.workspaceDirectory) {
    throw new Error(result.error ?? "Failed to create worktree workspace");
  }
  return { workspaceId: workspace.id, worktreePath: workspace.workspaceDirectory };
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test.skipIf(process.platform === "win32")(
  "a paseo.json teardown that never exits is stopped and the archive answers",
  async () => {
    const pidFile = path.join(makeTempDir("hanging-teardown-"), "sleep.pid");
    const { workspaceId, worktreePath } = await createWorktreeWithTeardown("hanging-teardown", {
      teardown: `sleep 600 & echo $! > ${JSON.stringify(pidFile)}; wait`,
      teardownTimeoutMs: 2000,
    });

    try {
      const archive = await ctx.client.archiveWorkspace(workspaceId);

      expect({
        error: archive.error,
        workspaceActive: (await activeWorkspaceIds()).has(workspaceId),
        worktreeOnDisk: existsSync(worktreePath),
      }).toEqual({ error: null, workspaceActive: false, worktreeOnDisk: true });
      const sleepPid = Number(readFileSync(pidFile, "utf8").trim());
      await expect.poll(() => isProcessRunning(sleepPid), { timeout: 5000 }).toBe(false);
    } finally {
      if (existsSync(pidFile)) {
        const sleepPid = Number(readFileSync(pidFile, "utf8").trim());
        if (isProcessRunning(sleepPid)) process.kill(sleepPid, "SIGKILL");
      }
    }
  },
  30000,
);

test.skipIf(process.platform === "win32")(
  "a paseo.json teardown that prints more than 1 MiB still removes the worktree",
  async () => {
    const { workspaceId, worktreePath } = await createWorktreeWithTeardown("chatty-teardown", {
      teardown: `node -e "process.stdout.write('x'.repeat(2 * 1024 * 1024))"`,
    });

    const archive = await ctx.client.archiveWorkspace(workspaceId);

    expect({
      error: archive.error,
      workspaceActive: (await activeWorkspaceIds()).has(workspaceId),
      worktreeOnDisk: existsSync(worktreePath),
    }).toEqual({ error: null, workspaceActive: false, worktreeOnDisk: false });
  },
  60000,
);

test.skipIf(process.platform === "win32")(
  "a teardown that handles SIGTERM and exits zero still leaves the worktree",
  async () => {
    const { workspaceId, worktreePath } = await createWorktreeWithTeardown("teardown-trap", {
      teardown: `trap 'exit 0' TERM; sleep 5 & wait`,
      teardownTimeoutMs: 2000,
    });

    const archive = await ctx.client.archiveWorkspace(workspaceId);

    expect({
      error: archive.error,
      workspaceActive: (await activeWorkspaceIds()).has(workspaceId),
      worktreeOnDisk: existsSync(worktreePath),
    }).toEqual({ error: null, workspaceActive: false, worktreeOnDisk: true });
  },
  15000,
);

test.skipIf(process.platform === "win32")(
  "the archive answers when an exited teardown shell's child holds its output open",
  async () => {
    const pidFile = path.join(makeTempDir("teardown-open-output-"), "sleep.pid");
    const { workspaceId, worktreePath } = await createWorktreeWithTeardown("teardown-open-output", {
      teardown: `sleep 12 & echo $! > ${JSON.stringify(pidFile)}`,
      teardownTimeoutMs: 2000,
    });

    try {
      const archive = await ctx.client.archiveWorkspace(workspaceId);

      expect({
        error: archive.error,
        workspaceActive: (await activeWorkspaceIds()).has(workspaceId),
        worktreeOnDisk: existsSync(worktreePath),
      }).toEqual({ error: null, workspaceActive: false, worktreeOnDisk: true });
    } finally {
      if (existsSync(pidFile)) {
        const sleepPid = Number(readFileSync(pidFile, "utf8").trim());
        if (isProcessRunning(sleepPid)) process.kill(sleepPid, "SIGKILL");
      }
    }
  },
  10000,
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "repeating archive removes a residual worktree for an already-archived workspace",
  async () => {
    const repoDir = createGitRepo();
    const result = await ctx.client.createWorkspace({
      source: {
        kind: "worktree",
        cwd: repoDir,
        worktreeSlug: "self-heal-archive",
        baseBranch: "main",
      },
    });
    const workspace = result.workspace;
    if (!workspace?.workspaceDirectory) {
      throw new Error(result.error ?? "Failed to create worktree workspace");
    }

    const directory = workspace.workspaceDirectory;
    const originalMode = statSync(directory).mode & 0o777;
    // Deny removal of entries such as .git until the second archive request.
    chmodSync(directory, originalMode & ~0o222);
    try {
      const firstArchive = await ctx.client.archiveWorkspace(workspace.id);

      expect(firstArchive.error).toBeNull();
      expect((await activeWorkspaceIds()).has(workspace.id)).toBe(false);
      expect(existsSync(directory)).toBe(true);
    } finally {
      if (existsSync(directory)) chmodSync(directory, originalMode);
    }

    const retry = await ctx.client.archiveWorkspace(workspace.id, undefined, { force: true });

    expect(retry.error).toBeNull();
    expect(existsSync(directory)).toBe(false);
  },
  60000,
);

test("worktree archive targets the explicit workspaceId when a directory backs multiple workspaces", async () => {
  const repoDir = createGitRepo();

  const worktreeResult = await ctx.client.createWorkspace({
    source: {
      kind: "worktree",
      cwd: repoDir,
      worktreeSlug: "targeted-worktree",
      baseBranch: "main",
    },
  });
  const worktreeWorkspace = worktreeResult.workspace;
  if (!worktreeWorkspace?.workspaceDirectory) {
    throw new Error(worktreeResult.error ?? "Failed to create worktree workspace");
  }
  const worktreeDir = worktreeWorkspace.workspaceDirectory;

  // A local workspace records the SAME directory as its cwd. Resolving the
  // archive target by cwd alone is ambiguous; the explicit workspaceId must win.
  const localWorkspaceId = await createLocalWorkspace(worktreeDir, "local-sibling");
  expect(localWorkspaceId).not.toBe(worktreeWorkspace.id);

  const archive = await ctx.client.archivePaseoWorktree({
    worktreePath: worktreeDir,
    workspaceId: localWorkspaceId,
  });
  expect(archive.success).toBe(true);

  // Exactly the targeted workspace is archived; the worktree-backed sibling stays.
  await expect
    .poll(async () => (await activeWorkspaceIds()).has(localWorkspaceId), {
      timeout: 10000,
      interval: 100,
    })
    .toBe(false);
  const remaining = await activeWorkspaceIds();
  expect(remaining.has(localWorkspaceId)).toBe(false);
  expect(remaining.has(worktreeWorkspace.id)).toBe(true);
  expect(existsSync(worktreeDir)).toBe(true);

  await ctx.client.archivePaseoWorktree({
    worktreePath: worktreeDir,
    workspaceId: worktreeWorkspace.id,
  });
}, 60000);

test("keeps the worktree on disk when a sibling workspace still references it", async () => {
  const repoDir = createGitRepo();

  const worktreeResult = await ctx.client.createWorkspace({
    source: {
      kind: "worktree",
      cwd: repoDir,
      worktreeSlug: "shared-worktree",
      baseBranch: "main",
    },
  });
  const worktreeWorkspace = worktreeResult.workspace;
  if (!worktreeWorkspace?.workspaceDirectory) {
    throw new Error(worktreeResult.error ?? "Failed to create worktree workspace");
  }
  const worktreeDir = worktreeWorkspace.workspaceDirectory;
  expect(existsSync(worktreeDir)).toBe(true);

  // A second workspace records the SAME worktree directory as its cwd.
  const siblingWorkspaceId = await createLocalWorkspace(worktreeDir, "sibling");
  expect(siblingWorkspaceId).not.toBe(worktreeWorkspace.id);

  // Archive the worktree-backed workspace. It is NOT the last reference, so the
  // directory must survive regardless of the legacy disk flag.
  const archive = await ctx.client.archivePaseoWorktree({
    worktreePath: worktreeDir,
  });
  expect(archive.success).toBe(true);

  await expect
    .poll(async () => (await activeWorkspaceIds()).has(worktreeWorkspace.id), {
      timeout: 10000,
      interval: 100,
    })
    .toBe(false);

  const remaining = await activeWorkspaceIds();
  expect(remaining.has(worktreeWorkspace.id)).toBe(false);
  expect(remaining.has(siblingWorkspaceId)).toBe(true);
  expect(existsSync(worktreeDir)).toBe(true);
}, 60000);
