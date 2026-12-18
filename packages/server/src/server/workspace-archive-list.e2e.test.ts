import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { getFullAccessConfig } from "./daemon-e2e/agent-configs.js";
import { createDaemonTestContext, type DaemonTestContext } from "./test-utils/index.js";

// The archived workspaces a daemon lists, end to end through a real daemon and its client.

let ctx: DaemonTestContext;
const tempRoots: string[] = [];

beforeEach(async () => {
  ctx = await createDaemonTestContext();
});

afterEach(async () => {
  vi.useRealTimers();
  await ctx.cleanup();
  for (const tempRoot of tempRoots.splice(0)) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

async function createWorkspace(
  title: string,
  options: { background?: boolean; dirName?: string } = {},
) {
  const { dirName, ...createOptions } = options;
  const tempRoot = mkdtempSync(path.join(tmpdir(), "workspace-archive-list-"));
  tempRoots.push(tempRoot);
  const directory = dirName ? path.join(tempRoot, dirName) : tempRoot;
  if (dirName) mkdirSync(directory);
  const result = await ctx.client.createWorkspace({
    source: { kind: "directory", path: directory },
    title,
    ...createOptions,
  });
  if (!result.workspace) throw new Error(result.error ?? "Failed to create workspace");
  return {
    id: result.workspace.id,
    projectId: result.workspace.projectId,
    projectName: result.workspace.projectDisplayName,
    directory,
  };
}

async function addAgent(workspace: { id: string; directory: string }, title: string) {
  const agent = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd: workspace.directory,
    workspaceId: workspace.id,
    title,
  });
  return agent.id;
}

async function archiveNow(workspaceId: string): Promise<string> {
  const result = await ctx.client.archiveWorkspace(workspaceId);
  if (!result.archivedAt) throw new Error(result.error ?? "Failed to archive workspace");
  return result.archivedAt;
}

/** Returns once the clock has passed the archive time, so the next archive is a later one. */
async function archive(workspaceId: string): Promise<string> {
  const archivedAt = await archiveNow(workspaceId);
  await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(Date.parse(archivedAt)));
  return archivedAt;
}

async function listedNames(options: { limit?: number; query?: string } = {}) {
  const { workspaces } = await ctx.client.listArchivedWorkspaces({ limit: 20, ...options });
  return workspaces.map((workspace) => workspace.name);
}

test("lists archived workspaces, latest archive first, with the time each was archived", async () => {
  const older = await createWorkspace("Billing cleanup");
  const newer = await createWorkspace("Receipt export");
  await createWorkspace("Still active");
  const agentId = await addAgent(older, "Audit invoices");

  const olderArchivedAt = await archive(older.id);
  const newerArchivedAt = await archive(newer.id);

  const listed = await ctx.client.listArchivedWorkspaces({ limit: 20 });
  expect(listed).toMatchObject({
    hasMore: false,
    workspaces: [
      {
        workspaceId: newer.id,
        name: "Receipt export",
        archivedAt: newerArchivedAt,
        // A workspace that never had an agent is archived work all the same.
        agents: [],
      },
      {
        workspaceId: older.id,
        projectId: older.projectId,
        projectName: older.projectName,
        name: "Billing cleanup",
        archivedAt: olderArchivedAt,
        agents: [{ id: agentId, title: "Audit invoices", provider: "codex" }],
      },
    ],
  });
});

test("orders workspaces archived in the same millisecond by ID, so every load agrees", async () => {
  const ids: string[] = [];
  for (const title of ["First", "Second", "Third", "Fourth"]) {
    ids.push((await createWorkspace(title)).id);
  }
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T10:00:00.000Z") });

  for (const id of ids) await archiveNow(id);

  const { workspaces } = await ctx.client.listArchivedWorkspaces({ limit: 20 });
  expect(new Set(workspaces.map((workspace) => workspace.archivedAt)).size).toBe(1);
  expect(workspaces.map((workspace) => workspace.workspaceId)).toEqual(
    ids.toSorted((left, right) => left.localeCompare(right)),
  );
});

test("cuts the list at the limit and says there is more", async () => {
  for (const title of ["First", "Second", "Third"]) {
    await archive((await createWorkspace(title)).id);
  }

  const cut = await ctx.client.listArchivedWorkspaces({ limit: 2 });
  expect(cut.workspaces.map((workspace) => workspace.name)).toEqual(["Third", "Second"]);
  expect(cut.hasMore).toBe(true);

  const whole = await ctx.client.listArchivedWorkspaces({ limit: 3 });
  expect(whole.hasMore).toBe(false);
});

