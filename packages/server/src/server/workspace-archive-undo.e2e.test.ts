import { DaemonClient } from "./test-utils/daemon-client.js";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  renameSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { getFullAccessConfig } from "./daemon-e2e/agent-configs.js";
import { createDaemonTestContext, type DaemonTestContext } from "./test-utils/index.js";

// Undo of a workspace archive, end to end through a real daemon. The archive is parked inside a
// worktree teardown command that waits on a file, so the undo lands at a known point.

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

interface GatedRepo {
  repoDir: string;
  teardownStartedPath: string;
  releaseTeardown: () => void;
}

function git(repoDir: string, args: string[]): void {
  execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
}

/** A repo whose worktree teardown parks until released. */
function createRepoWithGatedTeardown(): GatedRepo {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "workspace-archive-undo-"));
  tempRoots.push(tempRoot);
  const repoDir = path.join(tempRoot, "repo");
  const teardownStartedPath = path.join(tempRoot, "teardown-started");
  const releasePath = path.join(tempRoot, "release-teardown");
  execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "pipe" });
  git(repoDir, ["config", "user.email", "test@getpaseo.local"]);
  git(repoDir, ["config", "user.name", "Paseo Test"]);
  const teardown = `node -e "const fs=require('fs');fs.writeFileSync('${teardownStartedPath}','started');const timer=setInterval(()=>{if(fs.existsSync('${releasePath}'))clearInterval(timer)},20)"`;
  writeFileSync(
    path.join(repoDir, "paseo.json"),
    JSON.stringify({ worktree: { teardown: [teardown] } }),
  );
  git(repoDir, ["add", "paseo.json"]);
  git(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "gated teardown"]);
  return {
    repoDir,
    teardownStartedPath,
    releaseTeardown: () => writeFileSync(releasePath, "release\n"),
  };
}

async function createWorktreeWorkspaceWithAgent(repoDir: string, slug: string) {
  const result = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, worktreeSlug: slug, baseBranch: "main" },
  });
  const workspace = result.workspace;
  if (!workspace?.workspaceDirectory) {
    throw new Error(result.error ?? "Failed to create worktree workspace");
  }
  const agent = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd: workspace.workspaceDirectory,
    workspaceId: workspace.id,
    title: "Undo agent",
  });
  return { workspaceId: workspace.id, directory: workspace.workspaceDirectory, agentId: agent.id };
}

async function isWorkspaceActive(workspaceId: string): Promise<boolean> {
  const workspaces = await ctx.client.fetchWorkspaces();
  return workspaces.entries.some((entry) => entry.id === workspaceId);
}

async function isAgentArchived(agentId: string): Promise<boolean> {
  const agents = await ctx.client.fetchAgents({ filter: { includeArchived: true } });
  const entry = agents.entries.find((candidate) => candidate.agent.id === agentId);
  if (!entry) throw new Error(`Agent ${agentId} is missing`);
  return entry.agent.archivedAt !== null && entry.agent.archivedAt !== undefined;
}

