import path from "node:path";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { afterEach, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  AgentStorage,
  agentStorageSchema,
  type StoredAgentRecord,
} from "../agent/agent-storage.js";
import { openDaemonDatabase } from "../database/index.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "../sqlite-workspace-registry.js";
import { interceptDatabase, type RecordedQuery } from "../test-utils/database.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
} from "../workspace-registry.js";
import { createArchiveHeads } from "./index.js";
import { archiveHost, type ArchiveHost } from "./test/archive-host.js";

const hosts: ArchiveHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
});

async function startHost(options?: Parameters<typeof archiveHost>[0]): Promise<ArchiveHost> {
  const host = await archiveHost(options);
  hosts.push(host);
  return host;
}

test("the head is the latest 100 of each kind", async () => {
  const host = await startHost();
  await host.archived(130, "user");
  await host.archived(110, "background");

  const head = await (await host.connect()).followArchive();

  expect(head.names("user")).toHaveLength(100);
  expect(head.names("user")[0]).toBe("workspace-130");
  expect(head.names("user").at(-1)).toBe("workspace-031");
  expect(head.names("background")).toHaveLength(100);
  expect(head.meta()).toEqual({ hasOlder: true, complete: false });
}, 60_000);

test("a client that cannot show projectless workspaces gets a full head of the rest", async () => {
  const host = await startHost({ clientsShowProjectless: false });
  await host.archived(101);
  for (const name of ["loose-1", "loose-2", "loose-3"]) {
    await host.archive(name, { projectless: true });
  }

  const head = await (await host.connect()).followArchive();

  expect(head.names("user")).toHaveLength(100);
  expect(head.names("user").some((name) => name.startsWith("loose"))).toBe(false);
  expect(head.names("user")[0]).toBe("workspace-101");
  expect(head.meta()).toEqual({ hasOlder: true, complete: false });
}, 60_000);

test("a client that can show projectless workspaces gets them in the head", async () => {
  const host = await startHost();
  await host.archived(2);
  await host.archive("loose-1", { projectless: true });

  const head = await (await host.connect()).followArchive();

  expect(head.names("user")[0]).toBe("loose-1");
  expect(head.names("user")).toHaveLength(3);
});

test("a small archive is complete", async () => {
  const host = await startHost();
  await host.archived(12);

  const head = await (await host.connect()).followArchive();

  expect(head.names()).toHaveLength(12);
  expect(head.meta()).toEqual({ hasOlder: false, complete: true });
});

test("a workspace with more titled agents than a row carries makes the head incomplete", async () => {
  const host = await startHost();
  const agents = Array.from({ length: 51 }, (_, index) => `Chat ${index + 1}`);
  await host.archive("busy", { agents });

  const head = await (await host.connect()).followArchive();

  expect(head.meta()).toEqual({ hasOlder: false, complete: false });
});

test("archiving pushes one frame to every client", async () => {
  const host = await startHost();
  await host.archived(3);
  const laptop = await (await host.connect()).followArchive();
  const phone = await (await host.connect()).followArchive();

  await host.archive("billing-retry");

  expect(await laptop.nextFrame()).toEqual({ added: ["billing-retry"], removed: [] });
  expect(await phone.nextFrame()).toEqual({ added: ["billing-retry"], removed: [] });
});

test("the 101st archive pushes the oldest out in the same frame", async () => {
  const host = await startHost();
  await host.archived(100);
  const head = await (await host.connect()).followArchive();

  await host.archive("newest");

  expect(await head.nextFrame()).toEqual({ added: ["newest"], removed: ["workspace-001"] });
  expect(head.meta()).toEqual({ hasOlder: true, complete: false });
}, 60_000);

test("unarchiving brings the next older one in", async () => {
  const host = await startHost();
  await host.archived(101);
  const head = await (await host.connect()).followArchive();

  await host.unarchive("workspace-101");

  expect(await head.nextFrame()).toEqual({ added: ["workspace-001"], removed: ["workspace-101"] });
  expect(head.meta()).toEqual({ hasOlder: false, complete: true });
}, 60_000);

