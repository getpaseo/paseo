import { describe, expect, test, beforeEach, afterEach } from "vitest";
import type { AgentTurnTiming } from "@getpaseo/protocol/messages";
import os from "node:os";
import path from "node:path";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { promises as fs } from "node:fs";
import { Session as InspectorSession } from "node:inspector/promises";
import type { HeapProfiler } from "node:inspector";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { interceptDatabase, queryPlan, type RecordedQuery } from "../test-utils/database.js";
import {
  agentStorageSchema,
  parseStoredAgentRecord,
  type AgentQueryPosition,
  type StoredAgentRecord,
} from "./agent-storage.js";
import {
  TestAgentStorage as AgentStorage,
  readAllDatabaseAgentRecords,
  readAllTestAgentRecords,
} from "../test-utils/agent-storage.js";
import { AgentStorageTable } from "./agent-storage-table.js";
import { createStoredAgentTimeline, timelineSchema } from "./timeline/index.js";
import { buildConfigOverrides, buildSessionConfig } from "../persistence-hooks.js";
import { buildDefaultCapabilities, createManagedAgent } from "./test-utils/managed-agent.js";

/** The plan steps that walk a whole table. SQLite always reports virtual `json_each` as a scan. */
function tableScans(steps: string[]): string[] {
  return steps.filter((step) => step.startsWith("SCAN ") && !/ USING | VIRTUAL TABLE /.test(step));
}