test("reimporting the sole workspace-archived agent leaves a separately archived agent archived", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "workspace-archive-import-"));
  tempRoots.push(cwd);
  const opened = await ctx.client.openProject(cwd);
  if (!opened.workspace) throw new Error(opened.error ?? "Workspace was not opened");
  const workspaceId = opened.workspace.id;
  const config = { ...getFullAccessConfig("codex"), cwd, workspaceId };
  const selected = await ctx.client.createAgent({ ...config, title: "Import this agent" });
  const separate = await ctx.client.createAgent({ ...config, title: "Keep archived" });
  const storage = ctx.daemon.daemon.agentStorage;
  const sessionId = (await storage.get(selected.id))?.persistence?.sessionId;
  if (!sessionId) throw new Error("Selected agent has no provider session");

  const separateArchive = new Date(Date.now() - 1000).toISOString();
  await ctx.daemon.daemon.agentManager.archiveAgent(separate.id, separateArchive);
  const archive = await ctx.client.archiveWorkspace(workspaceId);
  if (!archive.archivedAt || archive.error) {
    throw new Error(archive.error ?? "Workspace was not archived");
  }
  expect(Date.parse(archive.archivedAt) - Date.parse(separateArchive)).toBeLessThan(60_000);
  expect((await storage.get(selected.id))?.archivedAt).toBe(archive.archivedAt);
  expect((await storage.get(separate.id))?.archivedAt).toBe(separateArchive);

  const imported = await ctx.client.importAgent({
    providerId: "codex",
    providerHandleId: sessionId,
    cwd,
  });

  expect(imported.id).toBe(selected.id);
  expect(imported.workspaceId).toBe(workspaceId);
  expect(await isWorkspaceActive(workspaceId)).toBe(true);
  expect(await isAgentArchived(selected.id)).toBe(false);
  expect((await storage.get(separate.id))?.archivedAt).toBe(separateArchive);
});

test("workspace write failure during archived reimport rolls back the agent and allows retry", async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "workspace-archive-write-fail-"));
  tempRoots.push(cwd);
  const opened = await ctx.client.openProject(cwd);
  if (!opened.workspace) throw new Error(opened.error ?? "Workspace was not opened");
  const workspaceId = opened.workspace.id;
  const selected = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd,
    workspaceId,
    title: "Reimport agent",
  });
  const storage = ctx.daemon.daemon.agentStorage;
  const sessionId = (await storage.get(selected.id))?.persistence?.sessionId;
  if (!sessionId) throw new Error("Selected agent has no provider session");

  const archive = await ctx.client.archiveWorkspace(workspaceId);
  if (!archive.archivedAt || archive.error) {
    throw new Error(archive.error ?? "Workspace was not archived");
  }
  expect((await storage.get(selected.id))?.archivedAt).toBe(archive.archivedAt);

  const workspacesFile = path.join(
    ctx.daemon.daemon.config.paseoHome,
    "projects",
    "workspaces.json",
  );
  const savedWorkspacesJson = readFileSync(workspacesFile, "utf8");
  rmSync(workspacesFile, { force: true });
  mkdirSync(workspacesFile);
  writeFileSync(path.join(workspacesFile, "blocker"), "block-rename\n");

  try {
    await expect(
      ctx.client.importAgent({
        providerId: "codex",
        providerHandleId: sessionId,
        cwd,
      }),
    ).rejects.toThrow();

    expect(await isWorkspaceActive(workspaceId)).toBe(false);
    expect(await isAgentArchived(selected.id)).toBe(true);
    expect((await storage.get(selected.id))?.archivedAt).toBe(archive.archivedAt);
    expect(ctx.daemon.daemon.agentManager.getAgent(selected.id)).toBeNull();
  } finally {
    rmSync(workspacesFile, { recursive: true, force: true });
    writeFileSync(workspacesFile, savedWorkspacesJson);
  }

  const retried = await ctx.client.importAgent({
    providerId: "codex",
    providerHandleId: sessionId,
    cwd,
  });
  expect(retried.id).toBe(selected.id);
  expect(retried.workspaceId).toBe(workspaceId);
  expect(await isWorkspaceActive(workspaceId)).toBe(true);
  expect(await isAgentArchived(selected.id)).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "an undo while teardown runs cancels the archive before the worktree is deleted",
  async () => {
    const repo = createRepoWithGatedTeardown();
    const { workspaceId, directory, agentId } = await createWorktreeWorkspaceWithAgent(
      repo.repoDir,
      "undo-during-teardown",
    );

    try {
      const archive = ctx.client.archiveWorkspace(workspaceId);
      await expect.poll(() => existsSync(repo.teardownStartedPath), { timeout: 15000 }).toBe(true);
      const undo = ctx.client.undoWorkspaceArchive(workspaceId);
      repo.releaseTeardown();

      const [archiveResponse] = await Promise.all([archive, undo]);

      expect({
        canceled: archiveResponse.canceled,
        archivedAt: archiveResponse.archivedAt,
        workspaceActive: await isWorkspaceActive(workspaceId),
        directoryExists: existsSync(directory),
        agentArchived: await isAgentArchived(agentId),
      }).toEqual({
        canceled: true,
        archivedAt: null,
        workspaceActive: true,
        directoryExists: true,
        agentArchived: false,
      });
    } finally {
      repo.releaseTeardown();
    }
  },
  60000,
);

