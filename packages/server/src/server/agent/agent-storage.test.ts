import { describe, expect, test, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { promises as fs } from "node:fs";
import { Session as InspectorSession } from "node:inspector/promises";
import type { HeapProfiler } from "node:inspector";

import { ZodError } from "zod";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { writeJsonFileAtomic } from "../atomic-file.js";
import { AgentStorage, parseStoredAgentRecord, type StoredAgentRecord } from "./agent-storage.js";
import { buildConfigOverrides, buildSessionConfig } from "../persistence-hooks.js";
import type { ManagedAgent } from "./agent-manager.js";
import type {
  AgentPermissionRequest,
  AgentProvider,
  AgentSession,
  AgentSessionConfig,
} from "./agent-sdk-types.js";

type ManagedAgentOverrides = Omit<
  Partial<ManagedAgent>,
  "config" | "pendingPermissions" | "session" | "activeForegroundTurnId"
> & {
  config?: Partial<AgentSessionConfig>;
  pendingPermissions?: Map<string, AgentPermissionRequest>;
  session?: AgentSession | null;
  activeForegroundTurnId?: string | null;
  runtimeInfo?: ManagedAgent["runtimeInfo"];
  attention?: ManagedAgent["attention"];
};

function buildManagedAgentConfig(
  provider: AgentProvider,
  cwd: string,
  configOverrides: Partial<AgentSessionConfig>,
): AgentSessionConfig {
  const config: AgentSessionConfig = {
    provider,
    cwd,
    title: configOverrides.title,
    modeId: configOverrides.modeId ?? "plan",
    model: configOverrides.model ?? "gpt-5.1",
    thinkingOptionId: configOverrides.thinkingOptionId,
    providerOptions: configOverrides.providerOptions,
    toolPolicy: configOverrides.toolPolicy,
    systemPrompt: configOverrides.systemPrompt,
    mcpServers: configOverrides.mcpServers,
  };
  return config;
}

function buildDefaultCapabilities() {
  return {
    supportsStreaming: true,
    supportsSessionPersistence: true,
    supportsDynamicModes: true,
    supportsMcpServers: true,
    supportsReasoningStream: true,
    supportsToolInvocations: true,
  };
}

function buildDefaultRuntimeInfo(params: {
  provider: AgentProvider;
  config: AgentSessionConfig;
  sessionId: string;
}) {
  return {
    provider: params.provider,
    sessionId: params.sessionId,
    model: params.config.model ?? null,
    modeId: params.config.modeId ?? null,
  };
}

interface ManagedAgentCore {
  provider: AgentProvider;
  cwd: string;
  lifecycle: ManagedAgent["lifecycle"];
  config: AgentSessionConfig;
  session: AgentSession | null;
  activeForegroundTurnId: string | null;
  now: Date;
}

function resolveManagedAgentCore(overrides: ManagedAgentOverrides): ManagedAgentCore {
  const now = overrides.updatedAt ?? new Date("2025-01-01T00:00:00.000Z");
  const provider = overrides.provider ?? "claude";
  const cwd = overrides.cwd ?? "/tmp/project";
  const lifecycle = overrides.lifecycle ?? "idle";
  const config = buildManagedAgentConfig(provider, cwd, overrides.config ?? {});
  const session = lifecycle === "closed" ? null : (overrides.session ?? ({} as AgentSession));
  const activeForegroundTurnId =
    overrides.activeForegroundTurnId ?? (lifecycle === "running" ? "test-turn-id" : null);
  return { provider, cwd, lifecycle, config, session, activeForegroundTurnId, now };
}

function createManagedAgent(overrides: ManagedAgentOverrides = {}): ManagedAgent {
  const core = resolveManagedAgentCore(overrides);
  return {
    id: overrides.id ?? "agent-test",
    provider: core.provider,
    cwd: core.cwd,
    workspaceId: overrides.workspaceId,
    session: core.session,
    capabilities: overrides.capabilities ?? buildDefaultCapabilities(),
    capabilitiesLoaded: overrides.capabilitiesLoaded,
    config: core.config,
    lifecycle: core.lifecycle,
    createdAt: overrides.createdAt ?? core.now,
    updatedAt: overrides.updatedAt ?? core.now,
    availableModes: overrides.availableModes ?? [],
    availableModesLoaded: overrides.availableModesLoaded,
    commands: overrides.commands,
    currentModeId: overrides.currentModeId ?? core.config.modeId ?? null,
    pendingPermissions: overrides.pendingPermissions ?? new Map<string, AgentPermissionRequest>(),
    activeForegroundTurnId: core.activeForegroundTurnId,
    foregroundTurnWaiters: new Set(),
    unsubscribeSession: null,
    timeline: overrides.timeline ?? [],
    attention: overrides.attention ?? { requiresAttention: false },
    runtimeInfo:
      overrides.runtimeInfo ??
      buildDefaultRuntimeInfo({
        provider: core.provider,
        config: core.config,
        sessionId: overrides.sessionId ?? "session-123",
      }),
    persistence: overrides.persistence ?? null,
    lastUserMessageAt: overrides.lastUserMessageAt ?? core.now,
    lastUsage: overrides.lastUsage,
    sessionMetrics: overrides.sessionMetrics,
    lastError: overrides.lastError,
    owner: overrides.owner,
  };
}

function findRecordFile(baseDir: string, agentId: string): string {
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    const candidate = path.join(baseDir, entry.name, `${agentId}.json`);
    if (entry.isDirectory() && existsSync(candidate)) return candidate;
  }
  throw new Error(`No stored record for ${agentId}`);
}