test("a rename, a delete and an agent rename each arrive as one frame", async () => {
  const host = await startHost();
  await host.archive("billing-retry", { agents: ["Fix backoff"] });
  const head = await (await host.connect()).followArchive();

  await host.rename("billing-retry", "billing-backoff");
  expect(await head.nextFrame()).toEqual({ added: ["billing-backoff"], removed: [] });

  await host.renameAgent("billing-backoff", "Fix backoff", "Fix retry storm");
  expect(await head.nextFrame()).toEqual({ added: ["billing-backoff"], removed: [] });

  await host.remove("billing-backoff");
  expect(await head.nextFrame()).toEqual({ added: [], removed: ["billing-backoff"] });
});

test("streaming agents do not re-read the head", async () => {
  const host = await startHost();
  await host.archive("billing-retry", { agents: ["Fix backoff"] });
  await host.unarchive("billing-retry");
  const phone = await host.connect();
  await phone.followArchive();
  await phone.followAgents("billing-retry");
  const reads = host.headReads();

  await host.agentStreams("billing-retry", "Fix backoff", 1_000);

  expect(host.headReads()).toBe(reads);
}, 60_000);

test("an archived workspace's agent streaming does not re-read the head either", async () => {
  const host = await startHost();
  await host.archive("billing-retry", { agents: ["Fix backoff"] });
  await (await host.connect()).followArchive();
  const reads = host.headReads();

  await host.agentStreams("billing-retry", "Fix backoff", 50);

  expect(host.headReads()).toBe(reads);
});

test("a reconnect receives only what changed while away", async () => {
  const host = await startHost();
  await host.archived(5);
  const phone = await host.connect();
  const head = await phone.followArchive();

  await phone.drop();
  expect(head.status()).toBe("stale");
  expect(head.names()).toHaveLength(5);
  await host.archive("while-away");
  await phone.reconnect();

  expect(head.lastAnswer()).toBe("changes");
  expect(head.names()[0]).toBe("while-away");
  expect(head.names()).toHaveLength(6);
});

test("a daemon restart sends the whole head again", async () => {
  const host = await startHost();
  await host.archived(5);
  const phone = await host.connect();
  const head = await phone.followArchive();

  await phone.drop();
  await host.restart();
  await phone.reconnect();

  expect(head.lastAnswer()).toBe("snapshot");
  expect(head.names()).toHaveLength(5);
});

test("the head lists what the list request lists", async () => {
  const host = await startHost();
  await host.archived(40, "user");
  await host.archived(40, "background");
  const phone = await host.connect();

  const head = await phone.followArchive();

  expect(head.names("user")).toEqual(await phone.listArchivedNames({ limit: 100 }));
}, 60_000);

test("a workspace's archived agents follow archive and unarchive", async () => {
  const host = await startHost();
  await host.archive("billing-retry", { agents: ["Fix backoff", "Review"] });
  await host.unarchive("billing-retry");
  const agents = await (await host.connect()).followAgents("billing-retry");
  expect(agents.names()).toEqual([]);

  await host.archiveAgent("billing-retry", "Review");

  expect(await agents.nextFrame()).toEqual({ added: ["Review"], removed: [] });
  expect(agents.meta()).toEqual({ hasOlder: false, complete: true });
});

test("3,000 agent records do not slow a head read", async () => {
  const host = await startHost();
  await host.seed({ workspaces: 300, archived: 200, agentsPerWorkspace: 10 });

  const elapsed = await host.timeHeadRead();

  // Catches disk I/O or a quadratic loop, not a slow runner.
  expect(elapsed).toBeLessThan(50);
}, 120_000);