test.skipIf(process.platform === "win32")(
  "an undo during a teardown that never exits returns once the deadline stops it",
  async () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), "workspace-archive-undo-hang-"));
    tempRoots.push(tempRoot);
    const repoDir = path.join(tempRoot, "repo");
    const pidFile = path.join(tempRoot, "sleep.pid");
    execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "pipe" });
    git(repoDir, ["config", "user.email", "test@getpaseo.local"]);
    git(repoDir, ["config", "user.name", "Paseo Test"]);
    writeFileSync(
      path.join(repoDir, "paseo.json"),
      JSON.stringify({
        worktree: {
          teardown: `sleep 600 & echo $! > ${JSON.stringify(pidFile)}; wait`,
          teardownTimeoutMs: 2000,
        },
      }),
    );
    git(repoDir, ["add", "paseo.json"]);
    git(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "hanging teardown"]);
    const { workspaceId, directory, agentId } = await createWorktreeWorkspaceWithAgent(
      repoDir,
      "undo-during-hanging-teardown",
    );
    try {
      const archive = ctx.client.archiveWorkspace(workspaceId);
      await expect.poll(() => existsSync(pidFile), { timeout: 15000 }).toBe(true);
      await Promise.all([archive, ctx.client.undoWorkspaceArchive(workspaceId)]);

      expect({
        workspaceActive: await isWorkspaceActive(workspaceId),
        directoryExists: existsSync(directory),
        agentArchived: await isAgentArchived(agentId),
      }).toEqual({ workspaceActive: true, directoryExists: true, agentArchived: false });
    } finally {
      if (existsSync(pidFile)) {
        const sleepPid = Number(readFileSync(pidFile, "utf8").trim());
        try {
          process.kill(sleepPid, "SIGKILL");
        } catch {
          // Already stopped by the teardown deadline.
        }
      }
    }
  },
  30000,
);

test.skipIf(process.platform === "win32")(
  "an undo after the archive finished recreates the worktree and its agents",
  async () => {
    const repo = createRepoWithGatedTeardown();
    repo.releaseTeardown();
    const { workspaceId, directory, agentId } = await createWorktreeWorkspaceWithAgent(
      repo.repoDir,
      "undo-after-archive",
    );

    const archived = await ctx.client.archiveWorkspace(workspaceId);
    expect(archived.error).toBeNull();
    expect(existsSync(directory)).toBe(false);
    expect(await isAgentArchived(agentId)).toBe(true);

    await ctx.client.undoWorkspaceArchive(workspaceId);

    expect({
      workspaceActive: await isWorkspaceActive(workspaceId),
      directoryExists: existsSync(directory),
      agentArchived: await isAgentArchived(agentId),
    }).toEqual({ workspaceActive: true, directoryExists: true, agentArchived: false });
  },
  60000,
);