describe("AgentStorage", () => {
  let tmpDir: string;
  let storagePath: string;
  let storage: AgentStorage;
  const logger = createTestLogger();

  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(os.tmpdir(), "agent-registry-"));
    storagePath = path.join(tmpDir, "agents");
    storage = new AgentStorage(storagePath, logger);
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("preserves records after saving and reloading a directory with different capitalization", async () => {
    const cwd = path.join(tmpDir, "Work");
    const alternateCwd = path.join(tmpDir, "work");
    await fs.mkdir(cwd);
    const needsAlias = !existsSync(alternateCwd);
    if (needsAlias) await fs.symlink(cwd, alternateCwd, "junction");
    const timestamp = "2026-01-01T00:00:00.000Z";
    const first = {
      id: "first",
      provider: "codex",
      cwd,
      workspaceId: "one",
      createdAt: timestamp,
      updatedAt: timestamp,
      labels: {},
    };
    const second = { ...first, id: "second", workspaceId: "two" };
    await storage.upsert(first);
    await storage.upsert(second);

    // An existing record can use one cwd spelling in JSON and another in its path.
    const recordPath = findRecordFile(storagePath, first.id);
    if (needsAlias) {
      // Exercise the same on-disk alias on case-sensitive CI filesystems.
      const recordDir = path.dirname(recordPath);
      await fs.symlink(recordDir, recordDir.replace(/Work$/, "work"), "junction");
    }
    await fs.writeFile(recordPath, JSON.stringify({ ...first, cwd: alternateCwd }));
    const loaded = new AgentStorage(storagePath, logger);
    const saved = { ...first, cwd: alternateCwd, title: "Updated conversation" };
    await loaded.upsert(saved);

    const restarted = new AgentStorage(storagePath, logger);
    await expect(restarted.listByWorkspace("one")).resolves.toMatchObject([saved]);
    await expect(restarted.listByWorkspace("two")).resolves.toMatchObject([second]);
    expect((await fs.readdir(path.dirname(recordPath))).sort()).toEqual([
      `${first.id}.json`,
      `${second.id}.json`,
    ]);
  });

  test("removes the previous record file when the cwd moves to a distinct directory", async () => {
    const id = "moved-agent";
    await storage.applySnapshot(createManagedAgent({ id, cwd: "/tmp/first-project" }));
    const previousPath = findRecordFile(storagePath, id);
    await storage.applySnapshot(createManagedAgent({ id, cwd: "/tmp/second-project" }));

    expect(existsSync(previousPath)).toBe(false);
    await expect(new AgentStorage(storagePath, logger).get(id)).resolves.toMatchObject({
      id,
      cwd: "/tmp/second-project",
    });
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
    const reloaded = new AgentStorage(storagePath, createTestLogger());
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
      lastStatus: "idle",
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
    expect(await storage.listAll()).toHaveLength(2048);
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

    const records = await storage.listAll();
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

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const [persisted] = await reloaded.listAll();
    expect(persisted.cwd).toBe("/tmp/project");
    expect(persisted.config?.providerOptions).toEqual({ allowedTools: ["Read"] });
  });

  test("applySnapshot stores and reloads composer values as providerOptions", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "agent-provider-options",
        config: { providerOptions: { fast_mode: true } },
      }),
    );

    const reloaded = new AgentStorage(storagePath, createTestLogger());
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

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    expect((await reloaded.get("agent-metrics"))?.sessionMetrics).toEqual(sessionMetrics);

    await reloaded.applySnapshot(createManagedAgent({ id: "agent-metrics" }));
    const cleared = new AgentStorage(storagePath, createTestLogger());
    expect(await cleared.get("agent-metrics")).not.toHaveProperty("sessionMetrics");
  });

  test("a record stored with featureValues loads them in providerOptions", async () => {
    await storage.applySnapshot(createManagedAgent({ id: "agent-legacy" }));
    const file = findRecordFile(storagePath, "agent-legacy");
    const stored = JSON.parse(await fs.readFile(file, "utf8"));
    stored.config.providerOptions = { allowedTools: ["Read"], fast_mode: false };
    stored.config.featureValues = { fast_mode: true, service_tier: "fast" };
    delete stored.controls;
    stored.features = [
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
    ];
    await fs.writeFile(file, JSON.stringify(stored));

    const reloaded = new AgentStorage(storagePath, createTestLogger());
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

    await reloaded.applySnapshot(createManagedAgent({ id: "agent-legacy" }));
    const rewritten = JSON.parse(await fs.readFile(file, "utf8"));
    expect(rewritten.config).not.toHaveProperty("featureValues");
    expect(rewritten).not.toHaveProperty("features");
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

    const reloaded = await new AgentStorage(storagePath, logger).get("agent-policy");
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

      const reloaded = await new AgentStorage(storagePath, logger).get("agent-owned");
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

    const reloaded = new AgentStorage(storagePath, createTestLogger());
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

    let releasePendingWrite: (() => void) | null = null;
    const pendingWrite = new Promise<void>((resolve) => {
      releasePendingWrite = resolve;
    });

    const storageInternals = storage as unknown as {
      pendingWrites: Map<string, Promise<void>>;
      cache: Map<string, unknown>;
    };
    storageInternals.pendingWrites.set(agentId, pendingWrite);

    const applySnapshotPromise = storage.applySnapshot(
      createManagedAgent({
        id: agentId,
        lifecycle: "running",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
    );

    storageInternals.cache.set(agentId, {
      ...initialRecord!,
      title: "Generated title",
      archivedAt: "2025-01-03T00:00:00.000Z",
    });
    releasePendingWrite?.();

    await applySnapshotPromise;
    const record = await storage.get(agentId);
    expect(record?.title).toBe("Generated title");
    expect(record?.archivedAt).toBe("2025-01-03T00:00:00.000Z");
  });

  // Regression seam for queue-poisoning: a writer whose next write can be
  // gated. `gateNextWrite()` arms ONE write: its `started` promise resolves
  // when that write begins (never on earlier seed writes), and the write
  // stays pending until the test calls `fail()` (rejects it) or `release()`
  // (lets it land through the real atomic writer). Tests therefore observe
  // and control the exact interleaving instead of racing microtasks.
  function createControlledWriter() {
    interface GatedWrite {
      started: Promise<void>;
      fail: () => void;
      release: () => void;
    }
    let armed: {
      started: PromiseWithResolvers<void>;
      pending: PromiseWithResolvers<void>;
    } | null = null;
    return {
      gateNextWrite(): GatedWrite {
        const started = Promise.withResolvers<void>();
        const pending = Promise.withResolvers<void>();
        armed = { started, pending };
        return {
          started: started.promise,
          fail: () => pending.reject(new Error("Simulated write failure")),
          release: () => pending.resolve(),
        };
      },
      writeRecord: async (filePath: string, record: StoredAgentRecord) => {
        if (armed) {
          const current = armed;
          armed = null;
          current.started.resolve();
          await current.pending.promise;
        }
        await writeJsonFileAtomic(filePath, record);
      },
    };
  }

  test("a failed write does not drop the snapshot queued behind it", async () => {
    const writer = createControlledWriter();
    const controlled = new AgentStorage(storagePath, logger, { writeRecord: writer.writeRecord });
    const agentId = "agent-poisoned-queue";
    const cwd = "/tmp/b2project";
    await controlled.applySnapshot(createManagedAgent({ id: agentId, cwd }), { title: "Seed" });

    // Gate the FIRST title write: it starts, stays pending, then fails. The
    // second snapshot queues behind it and must still land.
    const gated = writer.gateNextWrite();
    const first = controlled.applySnapshot(
      createManagedAgent({
        id: agentId,
        cwd,
        lifecycle: "running",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
      { title: "First" },
    );
    await gated.started;
    const second = controlled.applySnapshot(
      createManagedAgent({
        id: agentId,
        cwd,
        lifecycle: "running",
        updatedAt: new Date("2025-01-03T00:00:00.000Z"),
      }),
      { title: "Second" },
    );

    gated.fail();
    await expect(first).rejects.toThrow("Simulated write failure");
    await expect(second).resolves.toBeUndefined();
    await controlled.flush();

    await expect(controlled.get(agentId)).resolves.toMatchObject({ title: "Second" });
    const reloaded = await new AgentStorage(storagePath, logger).get(agentId);
    expect(reloaded?.title).toBe("Second");
    expect(reloaded?.lastStatus).toBe("running");
  });

  test("remove completes when the pending write fails and keeps the success-path fence", async () => {
    const writer = createControlledWriter();
    const controlled = new AgentStorage(storagePath, logger, { writeRecord: writer.writeRecord });
    const agentId = "agent-poisoned-remove";
    const cwd = "/tmp/b2removeproject";
    await controlled.applySnapshot(createManagedAgent({ id: agentId, cwd }), { title: "Seed" });
    const recordPath = findRecordFile(storagePath, agentId);

    // The doomed write STARTS (already inside the writer) before remove()
    // fences: the fence cannot skip it, so it runs to its rejection and
    // remove()'s caught tail must absorb it. Restoring the old uncaught
    // wait here makes remove() reject and this test fail.
    const gated = writer.gateNextWrite();
    const failing = controlled.applySnapshot(
      createManagedAgent({
        id: agentId,
        cwd,
        lifecycle: "running",
        updatedAt: new Date("2025-01-02T00:00:00.000Z"),
      }),
      { title: "Doomed" },
    );
    await gated.started;

    const failingRejects = expect(failing).rejects.toThrow("Simulated write failure");
    const removal = controlled.remove(agentId);
    gated.fail();

    await failingRejects;
    await expect(removal).resolves.toBeUndefined();

    expect(existsSync(recordPath)).toBe(false);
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
    expect(existsSync(recordPath)).toBe(false);

    await controlled.upsert({ ...record, id: "agent-after-remove" });
    await expect(controlled.get("agent-after-remove")).resolves.toMatchObject({
      id: "agent-after-remove",
    });
    expect(() => findRecordFile(storagePath, "agent-after-remove")).not.toThrow();
  });

  test("list returns all agents including internal ones", async () => {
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

    // Registry should return all agents - filtering is done at the manager level
    const records = await storage.listAll();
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
    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const record = await reloaded.get("internal-agent");
    expect(record?.internal).toBe(true);

    // Registry returns all agents - filtering happens at manager level
    const records = await reloaded.listAll();
    expect(records).toHaveLength(1);
    expect(records[0]?.internal).toBe(true);
  });

  test("Windows drive-letter paths produce valid directory names", async () => {
    await storage.applySnapshot(
      createManagedAgent({
        id: "win-agent",
        cwd: "D:\\Users\\dev\\MyProject",
      }),
    );

    const record = await storage.get("win-agent");
    expect(record).not.toBeNull();

    // The persisted directory must not contain a colon (invalid on Windows)
    const dirs = readdirSync(storagePath);
    expect(dirs).toHaveLength(1);
    expect(dirs[0]).not.toContain(":");
    expect(dirs[0]).toBe("D-Users-dev-MyProject");
  });

  test("remove deletes all duplicate record files across project directories", async () => {
    const agentId = "agent-duplicate";

    // Create a valid record file in two different project directories to simulate
    // storage migrations/duplication. Only one copy will be referenced in-memory,
    // but deletion should remove *all* copies on disk.
    const recordA = await (async () => {
      await storage.applySnapshot(
        createManagedAgent({
          id: agentId,
          cwd: "/tmp/project-a",
          provider: "codex",
        }),
      );
      const record = await storage.get(agentId);
      expect(record).not.toBeNull();
      return record!;
    })();

    const projectDirB = path.join(storagePath, "tmp-project-b");
    await fs.mkdir(projectDirB, { recursive: true });
    const duplicatePathB = path.join(projectDirB, `${agentId}.json`);
    await fs.writeFile(
      duplicatePathB,
      JSON.stringify({ ...recordA, cwd: "/tmp/project-b" }, null, 2),
      "utf8",
    );

    // Force a reload so the registry has to discover from disk (and may choose either copy).
    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const before = await reloaded.listAll();
    expect(before.map((r) => r.id)).toContain(agentId);

    await reloaded.remove(agentId);

    const hasAnyRecordFile = async () => {
      const projects = await fs
        .readdir(storagePath, { withFileTypes: true })
        .catch(() => [] as Awaited<ReturnType<typeof fs.readdir>>);
      const exists = await Promise.all(
        projects
          .filter((project) => project.isDirectory())
          .map(async (project) => {
            const candidate = path.join(storagePath, project.name, `${agentId}.json`);
            try {
              await fs.access(candidate);
              return true;
            } catch {
              return false;
            }
          }),
      );
      return exists.some((present) => present);
    };

    expect(await hasAnyRecordFile()).toBe(false);

    const afterReload = new AgentStorage(storagePath, createTestLogger());
    const after = await afterReload.listAll();
    expect(after.some((r) => r.id === agentId)).toBe(false);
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

    const reloaded = new AgentStorage(storagePath, createTestLogger());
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

    const reloaded = new AgentStorage(storagePath, createTestLogger());
    const record = await reloaded.get("future-agent");
    expect(record).not.toBeNull();
    expect(record?.id).toBe("future-agent");
    expect(record?.lastCapabilities).toBeUndefined();
    expect(record?.lastAvailableModes).toBeUndefined();
    expect(record?.lastCommands).toEqual([
      { name: "future", description: "Future cmd", argumentHint: "", kind: "command" },
    ]);
  });
});

describe("parseStoredAgentRecord structural validator parity", () => {
  const minimalBase = {
    id: "agent-1",
    provider: "claude",
    cwd: "/tmp/repo",
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
  };

  test("keeps the fields that have no hand-written validator", () => {
    const parsed = parseStoredAgentRecord({
      ...minimalBase,
      lastSettledTurnId: "turn-1",
      archivedQueueIds: ["message-1"],
      lastCommands: [{ name: "plan", description: "Plan", argumentHint: "", kind: "command" }],
    });
    expect(parsed.lastSettledTurnId).toBe("turn-1");
    expect(parsed.archivedQueueIds).toEqual(["message-1"]);
    expect(parsed.lastCommands?.[0]?.name).toBe("plan");
    expect(() => parseStoredAgentRecord({ ...minimalBase, archivedQueueIds: [""] })).toThrow(
      ZodError,
    );
  });

  test("fills defaults and preserves missing optional fields", () => {
    const parsed = parseStoredAgentRecord(minimalBase);
    expect(parsed).toEqual({
      ...minimalBase,
      labels: {},
      metadata: {},
      lastStatus: "closed",
      config: undefined,
    });
    expect("config" in parsed).toBe(true);
    expect("controls" in parsed).toBe(false);
    expect("workspaceId" in parsed).toBe(false);
  });

  test("strips unknown keys at top-level and nested objects", () => {
    const parsed = parseStoredAgentRecord({
      ...minimalBase,
      unknownTopLevel: "drop-me",
      config: {
        model: "claude-sonnet-4-6",
        unknownConfigKey: 123,
      },
      runtimeInfo: {
        provider: "claude",
        sessionId: "sess-1",
        unknownRuntimeKey: true,
      },
      persistence: {
        provider: "claude",
        sessionId: "sess-1",
        unknownPersistenceKey: "drop",
      },
      previousSessions: [{ provider: "claude", sessionId: "prev-1", extraKey: 42 }],
      controls: [{ type: "toggle", key: "fast", label: "Fast", extraControlKey: "drop" }],
      sessionMetrics: [{ label: "Tokens", value: "100", extraMetricKey: "drop" }],
      owner: { kind: "daemon", daemonId: "d1", executionId: "e1", extraOwnerKey: "drop" },
    });

    expect("unknownTopLevel" in parsed).toBe(false);
    expect("unknownConfigKey" in (parsed.config ?? {})).toBe(false);
    expect("unknownRuntimeKey" in (parsed.runtimeInfo ?? {})).toBe(false);
    expect("unknownPersistenceKey" in (parsed.persistence ?? {})).toBe(false);
    expect("extraKey" in (parsed.previousSessions?.[0] ?? {})).toBe(false);
    expect("extraControlKey" in (parsed.controls?.[0] ?? {})).toBe(false);
    expect("extraMetricKey" in (parsed.sessionMetrics?.[0] ?? {})).toBe(false);
    expect("extraOwnerKey" in (parsed.owner ?? {})).toBe(false);
  });

  test("folds legacy featureValues, features, and daemon-owned toolPolicy defaults", () => {
    const parsedLegacy = parseStoredAgentRecord({
      ...minimalBase,
      config: {
        model: "gpt-5",
        featureValues: { fast_mode: true, shared: "from-legacy" },
        providerOptions: { shared: "from-options", explicit: 1 },
      },
      features: [
        { type: "toggle", id: "fast_mode", label: "Fast", value: true },
        {
          type: "select",
          id: "effort",
          label: "Effort",
          desktopTrigger: "icon",
          value: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true, description: "Deep" },
          ],
        },
      ],
      owner: { kind: "daemon", daemonId: "daemon-1", executionId: "exec-1" },
    });

    expect(parsedLegacy.config).toEqual({
      model: "gpt-5",
      providerOptions: { fast_mode: true, shared: "from-options", explicit: 1 },
      toolPolicy: { preapproved: [], unmatched: "deny" },
    });
    expect("featureValues" in (parsedLegacy.config ?? {})).toBe(false);
    expect("features" in parsedLegacy).toBe(false);
    expect(parsedLegacy.controls).toEqual([
      { type: "toggle", key: "fast_mode", label: "Fast" },
      {
        type: "select",
        key: "effort",
        label: "Effort",
        desktopTrigger: "icon",
        defaultValue: "high",
        choices: [
          { value: "low", label: "Low" },
          { value: "high", label: "High", description: "Deep" },
        ],
      },
    ]);
  });

  test("falls back to ZodError on malformed records and strict toolPolicy keys", () => {
    const malformedInputs: unknown[] = [
      null,
      [],
      "not-an-object",
      { ...minimalBase, id: 123 },
      { ...minimalBase, lastStatus: "invalid-status" },
      { ...minimalBase, labels: { a: 42 } },
      { ...minimalBase, attentionReason: "unknown-reason" },
      {
        ...minimalBase,
        config: {
          toolPolicy: { preapproved: [], extraStrictKey: true },
        },
      },
      {
        ...minimalBase,
        config: {
          toolPolicy: {
            preapproved: [{ kind: "tool", name: "bash", unexpected: 1 }],
          },
        },
      },
      {
        ...minimalBase,
        controls: [{ type: "select", key: "k", label: "L", choices: "not-array" }],
      },
      {
        ...minimalBase,
        sessionMetrics: [{ label: "Tokens", value: "10", tone: "invalid" }],
      },
      {
        ...minimalBase,
        owner: { kind: "unknown", daemonId: "d1", executionId: "e1" },
      },
    ];

    for (const input of malformedInputs) {
      expect(() => parseStoredAgentRecord(input)).toThrow(ZodError);
    }
  });
});