describe("AgentStorage", () => {
  let tmpDir: string;
  let storagePath: string;
  let storage: AgentStorage;
  const logger = createTestLogger();
  const opened: DaemonDatabase[] = [];

  /** Without `database`, two instances behave like one home before and after a restart. */
  function openStorage(database?: DaemonDatabase): AgentStorage {
    return new AgentStorage(storagePath, logger, database && { database });
  }

  function openDatabase(): DaemonDatabase {
    const database = openDaemonDatabase({
      path: ":memory:",
      modules: [agentStorageSchema],
      logger,
    });
    opened.push(database);
    return database;
  }

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "agent-registry-"));
    storagePath = path.join(tmpDir, "agents");
    storage = openStorage();
  });

  afterEach(() => {
    for (const database of opened.splice(0)) database.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  async function writeRecordFile(
    name: string,
    fields: { id: string; [key: string]: unknown },
  ): Promise<void> {
    const file = path.join(storagePath, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ ...storedRecord(fields.id), ...fields }));
  }

  function storedRecord(id: string): StoredAgentRecord {
    return {
      id,
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
      lastStatus: "idle",
    };
  }

  test("skips identical writes and keeps unchanged sessions on narrow and full updates", () => {
    const database = openDatabase();
    const writes: string[] = [];
    const table = new AgentStorageTable(
      interceptDatabase(database, {
        onWriteStatement: ({ sql }) => {
          if (!sql.startsWith("SELECT")) writes.push(sql);
        },
      }),
      (json) => parseStoredAgentRecord(JSON.parse(json)),
    );
    const record: StoredAgentRecord = {
      ...storedRecord("a"),
      persistence: { provider: "codex", sessionId: "current", nativeHandle: "native" },
      previousSessions: [
        { provider: "claude", sessionId: "before", nativeHandle: "both" },
        { provider: "claude", sessionId: "both", nativeHandle: "before" },
      ],
    };
    expect(table.writeIfChanged(record)).toBe(true);
    writes.length = 0;
    expect(table.writeIfChanged(record)).toBe(false);
    expect(writes).toEqual([]);

    const updated = { ...record, updatedAt: "2026-01-02T00:00:00.000Z" };
    expect(table.writeIfChanged(updated)).toBe(true);
    expect(writes).toEqual([expect.stringMatching(/^UPDATE agents SET /i)]);
    expect(writes[0]).toContain("updated_at");
    expect(writes[0]).toContain("record_json");
    expect(writes[0]).not.toMatch(/title|last_status|workspace_id|archived_at/);
    writes.length = 0;
    expect(table.writeIfChanged({ ...updated, workspaceId: "new" })).toBe(true);
    expect(writes).toEqual([expect.stringContaining("INSERT INTO agents")]);
    expect(database.read((sql) => sql.get("SELECT workspace_id FROM agents"))).toEqual({
      workspace_id: "new",
    });
  });

  test.each([
    ["internal", "9223372036854775807"],
    ["internal", "-9223372036854775808"],
    ["background", "9223372036854775807"],
    ["background", "-9223372036854775808"],
  ])("repairs %s = %s only on a changed write", (flag, value) => {
    const database = openDatabase();
    const table = new AgentStorageTable(database, (json) =>
      parseStoredAgentRecord(JSON.parse(json)),
    );
    const record = { ...storedRecord("a"), background: true };
    table.writeIfChanged(record);
    database.write((sql) =>
      sql.run(`UPDATE agents SET ${flag} = ? WHERE id = ?`, value, record.id),
    );
    const readFlag = () =>
      database.read((sql) =>
        sql.get(`SELECT CAST(${flag} AS TEXT) AS value FROM agents WHERE id = ?`, record.id),
      );

    expect(table.writeIfChanged(record)).toBe(false);
    expect(readFlag()).toEqual({ value });
    expect(table.writeIfChanged({ ...record, title: "repair" })).toBe(true);
    expect(readFlag()).toEqual({ value: flag === "internal" ? "0" : "1" });
  });

  test("repairs missing and misclassified handles on the next changed write", () => {
    const database = openDatabase();
    const table = new AgentStorageTable(database, (json) =>
      parseStoredAgentRecord(JSON.parse(json)),
    );
    const record: StoredAgentRecord = {
      ...storedRecord("a"),
      persistence: { provider: "codex", sessionId: "same", nativeHandle: "native" },
      previousSessions: [{ provider: "codex", sessionId: "same" }],
    };
    const sessions = () =>
      database.read((sql) =>
        sql.all(
          "SELECT session_id, is_current, is_session_id FROM agent_provider_sessions " +
            "ORDER BY session_id, is_current",
        ),
      );
    table.writeIfChanged(record);
    const expected = [
      { session_id: "native", is_current: 1, is_session_id: 0 },
      { session_id: "same", is_current: 0, is_session_id: 1 },
      { session_id: "same", is_current: 1, is_session_id: 1 },
    ];
    expect(sessions()).toEqual(expected);
    database.write((sql) => sql.run("DELETE FROM agent_provider_sessions WHERE is_current = 0"));
    expect(table.writeIfChanged(record)).toBe(false);
    expect(sessions()).toHaveLength(2);
    table.writeIfChanged({ ...record, title: "repair" });
    expect(sessions()).toEqual(expected);
    database.write((sql) => sql.run("UPDATE agent_provider_sessions SET is_session_id = 1"));
    table.writeIfChanged(record);
    expect(sessions()).toEqual(expected);
    database.write((sql) =>
      sql.run("UPDATE agent_provider_sessions SET session_id = x'610062' WHERE is_current = 0"),
    );
    table.writeIfChanged({ ...record, title: "repair blob" });
    expect(sessions()).toEqual(expected);
    table.writeIfChanged(storedRecord("a"));
    expect(sessions()).toEqual([]);
  });

  test("replaces a title containing NUL when the next title is its visible prefix", () => {
    const database = openDatabase();
    const table = new AgentStorageTable(database, (json) =>
      parseStoredAgentRecord(JSON.parse(json)),
    );
    table.writeIfChanged({ ...storedRecord("a"), title: "prefix\u0000suffix" });
    table.writeIfChanged({ ...storedRecord("a"), title: "prefix" });
    expect(
      database.read((sql) => sql.get("SELECT id FROM agents WHERE title = ?", "prefix")),
    ).toEqual({
      id: "a",
    });
  });

  test("rolls back the agent and deleted sessions if inserting the new handle fails", () => {
    const database = openDatabase();
    const table = new AgentStorageTable(
      interceptDatabase(database, {
        onWriteStatement: ({ sql, params }) => {
          if (sql.startsWith("INSERT INTO agent_provider_sessions") && params.includes("fail")) {
            throw new Error("session insert failed");
          }
        },
      }),
      (json) => parseStoredAgentRecord(JSON.parse(json)),
    );
    const record: StoredAgentRecord = {
      ...storedRecord("a"),
      persistence: { provider: "codex", sessionId: "old" },
    };
    table.writeIfChanged(record);
    const changed = {
      ...record,
      title: "changed",
      persistence: { provider: "codex" as const, sessionId: "new", nativeHandle: "fail" },
    };
    expect(() => table.writeIfChanged(changed)).toThrow("session insert failed");
    expect(table.writeIfChanged(record)).toBe(false);
    const rows = database.read((sql) => sql.all("SELECT session_id FROM agent_provider_sessions"));
    expect(rows).toEqual([{ session_id: "old" }]);
  });

  test("workspace and active queries follow updates, removal, and reload", async () => {
    const base = {
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };
    await storage.upsert({
      ...base,
      id: "a",
      workspaceId: "one",
      lastUserMessageAt: base.createdAt,
    });
    await storage.upsert({ ...base, id: "b", workspaceId: "two", archivedAt: base.createdAt });
    expect((await storage.listActive()).map((r) => r.id)).toEqual(["a"]);
    await storage.upsert({
      ...base,
      id: "a",
      workspaceId: "two",
      lastUserMessageAt: base.updatedAt,
    });
    expect(await storage.listByWorkspaces(["one"])).toEqual([]);
    expect((await storage.listByWorkspaces(["two"])).map((r) => r.id)).toEqual(["a"]);
    expect(
      (await storage.listByWorkspaces(["two"], { includeArchived: true })).map((r) => r.id).sort(),
    ).toEqual(["a", "b"]);
    expect(await storage.lastUserMessageAtByWorkspace(["one", "two"])).toEqual(
      new Map([["two", base.createdAt]]),
    );
    await storage.flush();
    const reloaded = openStorage();
    expect((await reloaded.listActive()).map((r) => r.id)).toEqual(["a"]);
    expect(
      await reloaded.lastUserMessageAtByWorkspace(["two"], { excludeAgentIds: ["a"] }),
    ).toEqual(new Map());
    await reloaded.remove("a");
    expect(await reloaded.listActive()).toEqual([]);
    expect(await reloaded.lastUserMessageAtByWorkspace(["two"])).toEqual(new Map());
  });

  test("record changes report the stored and the removed record once the cache holds them", async () => {
    const base = {
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };
    const titleOf = (record: StoredAgentRecord | null) => record?.title ?? null;
    const seen: { previous: string | null; next: string | null; stored: Promise<string | null> }[] =
      [];
    storage.onRecordChange(({ previous, next }) => {
      const id = (next ?? previous)!.id;
      seen.push({
        previous: previous?.title ?? null,
        next: next?.title ?? null,
        // What a reader that the listener wakes finds in the store.
        stored: storage.get(id).then(titleOf),
      });
    });

    await storage.upsert({ ...base, id: "a", workspaceId: "one", title: "First" });
    await storage.upsert({ ...base, id: "a", workspaceId: "one", title: "Second" });
    await storage.remove("a");

    expect(seen.map(({ previous, next }) => ({ previous, next }))).toEqual([
      { previous: null, next: "First" },
      { previous: "First", next: "Second" },
      { previous: "Second", next: null },
    ]);
    expect(await Promise.all(seen.map(({ stored }) => stored))).toEqual(["First", "Second", null]);
  });

  test("a failed record delete rolls back parent and child history before any cache eviction", async () => {
    const database = openDaemonDatabase({
      path: ":memory:",
      modules: [agentStorageSchema, timelineSchema],
      logger,
    });
    opened.push(database);
    const records = openStorage(database);
    const timeline = createStoredAgentTimeline(database);
    const root = { agentId: "a" };
    const child = { ...root, subagentId: "child" };
    await records.upsert({ ...storedRecord("a"), workspaceId: "one" });
    const before = await records.get("a");
    const history = await Promise.all(
      [root, child].map((scope) =>
        timeline.create(scope, {
          entries: [{ item: { type: "assistant_message", text: "saved" } }],
        }),
      ),
    );
    const removed: string[] = [];
    records.onRecordChange(({ previous, next }) => {
      if (previous && !next) removed.push(previous.id);
    });
    database.write((sql) =>
      sql.exec(`CREATE TRIGGER reject_delete BEFORE DELETE ON agents
        BEGIN SELECT RAISE(ABORT, 'record delete failed'); END`),
    );

    const removeWithTimeline = () =>
      records.remove("a", (deleteRecord) => timeline.delete({ agentId: "a" }, deleteRecord));

    await expect(removeWithTimeline()).rejects.toThrow("record delete failed");
    expect(await records.get("a")).toBe(before);
    expect(await records.listByWorkspaces(["one"])).toEqual([before]);
    expect(await openStorage(database).get("a")).toEqual(before);
    expect(removed).toEqual([]);
    for (const [index, scope] of [root, child].entries()) {
      expect(timeline.residentSize(scope)).toBe(1);
      expect(await timeline.describe(scope)).toEqual(history[index]);
      expect(await timeline.lastAssistantMessage(scope)).toBe("saved");
    }

    await expect(records.remove("a", async () => undefined)).rejects.toThrow(
      "History deletion did not delete the agent record",
    );
    expect(await openStorage(database).get("a")).toEqual(before);

    await records.setTitle("a", "retry");
    expect((await openStorage(database).get("a"))?.title).toBe("retry");
    database.write((sql) => sql.exec("DROP TRIGGER reject_delete"));
    await Promise.all([removeWithTimeline(), removeWithTimeline()]);
    expect(removed).toEqual(["a"]);
    expect(await records.listByWorkspaces(["one"])).toEqual([]);
    for (const scope of [root, child]) {
      expect(timeline.residentSize(scope)).toBeNull();
      expect(await timeline.describe(scope)).toBeNull();
    }
    records.abandonDelete("a");
    await records.upsert(storedRecord("a"));
    expect(await openStorage(database).get("a")).toBeNull();
  });

  test("overlapping uncommitted delete guards keep writes fenced until every guard is released", async () => {
    const database = openDatabase();
    const records = openStorage(database);
    await records.upsert({ ...storedRecord("a"), title: "Saved" });

    records.beginDelete("a");
    records.beginDelete("a");
    records.abandonDelete("a");

    await records.upsert({ ...storedRecord("a"), title: "Stale" });
    await records.setTitle("a", "Still fenced");
    expect((await records.get("a"))?.title).toBe("Saved");
    expect((await openStorage(database).get("a"))?.title).toBe("Saved");

    records.abandonDelete("a");
    await records.setTitle("a", "Fresh");
    expect((await records.get("a"))?.title).toBe("Fresh");
    expect((await openStorage(database).get("a"))?.title).toBe("Fresh");
  });

  test("a listener that throws does not fail the write", async () => {
    storage.onRecordChange(() => {
      throw new Error("listener broke");
    });
    const record = {
      id: "a",
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };

    await storage.upsert(record);

    await expect(storage.get("a")).resolves.toMatchObject({ id: "a" });
  });

  test("single-agent lookups keep allocations bounded with a large stored history", async () => {
    await fs.mkdir(storagePath, { recursive: true });
    const record = {
      id: "history-0",
      provider: "codex",
      cwd: tmpDir,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      labels: {},
    };
    for (let offset = 0; offset < 2048; offset += 64) {
      await Promise.all(
        Array.from({ length: 64 }, (_, index) => {
          const id = `history-${offset + index}`;
          return fs.writeFile(
            path.join(storagePath, `${id}.json`),
            JSON.stringify({ ...record, id }),
          );
        }),
      );
    }
    await storage.initialize();
    expect(await storage.countAll()).toBe(2048);
    const expected = await storage.get(record.id);
    expect(expected).toMatchObject(record);

    const inspector = new InspectorSession();
    inspector.connect();
    let allocatedBytes = 0;
    let matches = 0;
    try {
      await inspector.post("HeapProfiler.startSampling", {
        samplingInterval: 16384,
        includeObjectsCollectedByMajorGC: true,
        includeObjectsCollectedByMinorGC: true,
      });
      for (let index = 0; index < 1000; index++) {
        if ((await storage.get(record.id)) === expected) matches++;
      }
      const { profile } = await inspector.post("HeapProfiler.stopSampling");
      const sum = (node: HeapProfiler.SamplingHeapProfileNode): number =>
        node.selfSize + node.children.reduce((bytes, child) => bytes + sum(child), 0);
      allocatedBytes = sum(profile.head);
    } finally {
      inspector.disconnect();
    }

    expect(matches).toBe(1000);
    // Copying this history on every lookup allocates >16 MiB. Allow generous
    // sampling/runtime overhead without relying on the host's execution speed.
    expect(allocatedBytes).toBeLessThan(4 * 1024 * 1024);
  });

  test("applySnapshot persists configs and snapshot metadata", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-1",
        cwd: "/tmp/project",
        currentModeId: "coding",
        lifecycle: "idle",
        config: {
          title: "Initial title",
          modeId: "coding",
          model: "gpt-5.1",
          systemPrompt: "Be terse and explicit.",
          providerOptions: { allowedTools: ["Read"] },
          mcpServers: {
            paseo: {
              type: "stdio",
              command: "node",
              args: ["/tmp/mcp-stdio-socket-bridge-cli.mjs", "--socket", "/tmp/test.sock"],
            },
          },
        },
      }),
    );

    const records = await readAllTestAgentRecords(storage);
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record.provider).toBe("claude");
    expect(record.config?.modeId).toBe("coding");
    expect(record.config?.model).toBe("gpt-5.1");
    expect(record.config?.systemPrompt).toBe("Be terse and explicit.");
    expect(record.config?.mcpServers).toEqual({
      paseo: {
        type: "stdio",
        command: "node",
        args: ["/tmp/mcp-stdio-socket-bridge-cli.mjs", "--socket", "/tmp/test.sock"],
      },
    });
    expect(record.lastModeId).toBe("coding");
    expect(record.lastStatus).toBe("idle");

    const reloaded = openStorage();
    const [persisted] = await readAllTestAgentRecords(reloaded);
    expect(persisted.cwd).toBe("/tmp/project");
    expect(persisted.config?.providerOptions).toEqual({ allowedTools: ["Read"] });
  });

  test("turn timings survive snapshot writes and reload, and reads include pending writes", async () => {
    const agent = createManagedAgent({ id: "timed-agent" });
    await storage.applySnapshot(agent);
    const timing = {
      turnId: "automatic-turn",
      startedAt: "2026-10-15T08:00:00.000Z",
      completedAt: "2026-10-15T08:00:12.000Z",
      status: "turn_completed",
      messageIds: ["provider-reply"],
    } satisfies AgentTurnTiming;
    const write = storage.recordTurnTiming({ agentId: agent.id, timing });
    const snapshot = storage.applySnapshot(agent);
    expect(
      await storage.getTurnTimings({
        agentId: agent.id,
        turnIds: new Set([timing.turnId]),
        messageIds: new Set(),
      }),
    ).toEqual([timing]);
    await Promise.all([write, snapshot]);
    const stale = await storage.get(agent.id);
    expect(stale).not.toBeNull();
    await storage.upsert({ ...stale!, turnTimings: [] });
    await storage.recordTurnTiming({
      agentId: agent.id,
      timing: {
        ...timing,
        completedAt: "2026-10-15T09:00:00.000Z",
      },
    });
    const reloaded = new AgentStorage(storagePath, logger);
    expect(
      await reloaded.getTurnTimings({
        agentId: agent.id,
        turnIds: new Set(),
        messageIds: new Set(["provider-reply"]),
      }),
    ).toEqual([timing]);
    expect(
      await reloaded.getTurnTimings({
        agentId: agent.id,
        turnIds: new Set(["another-page"]),
        messageIds: new Set(),
      }),
    ).toEqual([]);
    expect(
      await reloaded.getTurnTimings({
        agentId: agent.id,
        turnIds: new Set(),
        messageIds: new Set(),
      }),
    ).toEqual([]);
    await reloaded.remove(agent.id);
    expect(
      await reloaded.getTurnTimings({
        agentId: agent.id,
        turnIds: new Set([timing.turnId]),
        messageIds: new Set(),
      }),
    ).toEqual([]);
  });

  test("applySnapshot stores and reloads composer values as providerOptions", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-provider-options",
        config: { providerOptions: { fast_mode: true } },
      }),
    );

    const reloaded = openStorage();
    const persisted = await reloaded.get("agent-provider-options");
    expect(persisted?.config?.providerOptions).toEqual({ fast_mode: true });
    expect(buildSessionConfig(persisted!).providerOptions).toEqual({ fast_mode: true });
    expect(buildConfigOverrides(persisted!)).toMatchObject({
      cwd: "/tmp/project",
      providerOptions: { fast_mode: true },
    });
  });

  test("session metrics survive a daemon restart and follow the latest snapshot", async () => {
    const sessionMetrics = [
      { label: "Cost", value: "$1.23" },
      { label: "Cache", value: "82%", tone: "ok" as const },
    ];
    await storage.applySnapshot(createManagedAgent({ id: "agent-metrics", sessionMetrics }));

    const reloaded = openStorage();
    expect((await reloaded.get("agent-metrics"))?.sessionMetrics).toEqual(sessionMetrics);

    await reloaded.applySnapshot(createManagedAgent({ id: "agent-metrics" }));
    const cleared = openStorage();
    expect(await cleared.get("agent-metrics")).not.toHaveProperty("sessionMetrics");
  });

  test("a record stored with featureValues loads them in providerOptions", async () => {
    await writeRecordFile("agent-legacy.json", {
      id: "agent-legacy",
      config: {
        providerOptions: { allowedTools: ["Read"], fast_mode: false },
        featureValues: { fast_mode: true, service_tier: "fast" },
      },
      features: [
        { type: "toggle", id: "fast_mode", label: "Fast mode", value: true },
        {
          type: "select",
          id: "service_tier",
          label: "Speed",
          value: "fast",
          options: [
            { id: "default", label: "Normal", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
      ],
    });

    const reloaded = openStorage();
    const persisted = await reloaded.get("agent-legacy");

    // An explicit providerOptions key wins over the same featureValues key.
    expect(persisted?.config?.providerOptions).toEqual({
      allowedTools: ["Read"],
      fast_mode: false,
      service_tier: "fast",
    });
    expect(persisted?.config).not.toHaveProperty("featureValues");
    expect(persisted).not.toHaveProperty("features");
    expect(persisted?.controls).toEqual([
      { type: "toggle", key: "fast_mode", label: "Fast mode" },
      {
        type: "select",
        key: "service_tier",
        label: "Speed",
        defaultValue: "default",
        choices: [
          { value: "default", label: "Normal" },
          { value: "fast", label: "Fast" },
        ],
      },
    ]);
  });

  test("applySnapshot stores and reloads a whole tool policy", async () => {
    const toolPolicy = {
      preapproved: [
        { kind: "mcp" as const, server: "hub", tool: "reply" },
        { kind: "tool" as const, name: "Bash" },
      ],
      unmatched: "deny" as const,
      denyMessage: "Nobody is here.",
    };

    await storage.applySnapshot(createManagedAgent({ id: "agent-policy", config: { toolPolicy } }));

    const reloaded = await openStorage().get("agent-policy");
    expect(reloaded?.config?.toolPolicy).toEqual(toolPolicy);
  });

  test.each([
    ["no policy", undefined, []],
    [
      "grants only",
      { preapproved: [{ kind: "mcp" as const, server: "hub", tool: "reply" }] },
      [{ kind: "mcp", server: "hub", tool: "reply" }],
    ],
  ])(
    "keeps refusing a daemon-owned agent stored with %s",
    async (_label, toolPolicy, preapproved) => {
      await storage.applySnapshot(
        createManagedAgent({
          id: "agent-owned",
          owner: { kind: "daemon", daemonId: "daemon", executionId: "execution" },
          config: { toolPolicy },
        }),
      );

      const reloaded = await openStorage().get("agent-owned");
      expect(reloaded?.config?.toolPolicy).toEqual({ preapproved, unmatched: "deny" });
    },
  );

  test("applySnapshot preserves original createdAt timestamp", async () => {
    const agentId = "agent-created-at";
    const firstTimestamp = new Date("2025-01-01T00:00:00.000Z");
    await storage.applySnapshot(createManagedAgent({ id: agentId, createdAt: firstTimestamp }));

    const initialRecord = await storage.get(agentId);
    expect(initialRecord?.createdAt).toBe(firstTimestamp.toISOString());

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        createdAt: new Date("2025-02-01T00:00:00.000Z"),
        updatedAt: new Date("2025-02-01T00:00:00.000Z"),
        lifecycle: "running",
      }),
    );

    const updatedRecord = await storage.get(agentId);
    expect(updatedRecord?.createdAt).toBe(firstTimestamp.toISOString());
    expect(updatedRecord?.lastStatus).toBe("running");
  });

  test("applySnapshot preserves archivedAt (soft-delete) status", async () => {
    const agentId = "agent-archived";
    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "idle",
      }),
    );

    const archivedAt = "2025-01-03T00:00:00.000Z";
    const recordBeforeArchive = await storage.get(agentId);
    expect(recordBeforeArchive).not.toBeNull();
    await storage.upsert({ ...recordBeforeArchive!, archivedAt });

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-04T00:00:00.000Z"),
      }),
    );

    const recordAfterSnapshot = await storage.get(agentId);
    expect(recordAfterSnapshot?.archivedAt).toBe(archivedAt);
  });

  test("stores titles independently of snapshots", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-2",
        provider: "codex",
        cwd: "/tmp/second",
      }),
    );
    await storage.setTitle("agent-2", "Fix Login Bug");

    const current = await storage.get("agent-2");
    expect(current?.title).toBe("Fix Login Bug");

    const reloaded = openStorage();
    const persisted = await reloaded.get("agent-2");
    expect(persisted?.title).toBe("Fix Login Bug");
  });

  test("setTitle throws when the agent record does not exist", async () => {
    await expect(storage.setTitle("missing-agent", "Impossible")).rejects.toThrow(
      "Agent missing-agent not found",
    );
  });

  test("applySnapshot accepts explicit title overrides", async () => {
    const agentId = "agent-override";
    await storage.applySnapshot(createManagedAgent({ id: agentId }), { title: "Provided Title" });

    const record = await storage.get(agentId);
    expect(record?.title).toBe("Provided Title");
  });

  test("applySnapshot preserves custom titles while updating metadata", async () => {
    const agentId = "agent-3";
    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "idle",
        currentModeId: "plan",
      }),
    );
    await storage.setTitle(agentId, "Important Bug Fix");

    await storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        currentModeId: "build",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
    );

    const record = await storage.get(agentId);
    expect(record?.title).toBe("Important Bug Fix");
    expect(record?.lastModeId).toBe("build");
    expect(record?.lastStatus).toBe("running");
  });

  test("applySnapshot projects metadata after in-flight archival writes", async () => {
    const agentId = "agent-pending-write";
    await storage.applySnapshot(createManagedAgent({ id: agentId }));
    const initialRecord = await storage.get(agentId);
    expect(initialRecord).not.toBeNull();

    const archival = storage.upsert({
      ...initialRecord!,
      title: "Generated title",
      archivedAt: "2025-01-03T00:00:00.000Z",
    });
    const snapshot = storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
    );

    await Promise.all([archival, snapshot]);
    const record = await storage.get(agentId);
    expect(record?.title).toBe("Generated title");
    expect(record?.archivedAt).toBe("2025-01-03T00:00:00.000Z");
  });

  test("a failed write does not drop the snapshot queued behind it", async () => {
    const database = openDatabase();
    let failNextWrite = false;
    const controlled = openStorage(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (!failNextWrite) return;
          failNextWrite = false;
          throw new Error("Simulated write failure");
        },
      }),
    );
    const agentId = "agent-poisoned-queue";
    const cwd = "/tmp/b2project";
    await controlled.applySnapshot(createManagedAgent({ id: agentId, cwd }), { title: "Seed" });

    // The first title write fails. The second snapshot queues behind it and must still land.
    failNextWrite = true;
    const first = controlled.applySnapshot(
      createManagedAgent({
        id: agentId,
        cwd,
        lifecycle: "running",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
      { title: "First" },
    );
    const second = controlled.applySnapshot(
      createManagedAgent({
        id: agentId,
        cwd,
        lifecycle: "running",
        updatedAt: new Date("2025-01-03T00:00:00.000Z"),
      }),
      { title: "Second" },
    );

    await expect(first).rejects.toThrow("Simulated write failure");
    await expect(second).resolves.toBeUndefined();
    await controlled.flush();

    await expect(controlled.get(agentId)).resolves.toMatchObject({ title: "Second" });
    const reloaded = await openStorage(database).get(agentId);
    expect(reloaded?.title).toBe("Second");
    expect(reloaded?.lastStatus).toBe("running");
  });

  test("remove completes when the pending write fails and keeps the success-path fence", async () => {
    const database = openDatabase();
    const agentId = "agent-poisoned-remove";
    const cwd = "/tmp/b2removeproject";
    let removeDuringNextWrite = false;
    let removal: Promise<void> | undefined;
    const controlled: AgentStorage = openStorage(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (!removeDuringNextWrite) return;
          removeDuringNextWrite = false;
          removal = controlled.remove(agentId);
          throw new Error("Simulated write failure");
        },
      }),
    );
    await controlled.applySnapshot(createManagedAgent({ id: agentId, cwd }), { title: "Seed" });

    // The doomed write has started before remove() fences, so the fence cannot skip it.
    removeDuringNextWrite = true;
    const failing = controlled.applySnapshot(
      createManagedAgent({ id: agentId, cwd, lifecycle: "running" }),
      { title: "Doomed" },
    );

    await expect(failing).rejects.toThrow("Simulated write failure");
    await expect(removal).resolves.toBeUndefined();
    await expect(controlled.get(agentId)).resolves.toBeNull();

    // remove() never clears the deleting fence, on success either: a later
    // write for the removed id is a no-op, while a new agent id works.
    const record: StoredAgentRecord = {
      id: agentId,
      provider: "codex",
      cwd,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
      labels: {},
    };
    await expect(controlled.upsert(record)).resolves.toBeUndefined();
    await expect(controlled.get(agentId)).resolves.toBeNull();

    await controlled.upsert({ ...record, id: "agent-after-remove" });
    await expect(controlled.get("agent-after-remove")).resolves.toMatchObject({
      id: "agent-after-remove",
    });
    const stored = await readAllTestAgentRecords(openStorage(database));
    expect(stored.map((item) => item.id)).toEqual(["agent-after-remove"]);
  });

  test("listActive returns all unarchived agents including internal ones", async () => {
    // Create a normal agent
    await storage.applySnapshot(
      createManagedAgent({
        id: "normal-agent",
        cwd: "/tmp/project",
      }),
    );

    // Create an internal agent
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    // Registry should return all active agents - filtering is done at the manager level
    const records = await storage.listActive();
    expect(records).toHaveLength(2);
  });

  test("get returns internal agents by ID", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    const record = await storage.get("internal-agent");
    expect(record).not.toBeNull();
    expect(record?.internal).toBe(true);
  });

  test("queries agents by provider session and native handle", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "matching-session",
        provider: "codex",
        persistence: {
          provider: "codex",
          sessionId: "session-1",
          nativeHandle: "thread-1",
        },
      }),
    );
    await storage.applySnapshot(
      createManagedAgent({
        id: "other-session",
        provider: "codex",
        persistence: { provider: "codex", sessionId: "session-2" },
      }),
    );

    await expect(storage.listByProviderSession("codex", "session-1")).resolves.toMatchObject([
      { id: "matching-session" },
    ]);
    await expect(storage.listByProviderSession("codex", "thread-1")).resolves.toMatchObject([
      { id: "matching-session" },
    ]);
  });

  test("queries agents by workspace", async () => {
    await storage.applySnapshot(
      createManagedAgent({ id: "workspace-agent", workspaceId: "workspace-1" }),
    );
    await storage.applySnapshot(
      createManagedAgent({ id: "other-workspace-agent", workspaceId: "workspace-2" }),
    );

    await expect(storage.listByWorkspace("workspace-1")).resolves.toMatchObject([
      { id: "workspace-agent" },
    ]);
  });

  test("internal flag is persisted and reloaded", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "internal-agent",
        cwd: "/tmp/project",
        config: { internal: true },
      }),
      { internal: true },
    );

    // Reload the registry from disk
    const reloaded = openStorage();
    const record = await reloaded.get("internal-agent");
    expect(record?.internal).toBe(true);

    // Registry returns all active agents - filtering happens at manager level
    const records = await reloaded.listActive();
    expect(records).toHaveLength(1);
    expect(records[0]?.internal).toBe(true);
  });

  test("round-trips lastCapabilities, lastAvailableModes, and lastCommands and parses legacy records", async () => {
    const legacyDir = path.join(storagePath, "tmp-legacy");
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(
      path.join(legacyDir, "legacy-agent.json"),
      JSON.stringify({
        id: "legacy-agent",
        provider: "claude",
        cwd: "/tmp/legacy",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
        labels: {},
        metadata: {},
      }),
      "utf8",
    );

    const caps = {
      ...buildDefaultCapabilities(),
      supportsRewindConversation: true,
      supportsRewindFiles: true,
      supportsRewindBoth: true,
    };
    const modes = [{ id: "architect", label: "Architect" }];
    const commands = [
      { name: "plan", description: "Plan carefully", argumentHint: "", kind: "command" as const },
    ];

    await storage.applySnapshot(
      createManagedAgent({
        id: "session-truth-agent",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: caps,
        capabilitiesLoaded: true,
        availableModes: modes,
        availableModesLoaded: true,
        commands,
      }),
    );
    await storage.applySnapshot(
      createManagedAgent({
        id: "zero-modes-unsupported-agent",
        provider: "codex",
        cwd: "/tmp/project",
        capabilities: buildDefaultCapabilities(),
        capabilitiesLoaded: true,
        availableModes: [],
        availableModesLoaded: true,
        commands: null,
      }),
    );

    const reloaded = openStorage();
    const legacy = await reloaded.get("legacy-agent");
    expect(legacy).not.toBeNull();
    expect(legacy?.lastCapabilities).toBeUndefined();
    expect(legacy?.lastAvailableModes).toBeUndefined();
    expect(legacy?.lastCommands).toBeUndefined();

    const truth = await reloaded.get("session-truth-agent");
    expect(truth?.lastCapabilities).toEqual(caps);
    expect(truth?.lastAvailableModes).toEqual(modes);
    expect(truth?.lastCommands).toEqual(commands);

    const zero = await reloaded.get("zero-modes-unsupported-agent");
    expect(zero?.lastAvailableModes).toEqual([]);
    expect(zero?.lastCommands).toBeNull();
  });

  test("mergeStoredAgentSnapshot preserves session truth only for the same provider and never clobbers with unloaded state", async () => {
    const caps = {
      ...buildDefaultCapabilities(),
      supportsRewindConversation: true,
      supportsRewindBoth: true,
    };
    const modes = [{ id: "custom", label: "Custom" }];
    const commands = [{ name: "review", description: "Review", argumentHint: "" }];

    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: caps,
        capabilitiesLoaded: true,
        availableModes: modes,
        availableModesLoaded: true,
        commands,
      }),
    );

    // Same provider with unloaded flags preserves existing last* fields.
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: { ...buildDefaultCapabilities(), supportsRewindConversation: false },
        capabilitiesLoaded: false,
        availableModes: [],
        availableModesLoaded: false,
        commands: undefined,
      }),
    );
    const preserved = await storage.get("agent-merge-truth");
    expect(preserved?.lastCapabilities).toEqual(caps);
    expect(preserved?.lastAvailableModes).toEqual(modes);
    expect(preserved?.lastCommands).toEqual(commands);

    // Same provider with loaded [] / null overwrites existing last* fields.
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: caps,
        capabilitiesLoaded: true,
        availableModes: [],
        availableModesLoaded: true,
        commands: null,
      }),
    );
    const overwritten = await storage.get("agent-merge-truth");
    expect(overwritten?.lastAvailableModes).toEqual([]);
    expect(overwritten?.lastCommands).toBeNull();

    // Restore populated values, then switch provider with unloaded flags: must NOT carry over.
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "claude",
        cwd: "/tmp/project",
        capabilities: caps,
        capabilitiesLoaded: true,
        availableModes: modes,
        availableModesLoaded: true,
        commands,
      }),
    );
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-merge-truth",
        provider: "codex",
        cwd: "/tmp/project",
        capabilities: buildDefaultCapabilities(),
        capabilitiesLoaded: false,
        availableModes: [],
        availableModesLoaded: false,
        commands: undefined,
      }),
    );
    const switched = await storage.get("agent-merge-truth");
    expect(switched?.lastCapabilities).toBeUndefined();
    expect(switched?.lastAvailableModes).toBeUndefined();
    expect(switched?.lastCommands).toBeUndefined();
  });

  test("degrades malformed or future-version session truth caches without hiding the chat record", async () => {
    const dir = path.join(storagePath, "tmp-future");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "future-agent.json"),
      JSON.stringify({
        id: "future-agent",
        provider: "claude",
        cwd: "/tmp/future",
        createdAt: "2025-01-01T00:00:00.000Z",
        updatedAt: "2025-01-01T00:00:00.000Z",
        labels: {},
        metadata: {},
        lastCapabilities: { supportsStreaming: "yes" },
        lastAvailableModes: [{ id: "auto", label: "Auto", permissionTier: "future-tier" }],
        lastCommands: [
          { name: "future", description: "Future cmd", argumentHint: "", kind: "workflow" },
        ],
      }),
      "utf8",
    );

    const reloaded = openStorage();
    const record = await reloaded.get("future-agent");
    expect(record).not.toBeNull();
    expect(record?.id).toBe("future-agent");
    expect(record?.lastCapabilities).toBeUndefined();
    expect(record?.lastAvailableModes).toBeUndefined();
    expect(record?.lastCommands).toEqual([
      { name: "future", description: "Future cmd", argumentHint: "", kind: "command" },
    ]);
  });

  test("clearing a resume keeps the write queued before it and skips records without one", async () => {
    const createdAt = new Date().toISOString();
    const record = parseStoredAgentRecord({
      id: "resuming",
      provider: "codex",
      cwd: storagePath,
      createdAt,
      updatedAt: createdAt,
      resumeOnStartup: true,
    });
    await storage.upsert(record);

    const renamed = storage.upsert({ ...record, title: "Renamed" });
    await Promise.all([renamed, storage.clearResumeOnStartup(record.id)]);

    expect(await storage.get(record.id)).toMatchObject({
      title: "Renamed",
      resumeOnStartup: false,
    });
    const written: string[] = [];
    storage.onRecordChange((change) => written.push(change.next?.id ?? "removed"));
    await storage.clearResumeOnStartup(record.id);
    await storage.clearResumeOnStartup("missing");
    expect(written).toEqual([]);
  });

  test("imports the JSON records once, then moves the directory aside", async () => {
    await writeRecordFile("root.json", { id: "root" });
    await writeRecordFile("project/nested.json", { id: "nested" });
    // Startup never reads an archived agent to drop its resume, so the import does.
    await writeRecordFile("archived.json", {
      id: "archived",
      lastStatus: "closed",
      archivedAt: "2026-01-02T00:00:00.000Z",
      resumeOnStartup: true,
    });
    // Two records for each of two agents: the newer one wins wherever it sorts.
    const older = "2026-01-01T00:00:00.000Z";
    const newer = "2026-02-01T00:00:00.000Z";
    await writeRecordFile("a/first.json", { id: "first", updatedAt: newer, title: "new" });
    await writeRecordFile("b/first.json", { id: "first", updatedAt: older, title: "old" });
    await writeRecordFile("a/last.json", { id: "last", updatedAt: older, title: "old" });
    await writeRecordFile("b/last.json", { id: "last", updatedAt: newer, title: "new" });
    await writeRecordFile("project/.hidden.json", { id: "hidden" });
    await writeRecordFile("project/.nested.json.1.tmp", { id: "leftover" });
    await fs.writeFile(path.join(storagePath, "project", "corrupt.json"), "{not json");
    await fs.mkdir(`${storagePath}.migrated`);

    const imported = await readAllTestAgentRecords(storage);

    expect(imported.map((r) => r.id).sort()).toEqual([
      "archived",
      "first",
      "last",
      "nested",
      "root",
    ]);
    expect((await openStorage().get("archived"))?.resumeOnStartup).toBe(false);
    expect((await storage.get("first"))?.title).toBe("new");
    expect((await storage.get("last"))?.title).toBe("new");
    expect(existsSync(storagePath)).toBe(false);
    expect(readdirSync(`${storagePath}.migrated`)).toEqual([]);
    expect(existsSync(path.join(`${storagePath}.migrated-2`, "project", "corrupt.json"))).toBe(
      true,
    );
  });

  test("resumes an import that stopped between batches", async () => {
    await Promise.all(
      Array.from({ length: 2001 }, (_, index) =>
        writeRecordFile(`agent-${index}.json`, { id: `agent-${index}` }),
      ),
    );
    const database = openDatabase();
    const storedRows = () =>
      database.read((sql) => sql.get<{ count: number }>("SELECT count(*) AS count FROM agents"))!
        .count;
    const interrupted = openStorage(
      interceptDatabase(database, {
        beforeWrite: () => {
          if (storedRows() > 0) throw new Error("Simulated crash");
        },
      }),
    );
    await expect(interrupted.initialize()).rejects.toThrow("Simulated crash");
    expect(storedRows()).toBeGreaterThan(0);
    expect(storedRows()).toBeLessThan(2001);
    expect(existsSync(storagePath)).toBe(true);

    const restarted = openStorage(database);

    expect(await restarted.countAll()).toBe(2001);
    expect(existsSync(`${storagePath}.migrated`)).toBe(true);
  });

  test("never reads the JSON again once the import committed", async () => {
    await writeRecordFile("agent.json", { id: "agent", title: "imported" });
    const database = openDatabase();
    const crashed = openStorage(
      interceptDatabase(database, {
        afterWrite: () => {
          throw new Error("Simulated crash");
        },
      }),
    );
    await expect(crashed.initialize()).rejects.toThrow("Simulated crash");
    await writeRecordFile("agent.json", {
      id: "agent",
      title: "stale",
      updatedAt: "2027-01-01T00:00:00.000Z",
    });

    const restarted = openStorage(database);

    expect((await restarted.get("agent"))?.title).toBe("imported");
    expect(existsSync(storagePath)).toBe(false);
  });

  test("a new home creates no record directory and imports none later", async () => {
    await storage.initialize();
    expect(existsSync(storagePath)).toBe(false);
    await writeRecordFile("late.json", { id: "late" });

    expect(await readAllTestAgentRecords(openStorage())).toEqual([]);
  });

  test("an unchanged record is not written, and later edits to a caller's object are", async () => {
    const database = openDatabase();
    const rowsChanged = () =>
      database.read((sql) => sql.get<{ total: number }>("SELECT total_changes() AS total")!.total);
    const counted = openStorage(database);
    await counted.initialize();
    const record = { ...storedRecord("a"), title: "First" };
    await counted.upsert(record);
    const changes: string[] = [];
    counted.onRecordChange(({ next }) => changes.push(next!.title!));
    const before = rowsChanged();

    await counted.upsert({ ...record });
    await counted.setTitle("a", "First");
    expect(rowsChanged()).toBe(before);

    record.title = "Second";
    expect((await counted.get("a"))?.title).toBe("First");
    await counted.upsert(record);
    expect(changes).toEqual(["Second"]);
  });

  test("clearing an owed resume keeps a rename queued beside it", async () => {
    await storage.upsert({ ...storedRecord("a"), resumeOnStartup: true });
    await storage.upsert(storedRecord("b"));
    const changed: string[] = [];
    storage.onRecordChange(({ next }) => changed.push(next!.id));

    await Promise.all([storage.setTitle("a", "Renamed"), storage.clearResumeOnStartup("a")]);
    await storage.clearResumeOnStartup("a");
    await storage.clearResumeOnStartup("b");
    await storage.clearResumeOnStartup("missing");

    await expect(openStorage().get("a")).resolves.toMatchObject({
      title: "Renamed",
      resumeOnStartup: false,
    });
    expect(changed).toEqual(["a", "a"]);
  });

  test("returns the same record before and after a restart", async () => {
    const { lastStatus: _lastStatus, labels: _labels, ...sparse } = storedRecord("a");
    const unknownField = { config: { title: "Kept", unknown: true } };

    await storage.upsert({ ...sparse, ...unknownField } as unknown as StoredAgentRecord);

    expect(await storage.get("a")).toStrictEqual(await openStorage().get("a"));
  });

  test("keeps NUL bytes and lone surrogates through a restart", async () => {
    const text = "a\u0000b\ud800";
    const record = { ...storedRecord("a"), title: text, metadata: { note: text } };
    await storage.upsert(record);

    await expect(openStorage().get("a")).resolves.toMatchObject(record);
  });

  test("looks agents up by id prefix, title and any number of workspaces", async () => {
    await storage.upsert({ ...storedRecord("abc-1"), title: "Fix", workspaceId: "one" });
    await storage.upsert({
      ...storedRecord("abc-2"),
      workspaceId: "two",
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    await storage.upsert({ ...storedRecord("abc-3"), title: "Fix", internal: true });
    const many = [...Array.from({ length: 17_000 }, (_, index) => `w-${index}`), "one", "two"];

    expect(await storage.listIdsByPrefix("abc")).toEqual(["abc-1", "abc-2"]);
    expect(await storage.listIdsByPrefix("ABC")).toEqual([]);
    expect(await storage.listIdsByPrefix("ABC", { ignoreCase: true })).toEqual(["abc-1", "abc-2"]);
    expect(await storage.listIdsByTitle("Fix")).toEqual(["abc-1"]);
    expect(await storage.listByWorkspaces(many, { includeArchived: true })).toHaveLength(2);
    expect((await storage.listWithoutWorkspaceId()).map((r) => r.id)).toEqual(["abc-3"]);
  });

  test("tells the import picker what agents hold without reading their records", async () => {
    const database = openDatabase();
    const queries: RecordedQuery[] = [];
    const observed = openStorage(
      interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    );
    const archivedAt = "2026-01-02T00:00:00.000Z";
    function agent(id: string, sessionId: string): StoredAgentRecord {
      return { ...storedRecord(id), persistence: { provider: "codex", sessionId } };
    }
    await observed.upsert({
      ...agent("active", "current"),
      persistence: { provider: "codex", sessionId: "current", nativeHandle: "native" },
      previousSessions: [
        { provider: "claude", sessionId: "before", nativeHandle: "both" },
        { provider: "claude", sessionId: "both" },
      ],
    });
    await observed.upsert({ ...agent("background", "plugin"), background: true, archivedAt });
    await observed.upsert({ ...agent("internal", "helper"), internal: true, archivedAt });
    await observed.upsert({ ...agent("restorable", "old"), archivedAt });
    await observed.upsert({
      ...agent("blank-native", "blank"),
      persistence: { provider: "codex", sessionId: "blank", nativeHandle: "" },
    });

    queries.length = 0;
    const holdings = await observed.readImportHoldings(["active", "background", "restorable"]);

    expect(holdings.restorableAgentIds).toEqual(new Set(["restorable"]));
    expect(
      holdings.sessions.map((held) => `${held.provider}:${held.handle}:${held.isSessionId}`).sort(),
    ).toEqual([
      "claude:before:true",
      "claude:both:true",
      "codex:blank:true",
      "codex:current:true",
      "codex:helper:true",
      "codex:native:false",
      "codex:plugin:true",
    ]);
    expect(queries.map((query) => query.sql).join()).not.toContain("record_json");
    // Archived agents the picker offers again are not in the index, so they cost nothing.
    expect(queries.flatMap((query) => queryPlan(database, query))).toContainEqual(
      expect.stringContaining("COVERING INDEX idx_agents_holding_sessions"),
    );
  });

  test("no lookup scans the whole table", async () => {
    const database = openDatabase();
    const queries: RecordedQuery[] = [];
    const observed = openStorage(
      interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    );
    const lookups: Record<string, () => Promise<unknown>> = {
      initialize: () => observed.initialize(),
      get: () => observed.get("a"),
      listByWorkspaces: () => observed.listByWorkspaces(["w"], { includeArchived: true }),
      listHeadsByWorkspaces: () => observed.listHeadsByWorkspaces(["w"]),
      listWithoutWorkspaceId: () => observed.listWithoutWorkspaceId(),
      listArchivedMidTurn: () => observed.listArchivedMidTurn(),
      lastUserMessageAtByWorkspace: () => observed.lastUserMessageAtByWorkspace(["w"]),
      listByProviderSession: () => observed.listByProviderSession("codex", "s"),
      readImportHoldings: () => observed.readImportHoldings(["a"]),
      findByDaemonExecution: () =>
        observed.findByDaemonExecution({ kind: "daemon", daemonId: "d", executionId: "e" }),
      listIdsByTitle: () => observed.listIdsByTitle("t"),
      listIdsByPrefix: () => observed.listIdsByPrefix("p", { ignoreCase: true }),
      queryRows: () =>
        observed.queryRows({
          filter: { archived: "include" },
          order: { kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] },
          limit: 201,
        }),
    };

    const scans: Record<string, string[]> = {};
    for (const [name, lookup] of Object.entries(lookups)) {
      queries.length = 0;
      await lookup();
      expect(queries, name).not.toEqual([]);
      scans[name] = queries.flatMap((query) => tableScans(queryPlan(database, query)));
    }

    expect(scans).toEqual(Object.fromEntries(Object.keys(lookups).map((name) => [name, []])));

    // The latest prompts come from the index alone, also while some agents are excluded.
    queries.length = 0;
    await observed.lastUserMessageAtByWorkspace(["w"], { excludeAgentIds: ["a"] });
    expect(queries.flatMap((query) => queryPlan(database, query))).toContainEqual(
      expect.stringContaining("COVERING INDEX idx_agents_workspace_prompt"),
    );
  });

  test("reads a page of history off its index, before and after a cursor", async () => {
    const database = openDatabase();
    const queries: RecordedQuery[] = [];
    const observed = openStorage(
      interceptDatabase(database, { onQuery: (query) => queries.push(query) }),
    );
    for (const [day, id] of ["a", "b", "c"].entries()) {
      const at = `2026-03-0${day + 1}T00:00:00.000Z`;
      const record = storedRecord(id);
      await observed.upsert({ ...record, workspaceId: "w", updatedAt: at, lastActivityAt: at });
    }
    async function page(after?: AgentQueryPosition) {
      queries.length = 0;
      const batch = await observed.queryRows({
        filter: { archived: "include" },
        order: { kind: "sort", specs: [{ key: "updated_at", direction: "desc" }] },
        after,
        limit: 1,
      });
      return {
        ids: batch.rows.map((row) => row.id),
        next: batch.endPosition,
        plans: queries.map((query) => queryPlan(database, query).join("; ")),
        sql: queries.map((query) => query.sql).join(),
      };
    }

    const first = await page();
    expect(first.ids).toEqual(["c"]);
    if (!first.next) throw new Error("expected a second page");
    const second = await page(first.next);
    expect(second.ids).toEqual(["b"]);

    for (const { plans, sql } of [first, second]) {
      expect(plans).not.toEqual([]);
      for (const plan of plans) {
        expect(plan).toContain("USING INDEX idx_agents_updated");
        expect(plan).not.toContain("TEMP B-TREE");
      }
      expect(
        sql.replace(/json_extract\([^)]*\)/gi, "").replace(/json_type\([^)]*\)/gi, ""),
      ).not.toContain("record_json");
    }
  });

  test("upgrades a database an older daemon made and leaves it readable by one", async () => {
    const file = path.join(tmpDir, "paseo.db");
    const older = { name: "agents", migrations: agentStorageSchema.migrations.slice(0, 1) };
    async function idsIn(schema: typeof agentStorageSchema, write?: string) {
      const database = openDaemonDatabase({ path: file, modules: [schema], logger });
      const opening = new AgentStorage(storagePath, logger, { database });
      if (write) await opening.upsert({ ...storedRecord(write), workspaceId: "w" });
      await opening.flush();
      const rows = readAllDatabaseAgentRecords(database);
      database.close();
      return rows.map((row) => row.id).toSorted();
    }

    expect(await idsIn(older, "before")).toEqual(["before"]);
    expect(await idsIn(agentStorageSchema, "after")).toEqual(["after", "before"]);
    expect(await idsIn(older, "older-again")).toEqual(["after", "before", "older-again"]);
  });

  test("peekSync returns undefined before initialize or after database close, and reads active and archived records synchronously", async () => {
    const database = openDatabase();
    const peekStorage = openStorage(database);

    expect(peekStorage.peekSync("active-1")).toBeUndefined();

    await peekStorage.initialize();
    await peekStorage.upsert({ ...storedRecord("active-1"), workspaceId: "ws-1" });
    await peekStorage.upsert({
      ...storedRecord("archived-1"),
      workspaceId: "ws-1",
      archivedAt: "2026-01-02T00:00:00.000Z",
    });

    expect(peekStorage.peekSync("active-1")?.workspaceId).toBe("ws-1");
    expect(peekStorage.peekSync("archived-1")?.archivedAt).toBe("2026-01-02T00:00:00.000Z");
    expect(peekStorage.peekSync("missing-1")).toBeNull();

    database.close();
    expect(peekStorage.peekSync("archived-1")).toBeUndefined();
  });
});