test.skipIf(process.platform === "win32").each([
  ["branch", "restore"],
  ["branch", "undo"],
  ["detached", "restore"],
  ["detached", "undo"],
] as const)(
  "%s checkout survives archive and %s",
  async (checkout, action) => {
    const repo = createRepoWithGatedTeardown();
    repo.releaseTeardown();
    const { workspaceId, directory } = await createWorktreeWorkspaceWithAgent(
      repo.repoDir,
      `keep-${checkout}-${action}`,
    );
    if (checkout === "detached") git(directory, ["switch", "--detach"]);
    writeFileSync(path.join(directory, "change.txt"), `${checkout}\n`);
    git(directory, ["add", "change.txt"]);
    git(directory, ["-c", "commit.gpgsign=false", "commit", "-m", "workspace commit"]);
    const readHead = (args: string[]) =>
      execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
    const commit = readHead(["rev-parse", "HEAD"]);
    const branch = readHead(["rev-parse", "--abbrev-ref", "HEAD"]);
    expect((await ctx.client.archiveWorkspace(workspaceId)).error).toBeNull();
    expect(existsSync(directory)).toBe(false);
    git(repo.repoDir, ["reflog", "expire", "--expire=now", "--all"]);
    git(repo.repoDir, ["gc", "--prune=now"]);
    if (action === "undo") await ctx.client.undoWorkspaceArchive(workspaceId);
    else await ctx.client.restoreWorkspace(workspaceId);
    expect(readHead(["rev-parse", "HEAD"])).toBe(commit);
    expect(readHead(["rev-parse", "--abbrev-ref", "HEAD"])).toBe(branch);
  },
  60000,
);

test.skipIf(process.platform === "win32")(
  "archive, undo, archive leaves the workspace archived",
  async () => {
    const repo = createRepoWithGatedTeardown();
    const { workspaceId, directory, agentId } = await createWorktreeWorkspaceWithAgent(
      repo.repoDir,
      "archive-undo-archive",
    );

    try {
      const first = ctx.client.archiveWorkspace(workspaceId);
      await expect.poll(() => existsSync(repo.teardownStartedPath), { timeout: 15000 }).toBe(true);
      const undo = ctx.client.undoWorkspaceArchive(workspaceId);
      const second = ctx.client.archiveWorkspace(workspaceId);
      repo.releaseTeardown();

      const [firstResponse, , secondResponse] = await Promise.all([first, undo, second]);

      expect({
        firstCanceled: firstResponse.canceled,
        secondError: secondResponse.error,
        secondCanceled: secondResponse.canceled ?? false,
        workspaceActive: await isWorkspaceActive(workspaceId),
        directoryExists: existsSync(directory),
        agentArchived: await isAgentArchived(agentId),
      }).toEqual({
        firstCanceled: true,
        secondError: null,
        secondCanceled: false,
        workspaceActive: false,
        directoryExists: false,
        agentArchived: true,
      });
    } finally {
      repo.releaseTeardown();
    }
  },
  60000,
);

test.skipIf(process.platform === "win32")(
  "an undo sent right behind its archive leaves the workspace active",
  async () => {
    const repo = createRepoWithGatedTeardown();
    repo.releaseTeardown();
    const { workspaceId, directory, agentId } = await createWorktreeWorkspaceWithAgent(
      repo.repoDir,
      "archive-then-undo-same-tick",
    );

    const [archiveResponse] = await Promise.all([
      ctx.client.archiveWorkspace(workspaceId),
      ctx.client.undoWorkspaceArchive(workspaceId),
    ]);

    expect({
      archiveCanceled: archiveResponse.canceled ?? false,
      workspaceActive: await isWorkspaceActive(workspaceId),
      directoryExists: existsSync(directory),
      agentArchived: await isAgentArchived(agentId),
    }).toEqual({
      archiveCanceled: true,
      workspaceActive: true,
      directoryExists: true,
      agentArchived: false,
    });
  },
  60000,
);