test("archived agent head uses bounded SQLite queries with zero record_json reads", async () => {
  const home = await createTempDir("archive-agent-head-bounded-");
  const logger = createTestLogger();
  const db = openDaemonDatabase({
    path: ":memory:",
    modules: [workspaceRegistrySchema, agentStorageSchema],
    logger,
  });
  const queries: RecordedQuery[] = [];
  const observedDb = interceptDatabase(db, { onQuery: (query) => queries.push(query) });
  const workspaces = new SqliteWorkspaceRegistry({ database: observedDb, paseoHome: home, logger });
  const projects = new FileBackedProjectRegistry(path.join(home, "projects.json"), logger);
  const agents = new AgentStorage(path.join(home, "agents"), logger, { database: observedDb });
  await Promise.all([workspaces.initialize(), projects.initialize(), agents.initialize()]);

  const baseMs = Date.parse("2026-03-01T00:00:00.000Z");
  const at = (sec: number) => new Date(baseMs + sec * 1000).toISOString();
  await workspaces.upsert(
    createPersistedWorkspaceRecord({
      workspaceId: "ws-normal",
      projectId: null,
      cwd: "/repo/normal",
      kind: "directory",
      displayName: "normal",
      createdAt: at(0),
      updatedAt: at(0),
    }),
  );
  await workspaces.upsert(
    createPersistedWorkspaceRecord({
      workspaceId: "ws-bg",
      projectId: null,
      cwd: "/repo/bg",
      kind: "directory",
      displayName: "bg",
      background: true,
      createdAt: at(0),
      updatedAt: at(0),
    }),
  );

  const seed = async (id: string, workspaceId: string, overrides: Partial<StoredAgentRecord>) => {
    await agents.upsert({
      id,
      provider: "codex",
      cwd: `/repo/${workspaceId}`,
      workspaceId,
      title: id,
      createdAt: at(1),
      updatedAt: at(1),
      archivedAt: at(10),
      lastStatus: "closed",
      labels: {},
      metadata: {},
      ...overrides,
    });
  };

  for (let i = 0; i < 120; i++) {
    await seed(`ag-${String(i).padStart(3, "0")}`, "ws-normal", {
      archivedAt: at(10 + Math.floor(i / 4)),
    });
  }
  await seed("ag-bg-hidden", "ws-normal", { background: true, archivedAt: at(999) });
  await seed("ag-subagent", "ws-normal", {
    labels: { [PARENT_AGENT_ID_LABEL]: "ag-000" },
    archivedAt: at(999),
  });
  await seed("ag-internal", "ws-normal", { internal: true, archivedAt: at(999) });
  await seed("ag-active", "ws-normal", { archivedAt: null });
  await seed("ag-bg-shown", "ws-bg", { background: true, archivedAt: at(500) });
  await seed("ag-bg-regular", "ws-bg", { archivedAt: at(400) });

  const heads = createArchiveHeads({
    workspaceRegistry: workspaces,
    projectRegistry: projects,
    agentStorage: agents,
  });

  try {
    queries.length = 0;
    const normal = await heads.agents.read({ workspaceId: "ws-normal" });
    const bg = await heads.agents.read({ workspaceId: "ws-bg" });

    expect(normal.snapshot?.items).toHaveLength(100);
    expect(normal.snapshot?.meta).toEqual({ hasOlder: true, complete: false });
    expect(normal.snapshot?.items.map((item) => item.value.id)).not.toContain("ag-bg-hidden");
    expect(normal.snapshot?.items.map((item) => item.value.id)).not.toContain("ag-subagent");
    expect(normal.snapshot?.items.map((item) => item.value.id)).not.toContain("ag-internal");
    expect(normal.snapshot?.items.map((item) => item.value.id)).not.toContain("ag-active");
    expect(bg.snapshot?.items.map((item) => item.value.id)).toEqual([
      "ag-bg-shown",
      "ag-bg-regular",
    ]);
    expect(bg.snapshot?.meta).toEqual({ hasOlder: false, complete: true });

    const agentQueries = queries.filter((q) => /\bFROM\s+agents\b/i.test(q.sql));
    expect(agentQueries.length).toBeGreaterThanOrEqual(2);
    for (const q of agentQueries) {
      expect(q.sql).toMatch(/\bLIMIT\s+\?/i);
      const selectPart = q.sql.slice(
        q.sql.toUpperCase().indexOf("SELECT "),
        q.sql.toUpperCase().indexOf(" FROM "),
      );
      const stripped = selectPart
        .replace(/json_extract\s*\([^)]*\)/gi, "")
        .replace(/json_type\s*\([^)]*\)/gi, "");
      expect(/\brecord_json\b/i.test(stripped)).toBe(false);
    }
  } finally {
    heads.close();
    db.close();
    await removeTempDir(home);
  }
});
