import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";

import { getFullAccessConfig } from "../daemon-e2e/agent-configs.js";
import {
  createDaemonTestContext,
  DaemonClient,
  type DaemonTestContext,
} from "../test-utils/index.js";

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

async function createWorkspace(title: string, options: { background?: boolean } = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), "workspace-archive-list-"));
  tempRoots.push(directory);
  const result = await ctx.client.createWorkspace({
    source: { kind: "directory", path: directory },
    title,
    ...options,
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

test("continues the list after a given archive, for what is older than a client's head", async () => {
  for (const title of ["First", "Second", "Third", "Fourth"]) {
    await archive((await createWorkspace(title)).id);
  }
  const head = await ctx.client.listArchivedWorkspaces({ limit: 2 });
  const last = head.workspaces.at(-1)!;

  const older = await ctx.client.listArchivedWorkspaces({
    limit: 20,
    before: { archivedAt: last.archivedAt, workspaceId: last.workspaceId },
  });

  expect(older.workspaces.map((workspace) => workspace.name)).toEqual(["Second", "First"]);
  expect(older.hasMore).toBe(false);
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

test("searches names with wildcard and escape characters literally, ignoring case", async () => {
  // The last three are what `LIKE` would also find, reading `%`, `_` and `\\` as its own.
  const titles = ["100% coverage", "snake_case rename", "back\\slash path", "ÉTÉ plan"];
  for (const title of [...titles, "100000 invoices", "the crash", "tasks backlog"]) {
    await archive((await createWorkspace(title)).id);
  }

  expect(await listedNames({ query: "100%" })).toEqual(["100% coverage"]);
  expect(await listedNames({ query: "E_C" })).toEqual(["snake_case rename"]);
  expect(await listedNames({ query: "k\\s" })).toEqual(["back\\slash path"]);
  expect(await listedNames({ query: "été" })).toEqual(["ÉTÉ plan"]);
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

test("lists archived projectless workspaces only for capable clients", async () => {
  const projectlessClient = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    capabilities: { [CLIENT_CAPS.projectlessWorkspaces]: true },
  });
  await projectlessClient.connect();
  try {
    const created = await projectlessClient.createWorkspace({
      source: { kind: "managed_directory" },
      title: "Standalone task",
    });
    const workspaceId = created.workspace!.id;
    const archivedAt = await archive(workspaceId);

    const capable = await projectlessClient.listArchivedWorkspaces({ limit: 20 });
    expect(capable.workspaces).toMatchObject([
      {
        workspaceId,
        projectId: null,
        projectName: null,
        name: "Standalone task",
        archivedAt,
      },
    ]);

    const legacy = await ctx.client.listArchivedWorkspaces({ limit: 20 });
    expect(legacy.workspaces).toEqual([]);
  } finally {
    await projectlessClient.close();
  }
});

test("hidden projectless archives do not consume legacy client pagination limits or inflate hasMore", async () => {
  const projectBacked = await createWorkspace("Project-backed archive");
  await archive(projectBacked.id);

  const projectlessClient = new DaemonClient({
    url: `ws://127.0.0.1:${ctx.daemon.port}/ws`,
    capabilities: { [CLIENT_CAPS.projectlessWorkspaces]: true },
  });
  await projectlessClient.connect();
  try {
    for (const title of ["Newer projectless 1", "Newer projectless 2"]) {
      const created = await projectlessClient.createWorkspace({
        source: { kind: "managed_directory" },
        title,
      });
      await archive(created.workspace!.id);
    }

    const capable = await projectlessClient.listArchivedWorkspaces({ limit: 2 });
    expect(capable.workspaces.map((workspace) => workspace.name)).toEqual([
      "Newer projectless 2",
      "Newer projectless 1",
    ]);
    expect(capable.hasMore).toBe(true);

    const legacy = await ctx.client.listArchivedWorkspaces({ limit: 2 });
    expect(legacy.workspaces.map((workspace) => workspace.name)).toEqual([
      "Project-backed archive",
    ]);
    expect(legacy.hasMore).toBe(false);
  } finally {
    await projectlessClient.close();
  }
});