test.skipIf(process.platform === "win32")(
  "the undo response arrives after the client has seen its agents restored",
  async () => {
    const repo = createRepoWithGatedTeardown();
    repo.releaseTeardown();
    const { workspaceId, agentId } = await createWorktreeWorkspaceWithAgent(
      repo.repoDir,
      "undo-update-order",
    );
    await ctx.client.fetchAgents({ subscribe: {} });
    // An archived agent leaves a default subscription; a restored one comes back as active.
    let seenState: "active" | "archived" | "removed" = "active";
    const stop = ctx.client.on("agent_update", (message) => {
      if (message.payload.kind === "remove" && message.payload.agentId === agentId) {
        seenState = "removed";
      }
      if (message.payload.kind === "upsert" && message.payload.agent.id === agentId) {
        seenState = message.payload.agent.archivedAt ? "archived" : "active";
      }
    });

    try {
      await ctx.client.archiveWorkspace(workspaceId);
      await expect.poll(() => seenState, { timeout: 15000 }).not.toBe("active");

      await ctx.client.undoWorkspaceArchive(workspaceId);

      // An app holds its agent tabs open until this response; an agent it still sees as
      // archived at that point gets its tab closed.
      expect(seenState).toBe("active");
    } finally {
      stop();
    }
  },
  60000,
);

test("an undo on a workspace that was never archived leaves it as it was", async () => {
  const repo = createRepoWithGatedTeardown();
  repo.releaseTeardown();
  const { workspaceId, directory, agentId } = await createWorktreeWorkspaceWithAgent(
    repo.repoDir,
    "undo-without-archive",
  );

  await ctx.client.undoWorkspaceArchive(workspaceId);

  expect({
    workspaceActive: await isWorkspaceActive(workspaceId),
    directoryExists: existsSync(directory),
    agentArchived: await isAgentArchived(agentId),
  }).toEqual({ workspaceActive: true, directoryExists: true, agentArchived: false });
}, 60000);