test("finds a workspace by id however old its archive is", async () => {
  const wanted = await createWorkspace("Oldest");
  await archive(wanted.id);
  await archive((await createWorkspace("Newest")).id);
  const active = await createWorkspace("Still active");

  const found = await ctx.client.listArchivedWorkspaces({ limit: 1, workspaceId: wanted.id });
  expect(found.workspaces.map((workspace) => workspace.name)).toEqual(["Oldest"]);

  const notArchived = await ctx.client.listArchivedWorkspaces({ limit: 1, workspaceId: active.id });
  expect(notArchived.workspaces).toEqual([]);
});

test("searches every archived workspace by name and agent title, naming the agent that matched", async () => {
  const billing = await createWorkspace("Billing cleanup");
  const auditId = await addAgent(billing, "Audit invoices");
  const totalsId = await addAgent(billing, "Fix totals");
  await archive(billing.id);
  await archive((await createWorkspace("Receipt export")).id);

  expect(await listedNames({ query: "receipt", limit: 1 })).toEqual(["Receipt export"]);
  // The match is older than the limit allows without a query.
  expect(await listedNames({ query: "billing", limit: 1 })).toEqual(["Billing cleanup"]);

  const byAgent = await ctx.client.listArchivedWorkspaces({ limit: 20, query: "audit" });
  expect(byAgent.workspaces.map((workspace) => workspace.name)).toEqual(["Billing cleanup"]);
  const agentIds = byAgent.workspaces[0].agents.map((agent) => agent.id);
  // The latest agent leads, then the one the query matched.
  expect(agentIds).toEqual([totalsId, auditId]);

  expect(await listedNames({ query: "nothing like it" })).toEqual([]);
});

test("matches archived workspaces strictly by archived agent ID prefix or substring", async () => {
  // Use hex-free project, workspace, and agent names so negative hex-ID queries are 100% deterministic.
  const shop = await createWorkspace("Monolith", { dirName: "shop" });
  const olderId = await addAgent(shop, "Trim logs");
  const newerId = await addAgent(shop, "Run jobs");
  await archive(shop.id);

  const byPrefix = await ctx.client.listArchivedWorkspaces({
    limit: 20,
    query: olderId.slice(0, 8),
  });
  expect(byPrefix.workspaces.map((workspace) => workspace.name)).toEqual(["Monolith"]);
  expect(byPrefix.workspaces[0].agents.map((agent) => agent.id)).toEqual([newerId, olderId]);

  const bySubstring = await ctx.client.listArchivedWorkspaces({
    limit: 20,
    query: olderId.slice(9, 18),
  });
  expect(bySubstring.workspaces.map((workspace) => workspace.name)).toEqual(["Monolith"]);
  expect(bySubstring.workspaces[0].agents.map((agent) => agent.id)).toEqual([newerId, olderId]);

  // Short prefix (<4), hex-only fuzzy near-miss (1-edit off), and non-hex noise must not match.
  expect(await listedNames({ query: olderId.slice(0, 3) })).toEqual([]);
  const otherDigit = ["0", "1", "2"].find((ch) => ch !== olderId[7] && ch !== newerId[7]) ?? "3";
  const nearMiss = `${olderId.slice(0, 7)}${otherDigit}`;
  expect(await listedNames({ query: nearMiss })).toEqual([]);
  expect(await listedNames({ query: `${olderId.slice(0, 5)}x` })).toEqual([]);
});

test("leads with the same chat whatever order its agents were archived in", async () => {
  const workspace = await createWorkspace("Billing cleanup");
  const olderId = await addAgent(workspace, "Audit invoices");
  const newerId = await addAgent(workspace, "Fix totals");
  await ctx.client.archiveAgent(newerId);
  await ctx.client.archiveAgent(olderId);
  await archive(workspace.id);

  const { workspaces } = await ctx.client.listArchivedWorkspaces({ limit: 20 });

  expect(workspaces[0].agents.map((agent) => agent.id)).toEqual([newerId]);
});

test("a restored workspace leaves the list", async () => {
  const workspace = await createWorkspace("Billing cleanup");
  await archive(workspace.id);

  await ctx.client.restoreWorkspace(workspace.id);

  expect(await listedNames()).toEqual([]);
});

test("leaves background workspaces out unless asked for them", async () => {
  const workspace = await createWorkspace("Nightly sweep", { background: true });
  await archive(workspace.id);

  expect(await listedNames()).toEqual([]);
  const inclusive = await ctx.client.listArchivedWorkspaces({ limit: 20, includeBackground: true });
  expect(inclusive.workspaces.map((entry) => entry.name)).toEqual(["Nightly sweep"]);
});

test("forgets the archived workspaces of a removed project", async () => {
  const workspace = await createWorkspace("Billing cleanup");
  await archive(workspace.id);

  await ctx.client.removeProject(workspace.projectId);

  expect(await listedNames()).toEqual([]);
});