test.each(["restore", "undo", "reopen", "refresh", "legacy"] as const)(
  "%s after a daemon restart returns the archive's agents and leaves earlier closed agents archived",
  async (route) => {
    const artifacts = path.resolve(import.meta.dirname, "../../../../.artifacts");
    mkdirSync(artifacts, { recursive: true });
    const tempRoot = mkdtempSync(path.join(artifacts, "archive-restart-"));
    tempRoots.push(tempRoot);
    const repoDir = path.join(tempRoot, "repo");
    git(tempRoot, ["init", "-b", "main", repoDir]);
    git(repoDir, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    await ctx.cleanup();
    ctx = await createDaemonTestContext({
      paseoHomeRoot: path.join(tempRoot, "home"),
      cleanup: false,
    });
    const created = await ctx.client.createWorkspace({
      source: { kind: "directory", path: repoDir },
    });
    const workspaceId = created.workspace!.id;
    const agents = [];
    for (const title of ["A", "B", "C"]) {
      agents.push(
        await ctx.client.createAgent({
          ...getFullAccessConfig("codex"),
          cwd: repoDir,
          workspaceId,
          title,
        }),
      );
    }
    const [a, b, c] = agents;
    if (!a || !b || !c) throw new Error("Expected three agents");
    await ctx.daemon.daemon.agentManager.archiveAgent(c.id, "2020-01-01T00:00:00.000Z");
    const archive = await ctx.client.archiveWorkspace(workspaceId);
    if (route === "legacy") {
      const stamp = new Date(Date.parse(archive.archivedAt!) - 1000).toISOString();
      await ctx.daemon.daemon.agentManager.archiveSnapshot(a.id, stamp);
      await ctx.daemon.daemon.agentManager.archiveSnapshot(b.id, stamp);
    }
    await ctx.cleanup();
    ctx = await createDaemonTestContext({
      paseoHomeRoot: path.join(tempRoot, "home"),
      cleanup: false,
    });
    expect(await isAgentArchived(a.id)).toBe(true);
    if (route === "restore" || route === "legacy") await ctx.client.restoreWorkspace(workspaceId);
    if (route === "undo") await ctx.client.undoWorkspaceArchive(workspaceId);
    if (route === "reopen") await ctx.client.openProject(repoDir);
    if (route === "refresh") {
      const legacy = new DaemonClient({
        url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
        appVersion: "0.1.104",
      });
      await legacy.connect();
      try {
        await legacy.refreshAgent(a.id);
      } finally {
        await legacy.close();
      }
    }
    expect(await isWorkspaceActive(workspaceId)).toBe(true);
    expect(await isAgentArchived(a.id)).toBe(false);
    expect(await isAgentArchived(b.id)).toBe(false);
    expect(await isAgentArchived(c.id)).toBe(true);
  },
  60000,
);

test.skipIf(process.platform === "win32")(
  "a failed worktree restore leaves every agent archived until retry succeeds",
  async () => {
    const repo = createRepoWithGatedTeardown();
    repo.releaseTeardown();
    const { workspaceId, agentId } = await createWorktreeWorkspaceWithAgent(
      repo.repoDir,
      "restore-retry",
    );
    await ctx.client.archiveWorkspace(workspaceId);
    const displaced = repo.repoDir + "-unavailable";
    renameSync(repo.repoDir, displaced);
    try {
      await expect(ctx.client.restoreWorkspace(workspaceId)).rejects.toThrow("source repository");
      expect(await isWorkspaceActive(workspaceId)).toBe(false);
      expect(await isAgentArchived(agentId)).toBe(true);
    } finally {
      renameSync(displaced, repo.repoDir);
    }
    await ctx.client.restoreWorkspace(workspaceId);
    expect(await isWorkspaceActive(workspaceId)).toBe(true);
    expect(await isAgentArchived(agentId)).toBe(false);
  },
  60000,
);

test("restoring an archived workspace and project delivers all agent upserts before workspace upsert without removals", async () => {
  const tempRoot = mkdtempSync(path.join(tmpdir(), "paseo-atomic-restore-"));
  const repoDir = path.join(tempRoot, "multi-agent-atomic-restore");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ],
    { cwd: repoDir },
  );
  const created = await ctx.client.createWorkspace({
    source: { kind: "directory", path: repoDir },
  });
  const workspaceId = created.workspace!.id;
  const a = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd: repoDir,
    workspaceId,
    title: "Agent A",
  });
  const b = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd: repoDir,
    workspaceId,
    title: "Agent B",
  });
  const c = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd: repoDir,
    workspaceId,
    title: "Agent C (pre-archived)",
  });
  await ctx.daemon.daemon.agentManager.archiveAgent(c.id, "2020-01-01T00:00:00.000Z");
  await ctx.client.archiveWorkspace(workspaceId);

  // Subscribe a fresh observer client (simulating reload/second client) to both directories.
  const observer = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
  });
  await observer.connect();
  const events: string[] = [];
  const unsubAgent = observer.on("agent_update", (msg) => {
    if (msg.type !== "agent_update") return;
    const p = msg.payload;
    if (p.kind === "remove") {
      events.push(`agent:remove:${p.agentId}`);
    } else {
      events.push(`agent:upsert:${p.agent.id}:${p.agent.archivedAt ?? "null"}`);
    }
  });
  const unsubWorkspace = observer.on("workspace_update", (msg) => {
    if (msg.type !== "workspace_update") return;
    const p = msg.payload;
    if (p.kind === "upsert" && p.workspace.id === workspaceId) {
      events.push(`workspace:upsert:${p.workspace.id}`);
    }
  });
  try {
    await observer.fetchAgents({ subscribe: {} });
    await observer.fetchWorkspaces({ subscribe: {} });
    events.length = 0;

    await ctx.client.restoreWorkspace(workspaceId);
    // Wait for observer to receive the workspace upsert.
    await vi.waitFor(() => {
      expect(events).toContain(`workspace:upsert:${workspaceId}`);
    });

    const aIdx = events.indexOf(`agent:upsert:${a.id}:null`);
    const bIdx = events.indexOf(`agent:upsert:${b.id}:null`);
    const wsIdx = events.indexOf(`workspace:upsert:${workspaceId}`);
    expect(aIdx).toBeGreaterThanOrEqual(0);
    expect(bIdx).toBeGreaterThanOrEqual(0);
    expect(wsIdx).toBeGreaterThan(aIdx);
    expect(wsIdx).toBeGreaterThan(bIdx);
    expect(events.filter((e) => e.startsWith("agent:remove:"))).toEqual([]);
    expect(await isAgentArchived(c.id)).toBe(true);
  } finally {
    unsubAgent();
    unsubWorkspace();
    await observer.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}, 60000);

test.skipIf(process.platform === "win32")(
  "undoing an in-flight archive restores only workspace-archived agents before publishing workspace upsert",
  async () => {
    const repo = createRepoWithGatedTeardown();
    const { workspaceId, directory, agentId } = await createWorktreeWorkspaceWithAgent(
      repo.repoDir,
      "undo-restoring-stamp",
    );
    const secondActive = await ctx.client.createAgent({
      ...getFullAccessConfig("codex"),
      cwd: directory,
      workspaceId,
      title: "Second active",
    });
    const preArchived = await ctx.client.createAgent({
      ...getFullAccessConfig("codex"),
      cwd: directory,
      workspaceId,
      title: "Pre-archived",
    });
    await ctx.daemon.daemon.agentManager.archiveAgent(preArchived.id, "2020-01-01T00:00:00.000Z");

    const observer = new DaemonClient({
      url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    });
    await observer.connect();
    const events: string[] = [];
    const unsubAgent = observer.on("agent_update", (msg) => {
      if (msg.type !== "agent_update") return;
      const p = msg.payload;
      events.push(
        p.kind === "remove"
          ? `agent:remove:${p.agentId}`
          : `agent:upsert:${p.agent.id}:${p.agent.archivedAt ?? "null"}`,
      );
    });
    const unsubWorkspace = observer.on("workspace_update", (msg) => {
      if (msg.type !== "workspace_update") return;
      const p = msg.payload;
      if (p.kind === "upsert" && p.workspace.id === workspaceId) {
        events.push(`workspace:upsert:${p.workspace.id}`);
      }
    });
    let archivePromise: Promise<unknown> | null = null;
    try {
      await observer.fetchAgents({ subscribe: {} });
      await observer.fetchWorkspaces({ subscribe: {} });
      archivePromise = ctx.client.archiveWorkspace(workspaceId);
      await expect.poll(() => existsSync(repo.teardownStartedPath), { timeout: 15000 }).toBe(true);

      const agentSnapshot = await ctx.client.fetchAgent(agentId);
      const workspaceArchiveStamp = agentSnapshot?.agent?.archivedAt ?? null;
      expect(workspaceArchiveStamp).not.toBeNull();
      expect(workspaceArchiveStamp).not.toBe("2020-01-01T00:00:00.000Z");

      events.length = 0;
      const undoPromise = ctx.client.undoWorkspaceArchive(workspaceId);
      repo.releaseTeardown();
      await Promise.all([archivePromise, undoPromise]);

      await vi.waitFor(() => {
        expect(events).toContain(`workspace:upsert:${workspaceId}`);
      });

      const agent1UpsertIdx = events.indexOf(`agent:upsert:${agentId}:null`);
      const agent2UpsertIdx = events.indexOf(`agent:upsert:${secondActive.id}:null`);
      const wsUpsertIdx = events.indexOf(`workspace:upsert:${workspaceId}`);
      expect(agent1UpsertIdx).toBeGreaterThanOrEqual(0);
      expect(agent2UpsertIdx).toBeGreaterThanOrEqual(0);
      expect(wsUpsertIdx).toBeGreaterThan(Math.max(agent1UpsertIdx, agent2UpsertIdx));
      expect(events.filter((e) => e.includes(preArchived.id))).toEqual([]);
      expect(await isAgentArchived(agentId)).toBe(false);
      expect(await isAgentArchived(secondActive.id)).toBe(false);
      expect(await isAgentArchived(preArchived.id)).toBe(true);
    } finally {
      repo.releaseTeardown();
      await archivePromise?.catch(() => undefined);
      unsubAgent();
      unsubWorkspace();
      await observer.close();
    }
  },
  60000,
);
