import { describe, expect, it } from "vitest";
import type { WorkspaceDescriptorPayload } from "@getpaseo/protocol/messages";
import {
  normalizeProjectDescriptor,
  normalizeWorkspaceDescriptor,
  type Agent,
} from "@/stores/session-store";
import type { AgentToolCallData, StreamItem } from "@/types/stream";
import { normalizeAgentSnapshot } from "@/utils/agent-snapshots";
import {
  createPluginAgentSnapshot,
  createPluginWorkspaceSnapshot,
} from "@/plugins/client-state/snapshots";
import { ReplicaCache } from ".";
import type { DirectoryCheckpoint } from "@/runtime/replica-cache";
import { replicaPayloadBytes } from "./payload-bytes";
import type {
  ReplicaHostIndex,
  ReplicaRow,
  ReplicaRowChanges,
  ReplicaRowSize,
  ReplicaRowStore,
} from "./row-store";

import { createDeferred as deferred } from "@/test-utils/deferred";

const SERVER_ID = "cached-host";
const ACCOUNTS = [
  { id: "owner", service: false, label: "Mo", avatarRevision: null },
  { id: "ci", service: true, label: "CI", avatarRevision: "custom:ci-1" },
];

class MemoryStorage implements ReplicaRowStore {
  readonly rows = new Map<string, ReplicaRow>();
  readonly changes: ReplicaRowChanges[] = [];
  readonly reads: Array<{
    serverId: string;
    kinds: readonly ReplicaRow["kind"][];
    ids?: readonly string[];
  }> = [];
  writes = 0;
  cleanups = 0;
  nextWriteFailure: Error | null = null;
  persistentWriteFailure: Error | null = null;
  readGate: Promise<void> | null = null;
  onRead: (() => void) | null = null;
  /** Throws once a read goes past this count, so a non-terminating read loop fails the test. */
  readLimit: number | null = null;
  /** Awaited before the store indexes every row or deletes a host, so a test can interleave there. */
  beforeReadIndex: (() => Promise<void>) | null = null;
  beforeDeleteHost: (() => Promise<void>) | null = null;

  private key(row: Pick<ReplicaRow, "serverId" | "kind" | "id">): string {
    return `${row.serverId}:${row.kind}:${row.id}`;
  }

  replace(row: ReplicaRow): void {
    this.rows.set(this.key(row), row);
  }

  async open(): Promise<void> {}

  async read(
    serverId: string,
    kinds: readonly ReplicaRow["kind"][],
    ids?: readonly string[],
  ): Promise<ReplicaRow[]> {
    this.reads.push({ serverId, kinds, ...(ids ? { ids } : {}) });
    if (this.readLimit !== null && this.reads.length > this.readLimit) {
      throw new Error(
        `replica cache read ${this.reads.length} passed the limit of ${this.readLimit}`,
      );
    }
    this.onRead?.();
    await this.readGate;
    const acceptedKinds = new Set(kinds);
    const acceptedIds = ids ? new Set(ids) : null;
    return [...this.rows.values()].filter(
      (row) =>
        row.serverId === serverId &&
        acceptedKinds.has(row.kind) &&
        (!acceptedIds || acceptedIds.has(row.id)),
    );
  }

  async readIndex(): Promise<ReplicaHostIndex[]> {
    await this.beforeReadIndex?.();
    const hosts = new Map<string, ReplicaRowSize[]>();
    for (const { serverId, kind, id, payload } of this.rows.values()) {
      const rows = hosts.get(serverId) ?? [];
      rows.push({ serverId, kind, id, bytes: replicaPayloadBytes(payload) });
      hosts.set(serverId, rows);
    }
    return [...hosts].map(([serverId, rows]) => ({ serverId, rows }));
  }

  async apply(changes: ReplicaRowChanges): Promise<void> {
    this.writes += 1;
    if (this.persistentWriteFailure) throw this.persistentWriteFailure;
    if (this.nextWriteFailure) {
      const error = this.nextWriteFailure;
      this.nextWriteFailure = null;
      throw error;
    }
    this.changes.push(changes);
    for (const key of changes.deletes) this.rows.delete(this.key(key));
    for (const row of changes.upserts) this.rows.set(this.key(row), row);
  }

  async deleteHost(serverId: string): Promise<void> {
    await this.beforeDeleteHost?.();
    for (const [key, row] of this.rows) if (row.serverId === serverId) this.rows.delete(key);
  }

  async renameHost(oldServerId: string, newServerId: string): Promise<void> {
    for (const [key, row] of this.rows) {
      if (row.serverId !== oldServerId) continue;
      this.rows.delete(key);
      const renamed = { ...row, serverId: newServerId };
      this.rows.set(this.key(renamed), renamed);
    }
  }

  async clear(): Promise<void> {
    this.rows.clear();
  }
}

const noLegacyCleanup = { clearLegacyCache: async () => undefined };

function createCache(storage: MemoryStorage, maxBytes?: number): ReplicaCache {
  const cache = new ReplicaCache(storage, {
    ...noLegacyCleanup,
    ...(maxBytes ? { maxBytes } : {}),
  });
  cache.setHosts([SERVER_ID]);
  return cache;
}

function requireTimelineRow(storage: MemoryStorage): ReplicaRow {
  const row = [...storage.rows.values()].find((candidate) => candidate.kind === "timeline");
  if (!row) throw new Error("timeline row was not written");
  return row;
}

function agent(id = "agent-1"): Agent {
  return {
    ...normalizeAgentSnapshot(
      {
        id,
        provider: "codex",
        cwd: "/repo/paseo",
        workspaceId: "workspace-1",
        model: null,
        createdAt: "2026-07-18T08:00:00.000Z",
        updatedAt: "2026-07-18T08:01:00.000Z",
        lastUserMessageAt: "2026-07-18T08:01:00.000Z",
        status: "idle",
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: true,
          supportsMcpServers: true,
          supportsReasoningStream: true,
          supportsToolInvocations: true,
        },
        currentModeId: null,
        availableModes: [],
        pendingPermissions: [],
        persistence: null,
        title: "Cached agent",
        labels: {},
        metadata: {},
      },
      SERVER_ID,
    ),
    projectPlacement: null,
  };
}

function richAgent(id = "agent-1"): Agent {
  return {
    ...agent(id),
    model: "gpt-5",
    thinkingOptionId: "high",
    currentModeId: "auto",
    capabilities: {
      ...agent(id).capabilities,
      supportsRewindConversation: true,
      supportsRewindFiles: true,
      supportsRewindBoth: true,
    },
    availableModes: [
      {
        id: "auto",
        label: "Auto",
        description: "Balanced approvals",
        icon: "sparkles",
        colorTier: "default",
        isUnattended: false,
      },
      {
        id: "full-access",
        label: "Full access",
        isUnattended: true,
      },
    ],
    controls: [
      {
        type: "toggle",
        key: "fast",
        label: "Fast mode",
        description: "Prefer lower latency",
        tooltip: "Uses fast tier",
        icon: "bolt",
        defaultValue: false,
      },
      {
        type: "select",
        key: "effort",
        label: "Effort",
        desktopTrigger: "label",
        defaultValue: "medium",
        choices: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium", description: "Default effort" },
          { value: "high", label: "High" },
        ],
      },
    ],
    options: {
      fast: true,
      effort: "high",
      cleared: null,
      nested: { enabled: true },
    },
    runtimeInfo: {
      provider: "codex",
      sessionId: "sess-1",
      model: "gpt-5",
      thinkingOptionId: "high",
      modeId: "auto",
      extra: { runtimeModel: "gpt-5-codex" },
    },
  };
}

function workspacePayload(): WorkspaceDescriptorPayload {
  return {
    id: "workspace-1",
    projectId: "project-1",
    projectDisplayName: "Paseo",
    projectRootPath: "/repo/paseo",
    workspaceDirectory: "/repo/paseo",
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: "main",
    status: "running",
    statusEnteredAt: "2026-07-18T08:00:00.000Z",
    activityAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
  };
}

function timelineItem(text = "Cached"): StreamItem {
  return {
    kind: "assistant_message",
    id: "message-1",
    text,
    timestamp: new Date("2026-07-18T08:02:00.000Z"),
    timelineCursor: { epoch: "epoch-1", seq: 12, anchorSeq: 12 },
  };
}

function directory(
  checkpoint: DirectoryCheckpoint = { agents: { generation: "g", afterSeq: 12 } },
) {
  const cachedAgent = agent();
  const workspace = normalizeWorkspaceDescriptor(workspacePayload());
  const project = normalizeProjectDescriptor({
    projectId: "project-1",
    projectDisplayName: "Paseo",
    projectRootPath: "/repo/paseo",
    projectKind: "git",
  });
  return {
    agents: new Map([[cachedAgent.id, cachedAgent]]),
    workspaces: new Map([[workspace.id, workspace]]),
    projects: new Map([[project.projectId, project]]),
    checkpoint,
  };
}

function timeline(text = "Cached") {
  return {
    agentId: "agent-1",
    items: [timelineItem(text)],
    range: { epoch: "epoch-1", startSeq: 1, endSeq: 12 },
    hasOlder: true,
  };
}

async function cacheMultiByteTimelineAfterOtherHost(
  storage: MemoryStorage,
  maxBytes?: number,
): Promise<void> {
  const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes });
  cache.setHosts([SERVER_ID, "other-host"]);
  cache.commitTimeline("other-host", "agent-1", timeline("other host"));
  await cache.flush();
  cache.commitTimeline(SERVER_ID, "agent-1", timeline(`plain café 日本語 ${"🙂".repeat(50)}`));
  await cache.flush();
}

it("keeps the unsettled turn with the cached messages", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const cached = {
    ...timeline(),
    unsettledTurn: { startedAt: new Date("2026-08-26T09:59:00.000Z"), turnId: "turn-1" },
  };
  writer.commitTimeline(SERVER_ID, "agent-1", cached);
  await writer.flush();

  expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toEqual(cached);
});

function commitDirectory(
  cache: ReplicaCache,
  serverId: string,
  value: ReturnType<typeof directory>,
): void {
  cache.commitDirectoryMutations(
    serverId,
    [
      ...Array.from(value.agents.values(), (cachedAgent) => ({
        kind: "agent" as const,
        type: "upsert" as const,
        id: cachedAgent.id,
        value: cachedAgent,
      })),
      ...Array.from(value.workspaces.values(), (workspace) => ({
        kind: "workspace" as const,
        type: "upsert" as const,
        id: workspace.id,
        value: workspace,
      })),
      ...Array.from(value.projects.values(), (project) => ({
        kind: "project" as const,
        type: "upsert" as const,
        id: project.projectId,
        value: project,
      })),
    ],
    value.checkpoint,
  );
}

function deleteDirectory(cache: ReplicaCache, serverId: string): void {
  cache.commitDirectoryMutations(serverId, [
    { kind: "agent", type: "delete", id: "agent-1" },
    { kind: "workspace", type: "delete", id: "workspace-1" },
    { kind: "project", type: "delete", id: "project-1" },
  ]);
}

async function cacheWithoutBackgroundVisibility() {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const checkpoint = {
    agents: { generation: "g", afterSeq: 12 },
    projects: { generation: "g", afterSeq: 4 },
    workspaces: { generation: "g", afterSeq: 8 },
  };
  const baseline = directory(checkpoint);
  commitDirectory(writer, SERVER_ID, baseline);
  writer.commitTimeline(SERVER_ID, "agent-1", timeline());
  await writer.flush();
  const key = `${SERVER_ID}:workspace:workspace-1`;
  const row = storage.rows.get(key)!;
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  delete payload.background;
  storage.rows.set(key, { ...row, payload: JSON.stringify(payload) });

  return { storage, baseline, reader: createCache(storage) };
}

async function expectLegacyWorkspaceRefresh({
  storage,
  baseline,
  reader,
}: Awaited<ReturnType<typeof cacheWithoutBackgroundVisibility>>): Promise<void> {
  const restored = await reader.readDirectory(SERVER_ID);
  expect(restored.workspaces.size).toBe(0);
  expect(restored.checkpoint).toEqual({
    agents: baseline.checkpoint.agents,
    projects: baseline.checkpoint.projects,
  });
  expect(restored.agents).toEqual(baseline.agents);
  expect(restored.projects).toEqual(baseline.projects);
  expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
  expect((await createCache(storage).readDirectory(SERVER_ID)).checkpoint).toEqual(
    restored.checkpoint,
  );

  baseline.workspaces.set(
    "workspace-1",
    normalizeWorkspaceDescriptor({ ...workspacePayload(), background: true }),
  );
  reader.replaceDirectoryBaseline(SERVER_ID, baseline);
  await reader.flush();
  const refreshed = await createCache(storage).readDirectory(SERVER_ID);
  expect(refreshed.workspaces.get("workspace-1")?.background).toBe(true);
  expect(refreshed.checkpoint).toEqual(baseline.checkpoint);
}

describe("ReplicaCache", () => {
  function turnItems(turnId: string, fromSeq: number, count: number, text?: string): StreamItem[] {
    return Array.from({ length: count }, (_, index) => ({
      ...timelineItem(text ?? `${turnId}-${index}`),
      id: `${turnId}-${index}`,
      turnId,
      timelineCursor: { epoch: "epoch-1", seq: fromSeq + index, anchorSeq: fromSeq + index },
    }));
  }

  const MIB = 1024 * 1024;

  function chatPayload(storage: MemoryStorage, agentId: string): string | undefined {
    return storage.rows.get(`${SERVER_ID}:timeline:${agentId}`)?.payload;
  }

  /** A sibling chat and another host, in a budget that one unbounded chat would overflow. */
  async function cacheWithNeighbours(storage: MemoryStorage): Promise<ReplicaCache> {
    const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes: 3 * MIB });
    cache.setHosts([SERVER_ID, "other-host"]);
    cache.commitTimeline("other-host", "agent-1", timeline("other host"));
    await cache.flush();
    cache.commitTimeline(SERVER_ID, "sibling", { ...timeline("sibling"), agentId: "sibling" });
    await cache.flush();
    return cache;
  }

  async function expectNeighbours(cache: ReplicaCache): Promise<void> {
    expect((await cache.readTimeline(SERVER_ID, "sibling"))?.items).toEqual([
      timelineItem("sibling"),
    ]);
    expect((await cache.readTimeline("other-host", "agent-1"))?.items).toEqual([
      timelineItem("other host"),
    ]);
  }

  it.each([52, 200])("keeps the coverage of a chat of %i rows", async (count) => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const items = turnItems("only", 100, count);
    const range = { epoch: "epoch-1", startSeq: 100, endSeq: 99 + count };
    writer.commitTimeline(SERVER_ID, "agent-1", { ...timeline(), items, range, hasOlder: false });
    await writer.flush();

    const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
    expect(restored?.items.map((item) => item.id)).toEqual(items.map((item) => item.id));
    expect(restored?.range).toEqual(range);
    expect(restored?.hasOlder).toBe(false);
  });

  it.each(["none", "omitted", "retained"])(
    "certifies a turn only when cursors do not overlap the cut (%s)",
    async (side) => {
      const overlap = side !== "none";
      const storage = new MemoryStorage();
      const writer = createCache(storage);
      const items = turnItems("old", 100, 201);
      items[10] = {
        kind: "user_message",
        id: "prompt",
        text: "next",
        turnId: "next",
        timestamp: new Date(),
        messageId: "msg",
        timelineCursor: { epoch: "epoch-1", seq: 110, anchorSeq: 110 },
      };
      if (side === "retained")
        items[20]!.timelineCursor = { epoch: "epoch-1", seq: 120, anchorSeq: 100 };
      if (side === "omitted")
        items[0]!.timelineCursor = { epoch: "epoch-1", seq: 110, anchorSeq: 100 };
      writer.commitTimeline(SERVER_ID, "agent-1", {
        ...timeline(),
        items,
        range: { epoch: "epoch-1", startSeq: 100, endSeq: 300 },
        hasOlder: false,
      });
      await writer.flush();
      const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
      expect(restored?.range).toEqual(
        overlap ? null : { epoch: "epoch-1", startSeq: 110, endSeq: 300 },
      );
      expect(restored?.items.length).toBe(overlap ? 200 : 191);
      expect(restored?.hasOlder).toBe(true);
    },
  );
  it("stores the newest 200 rows, without coverage and with older history available", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const items = turnItems("only", 100, 201);
    writer.commitTimeline(SERVER_ID, "agent-1", {
      ...timeline(),
      items,
      range: { epoch: "epoch-1", startSeq: 100, endSeq: 300 },
      hasOlder: false,
    });
    await writer.flush();

    const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
    expect(restored?.items.map((item) => item.id)).toEqual(items.slice(1).map((item) => item.id));
    expect(restored?.range).toBeNull();
    expect(restored?.hasOlder).toBe(true);
  });

  it("keeps the newest rows that fit 2 MiB with their envelope, sparing other chats", async () => {
    const storage = new MemoryStorage();
    const cache = await cacheWithNeighbours(storage);
    const agentId = "a".repeat(100_000);
    const items = turnItems("large", 100, 80, "é".repeat(25_000));
    cache.commitTimeline(SERVER_ID, agentId, {
      agentId,
      items,
      range: { epoch: "epoch-1", startSeq: 100, endSeq: 179 },
      hasOlder: false,
      unsettledTurn: { turnId: "t".repeat(100_000), startedAt: new Date(1) },
    });
    await cache.flush();

    const bytes = replicaPayloadBytes(chatPayload(storage, agentId) ?? "");
    const restored = await cache.readTimeline(SERVER_ID, agentId);
    const kept = restored?.items.length ?? 0;
    expect(bytes).toBeLessThanOrEqual(2 * MIB);
    // One more row of just over 50 kB would not have fit.
    expect(bytes).toBeGreaterThan(2 * MIB - 51_000);
    expect(restored?.items.map((item) => item.id)).toEqual(
      items.slice(-kept).map((item) => item.id),
    );
    expect(restored?.hasOlder).toBe(true);
    await expectNeighbours(cache);
  });

  it("measures the 2 MiB cap in exact UTF-8 bytes", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline(""));
    await writer.flush();
    const room = 2 * MIB - replicaPayloadBytes(requireTimelineRow(storage).payload);
    const filling = "é".repeat(Math.floor(room / 2)) + "a".repeat(room % 2);

    writer.commitTimeline(SERVER_ID, "agent-1", timeline(filling));
    await writer.flush();
    expect(replicaPayloadBytes(requireTimelineRow(storage).payload)).toBe(2 * MIB);

    writer.commitTimeline(SERVER_ID, "agent-1", timeline(`${filling}a`));
    await writer.flush();
    expect(chatPayload(storage, "agent-1")).toBeUndefined();
  });

  it("stops storing a chat whose newest row alone exceeds 2 MiB, sparing other chats", async () => {
    const storage = new MemoryStorage();
    const cache = await cacheWithNeighbours(storage);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("before"));
    await cache.flush();

    cache.commitTimeline(SERVER_ID, "agent-1", timeline("x".repeat(4 * MIB)));
    expect(cache.readTimelineSync(SERVER_ID, "agent-1")).toBeUndefined();
    await cache.flush();

    expect(await cache.readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
    await expectNeighbours(cache);
  });

  it("preserves workspace parentage and its checkpoint across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory({ workspaces: { generation: "g", afterSeq: 8 } });
    const workspace = normalizeWorkspaceDescriptor({
      ...workspacePayload(),
      parentWorkspaceId: "parent",
    });
    baseline.workspaces.set(workspace.id, workspace);
    commitDirectory(writer, SERVER_ID, baseline);
    await writer.flush();
    const reader = createCache(storage);
    const restored = await reader.readDirectory(SERVER_ID);
    expect(restored.checkpoint).toEqual(baseline.checkpoint);
    expect(restored.workspaces.get(workspace.id)?.parentWorkspaceId).toBe("parent");
    expect((await reader.readWorkspace(SERVER_ID, workspace.id))?.workspace.parentWorkspaceId).toBe(
      "parent",
    );
  });

  it("preserves where the workspace's forge is on the web across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory({ workspaces: { generation: "g", afterSeq: 8 } });
    const forgeWeb = { host: "github.com", referenceRepository: "main-owner/repo" };
    const workspace = normalizeWorkspaceDescriptor({ ...workspacePayload(), forgeWeb });
    baseline.workspaces.set(workspace.id, workspace);
    commitDirectory(writer, SERVER_ID, baseline);
    await writer.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);

    expect(restored.workspaces.get(workspace.id)?.forgeWeb).toEqual(forgeWeb);
  });

  it("preserves workspace scripts with null, active, and omitted tunnel state across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const checkpoint = {
      agents: { generation: "g", afterSeq: 12 },
      projects: { generation: "g", afterSeq: 4 },
      workspaces: { generation: "g", afterSeq: 8 },
    };
    const baseline = directory(checkpoint);
    const scripts: WorkspaceDescriptorPayload["scripts"] = [
      {
        scriptName: "dev",
        type: "service",
        hostname: "localhost",
        port: 3000,
        localProxyUrl: null,
        publicProxyUrl: null,
        proxyUrl: null,
        tunnel: null,
        lifecycle: "running",
        health: "healthy",
        exitCode: null,
        terminalId: "term-1",
      },
      {
        scriptName: "api",
        type: "service",
        hostname: "localhost",
        port: 4000,
        proxyUrl: null,
        tunnel: {
          exposureId: "exp-1",
          providerId: "cloudflared",
          state: "ready",
          url: "https://api.example.com",
          stability: "ephemeral",
          detail: "connected",
          error: null,
        },
        lifecycle: "running",
        health: "healthy",
        exitCode: null,
        terminalId: "term-2",
      },
      {
        scriptName: "lint",
        type: "script",
        hostname: "localhost",
        port: null,
        proxyUrl: null,
        lifecycle: "stopped",
        health: null,
        exitCode: 0,
        terminalId: null,
      },
    ];
    const workspace = normalizeWorkspaceDescriptor({ ...workspacePayload(), scripts });
    baseline.workspaces.set(workspace.id, workspace);
    commitDirectory(writer, SERVER_ID, baseline);
    await writer.flush();

    const reader = createCache(storage);
    const restored = await reader.readDirectory(SERVER_ID);
    expect(storage.rows.has(`${SERVER_ID}:workspace:${workspace.id}`)).toBe(true);
    expect(restored.checkpoint).toEqual(checkpoint);
    expect(restored.workspaces.get(workspace.id)?.scripts).toEqual(workspace.scripts);
    expect((await reader.readWorkspace(SERVER_ID, workspace.id))?.workspace.scripts).toEqual(
      workspace.scripts,
    );
  });

  it("self-heals a cached workspace whose scripts envelope is malformed", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const checkpoint = {
      agents: { generation: "g", afterSeq: 12 },
      projects: { generation: "g", afterSeq: 4 },
      workspaces: { generation: "g", afterSeq: 8 },
    };
    const baseline = directory(checkpoint);
    commitDirectory(writer, SERVER_ID, baseline);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();

    const key = `${SERVER_ID}:workspace:workspace-1`;
    const row = storage.rows.get(key)!;
    const payload = JSON.parse(row.payload);
    payload.scripts = ["not-a-script-object"];
    storage.rows.set(key, { ...row, payload: JSON.stringify(payload) });

    const reader = createCache(storage);
    const restored = await reader.readDirectory(SERVER_ID);
    expect(storage.rows.has(key)).toBe(false);
    expect(restored.workspaces.size).toBe(0);
    expect(restored.checkpoint).toEqual({
      agents: baseline.checkpoint.agents,
      projects: baseline.checkpoint.projects,
    });
    expect(restored.agents).toEqual(baseline.agents);
    expect(restored.projects).toEqual(baseline.projects);
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
  });

  it("round-trips populated workspace, agent, and project fields without dropping rows", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const checkpoint = {
      agents: { generation: "g", afterSeq: 12 },
      projects: { generation: "g", afterSeq: 4 },
      workspaces: { generation: "g", afterSeq: 8 },
    };
    const workspace = normalizeWorkspaceDescriptor({
      ...workspacePayload(),
      parentWorkspaceId: "parent-ws",
      createdAt: "2026-07-18T08:00:00.000Z",
      lastUserMessageAt: "2026-07-18T09:00:00.000Z",
      projectCustomName: "Custom Paseo",
      projectCustomIconRevision: "rev-1",
      worktreeSlug: "feature-branch",
      background: false,
      title: "My Workspace",
      branch: "feat/tunnel",
      pinnedAt: "2026-07-18T08:30:00.000Z",
      labels: ["perf"],
      metadata: { source: "test" },
      waitingOn: 2,
      heartbeatCount: 1,
      diffStat: { additions: 10, deletions: 3 },
      scripts: [
        {
          scriptName: "web",
          type: "service",
          hostname: "localhost",
          port: 5173,
          localProxyUrl: null,
          publicProxyUrl: null,
          proxyUrl: null,
          tunnel: {
            exposureId: "exp-2",
            providerId: "cloudflared",
            state: "connecting",
            url: null,
            stability: null,
            detail: null,
            error: null,
          },
          lifecycle: "running",
          health: "healthy",
          exitCode: null,
          terminalId: "term-web",
        },
      ],
      gitRuntime: {
        currentBranch: "feat/tunnel",
        remoteUrl: "git@github.com:getpaseo/paseo.git",
        isPaseoOwnedWorktree: true,
        isDirty: false,
        aheadBehind: { ahead: 1, behind: 0 },
        aheadOfOrigin: 1,
        behindOfOrigin: 0,
      },
      githubRuntime: {
        featuresEnabled: true,
        pullRequest: null,
        error: null,
        refreshedAt: "2026-07-18T09:00:00.000Z",
      },
      forge: "github",
      forgeWeb: { host: "github.com", referenceRepository: "getpaseo/paseo" },
    });
    const project = normalizeProjectDescriptor({
      projectId: "project-1",
      projectKey: "key-1",
      projectDisplayName: "Paseo",
      projectCustomName: "Custom Paseo",
      projectCustomIconRevision: "rev-1",
      projectIconRevision: "icon-1",
      projectRootPath: "/repo/paseo",
      projectKind: "git",
    });
    const cachedAgent: Agent = {
      ...richAgent(),
      backgroundWork: { count: 1, runningCount: 1, heartbeatCount: 0 },
      waitingOn: 1,
      lastError: null,
      requiresAttention: true,
      attentionReason: "finished",
      attentionTimestamp: new Date("2026-07-18T08:05:00.000Z"),
      archivedAt: null,
      projectPlacement: {
        projectKey: "key-1",
        projectName: "Paseo",
        workspaceName: "main",
        checkout: {
          cwd: "/repo/paseo",
          isGit: true,
          currentBranch: "feat/tunnel",
          remoteUrl: "git@github.com:getpaseo/paseo.git",
          worktreeRoot: "/repo/paseo",
          isPaseoOwnedWorktree: true,
          mainRepoRoot: "/repo/main",
        },
      },
    };
    const baseline = {
      agents: new Map([[cachedAgent.id, cachedAgent]]),
      workspaces: new Map([[workspace.id, workspace]]),
      projects: new Map([[project.projectId, project]]),
      checkpoint,
    };
    commitDirectory(writer, SERVER_ID, baseline);
    await writer.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);
    expect(restored.checkpoint).toEqual(checkpoint);
    expect(restored.workspaces.get(workspace.id)).toEqual(workspace);
    expect(restored.projects.get(project.projectId)).toEqual(project);
    const restoredAgent = restored.agents.get(cachedAgent.id);
    expect(restoredAgent?.backgroundWork).toEqual(cachedAgent.backgroundWork);
    expect(restoredAgent?.waitingOn).toBe(cachedAgent.waitingOn);
    expect(restoredAgent?.requiresAttention).toBe(true);
    expect(restoredAgent?.attentionReason).toBe("finished");
    expect(restoredAgent?.attentionTimestamp).toEqual(cachedAgent.attentionTimestamp);
    expect(restoredAgent?.archivedAt).toBeNull();
    expect(restoredAgent?.projectPlacement).toEqual(cachedAgent.projectPlacement);
  });

  it("preserves a waiting workspace status across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory();
    const workspace = normalizeWorkspaceDescriptor({ ...workspacePayload(), status: "waiting" });
    baseline.workspaces.set(workspace.id, workspace);
    commitDirectory(writer, SERVER_ID, baseline);
    await writer.flush();
    const reader = createCache(storage);
    expect((await reader.readDirectory(SERVER_ID)).workspaces.get(workspace.id)?.status).toBe(
      "waiting",
    );
  });

  it("preserves workspace sorting timestamps across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory();
    const workspace = normalizeWorkspaceDescriptor({
      ...workspacePayload(),
      createdAt: "2026-07-18T08:00:00.000Z",
      lastUserMessageAt: "2026-07-18T09:00:00.000Z",
    });
    baseline.workspaces.set(workspace.id, workspace);
    commitDirectory(writer, SERVER_ID, baseline);
    await writer.flush();
    const reader = createCache(storage);
    expect((await reader.readDirectory(SERVER_ID)).workspaces.get(workspace.id)).toEqual(workspace);
    expect((await reader.readWorkspace(SERVER_ID, workspace.id))?.workspace).toEqual(workspace);
  });

  it.each(["createdAt", "lastUserMessageAt"])(
    "refetches workspaces cached without %s",
    async (field) => {
      const cached = await cacheWithoutBackgroundVisibility();
      const key = `${SERVER_ID}:workspace:workspace-1`;
      const row = cached.storage.rows.get(key)!;
      const payload = JSON.parse(row.payload);
      payload.background = false;
      delete payload[field];
      cached.storage.rows.set(key, { ...row, payload: JSON.stringify(payload) });
      await expectLegacyWorkspaceRefresh(cached);
    },
  );

  it.each([true, false, undefined])(
    "preserves background visibility (%s) when reopening a cached workspace",
    async (background) => {
      const storage = new MemoryStorage();
      const writer = createCache(storage);
      const baseline = directory();
      baseline.workspaces.set(
        "workspace-1",
        normalizeWorkspaceDescriptor({ ...workspacePayload(), background }),
      );
      commitDirectory(writer, SERVER_ID, baseline);
      await writer.flush();

      const reader = createCache(storage);
      expect(
        (await reader.readDirectory(SERVER_ID)).workspaces.get("workspace-1")?.background,
      ).toBe(background ?? false);
      expect((await reader.readWorkspace(SERVER_ID, "workspace-1"))?.workspace.background).toBe(
        background ?? false,
      );
    },
  );

  it("refetches workspaces cached without background visibility after a directory read", async () => {
    const cached = await cacheWithoutBackgroundVisibility();

    await expectLegacyWorkspaceRefresh(cached);
  });

  it("refetches workspaces cached without background visibility after a workspace read", async () => {
    const cached = await cacheWithoutBackgroundVisibility();

    expect(await cached.reader.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
    await expectLegacyWorkspaceRefresh(cached);
  });

  it.each([
    ["before the baseline fix", (checkpoint: DirectoryCheckpoint): unknown => checkpoint],
    [
      "before the eviction fix",
      (checkpoint: DirectoryCheckpoint): unknown => ({ version: 1, cursors: checkpoint }),
    ],
    [
      "before the app received workspaces with no project",
      (checkpoint: DirectoryCheckpoint): unknown => ({ version: 3, cursors: checkpoint }),
    ],
    [
      "before asleep agents persisted modes, controls, options, and runtimeInfo",
      (checkpoint: DirectoryCheckpoint): unknown => ({ version: 4, cursors: checkpoint }),
    ],
    [
      "before agents persisted pendingPermissions",
      (checkpoint: DirectoryCheckpoint): unknown => ({ version: 5, cursors: checkpoint }),
    ],
  ])(
    "rejects checkpoints written %s without discarding cached rows or timelines",
    async (_era, legacyPayload) => {
      const storage = new MemoryStorage();
      const writer = createCache(storage);
      const baseline = directory();
      writer.replaceDirectoryBaseline(SERVER_ID, baseline);
      writer.commitTimeline(SERVER_ID, "agent-1", timeline());
      await writer.flush();
      await storage.apply({
        deletes: [],
        upserts: [
          {
            serverId: SERVER_ID,
            kind: "checkpoint",
            id: "singleton",
            payload: JSON.stringify(legacyPayload(baseline.checkpoint)),
          },
        ],
      });

      const reader = createCache(storage);
      const restored = await reader.readDirectory(SERVER_ID);
      expect(restored.checkpoint).toBeUndefined();
      expect([...restored.workspaces.keys()]).toEqual([...baseline.workspaces.keys()]);
      expect([...restored.projects.keys()]).toEqual([...baseline.projects.keys()]);
      expect([...restored.agents.keys()]).toEqual([...baseline.agents.keys()]);
      const restoredAgent = restored.agents.get("agent-1");
      expect(restoredAgent?.availableModes).toEqual([]);
      expect(restoredAgent?.controls).toBeUndefined();
      expect(restoredAgent?.options).toBeUndefined();
      expect(restoredAgent?.runtimeInfo).toBeUndefined();
      expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
      expect(await storage.read(SERVER_ID, ["checkpoint"])).toEqual([]);

      reader.replaceDirectoryBaseline(SERVER_ID, baseline);
      await reader.flush();
      expect((await createCache(storage).readDirectory(SERVER_ID)).checkpoint).toEqual(
        baseline.checkpoint,
      );
    },
  );

  it("does nothing until an owner explicitly commits data", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);

    await cache.flush();

    expect(storage.writes).toBe(0);
    expect(storage.rows.size).toBe(0);
  });

  it("round-trips explicit directory and timeline commits", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(writer, SERVER_ID, directory());
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();

    const reader = createCache(storage);
    const restoredDirectory = await reader.readDirectory(SERVER_ID);
    const restoredTimeline = await reader.readTimeline(SERVER_ID, "agent-1");

    expect(restoredDirectory.agents.get("agent-1")?.title).toBe("Cached agent");
    expect(restoredDirectory.workspaces.get("workspace-1")?.name).toBe("main");
    expect(restoredDirectory.projects.get("project-1")?.projectDisplayName).toBe("Paseo");
    expect(restoredDirectory.checkpoint).toEqual({ agents: { generation: "g", afterSeq: 12 } });
    expect(restoredTimeline).toEqual(timeline());
  });

  it("preserves pending timeline updates across directory baseline replacement", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline("Latest visible reply"));
    writer.replaceDirectoryBaseline(SERVER_ID, directory());
    await writer.flush();

    const reader = createCache(storage);
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(
      timeline("Latest visible reply"),
    );
  });

  it("keeps accounts across directory baseline replacement, whether saved or still pending", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitAccounts(SERVER_ID, ACCOUNTS);
    writer.replaceDirectoryBaseline(SERVER_ID, directory());
    await writer.flush();
    writer.replaceDirectoryBaseline(SERVER_ID, directory());
    await writer.flush();

    expect(await createCache(storage).readAccounts(SERVER_ID)).toEqual(ACCOUNTS);
  });

  it("loads a cache saved without accounts, and one whose accounts are unreadable", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(writer, SERVER_ID, directory());
    await writer.flush();

    const reader = createCache(storage);
    expect(await reader.readAccounts(SERVER_ID)).toBeUndefined();
    expect((await reader.readDirectory(SERVER_ID)).agents.has("agent-1")).toBe(true);

    const key = `${SERVER_ID}:accounts:singleton`;
    const unreadable = { serverId: SERVER_ID, kind: "accounts", id: "singleton" } as const;
    storage.rows.set(key, { ...unreadable, payload: '{"accounts":[{"id":1}]}' });
    const nextLaunch = createCache(storage);
    expect(await nextLaunch.readAccounts(SERVER_ID)).toBeUndefined();
    expect(storage.rows.has(key)).toBe(false);
    expect((await nextLaunch.readDirectory(SERVER_ID)).checkpoint).toEqual(directory().checkpoint);
  });

  it("preserves clearing a timeline across directory baseline replacement", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    writer.commitTimeline(SERVER_ID, "agent-1", { ...timeline(), items: [], range: null });
    writer.replaceDirectoryBaseline(SERVER_ID, directory());
    await writer.flush();

    const reader = createCache(storage);
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual({
      ...timeline(),
      items: [],
      range: null,
    });
  });

  it("serializes and writes only keyed directory mutations", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    const changed = agent("changed-agent");
    let titleReads = 0;
    Object.defineProperty(changed, "title", {
      configurable: true,
      enumerable: true,
      get: () => {
        titleReads += 1;
        return "Changed agent";
      },
    });

    cache.commitDirectoryMutations(
      SERVER_ID,
      [{ kind: "agent", type: "upsert", id: changed.id, value: changed }],
      { agents: { generation: "g", afterSeq: 13 } },
    );

    expect(titleReads).toBe(0);
    await cache.flush();
    expect(titleReads).toBe(1);
    expect(storage.changes).toHaveLength(1);
    expect(storage.changes[0]?.upserts.map(({ kind, id }) => ({ kind, id }))).toEqual([
      { kind: "agent", id: "changed-agent" },
      { kind: "checkpoint", id: "singleton" },
    ]);
    expect(storage.changes[0]?.deletes).toEqual([]);
  });

  it("keeps a background agent background across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const helper = { ...agent("helper"), background: true };
    const visible = agent("visible");
    writer.commitDirectoryMutations(SERVER_ID, [
      { kind: "agent", type: "upsert", id: helper.id, value: helper },
      { kind: "agent", type: "upsert", id: visible.id, value: visible },
    ]);
    await writer.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);

    expect(restored.agents.get("helper")?.background).toBe(true);
    expect(restored.agents.get("visible")?.background).toBe(false);
  });

  it("tells an agent with no project from one whose project is not known yet across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const projectless = { ...agent("projectless"), projectPlacement: null };
    const unplaced = { ...agent("unplaced"), projectPlacement: undefined };
    writer.commitDirectoryMutations(SERVER_ID, [
      { kind: "agent", type: "upsert", id: projectless.id, value: projectless },
      { kind: "agent", type: "upsert", id: unplaced.id, value: unplaced },
    ]);
    await writer.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);

    expect(restored.agents.get("projectless")?.projectPlacement).toBeNull();
    expect(restored.agents.get("unplaced")?.projectPlacement).toBeUndefined();
  });

  it("round-trips identified and anonymous open turns without changing protocol status", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const identified = agent("identified");
    identified.turn = {
      phase: "open",
      turnId: "turn-1",
      startedAt: new Date("2026-08-31T12:00:00.000Z"),
      cancellationRequestId: null,
    };
    const anonymous = agent("anonymous");
    anonymous.turn = {
      phase: "open",
      turnId: null,
      startedAt: null,
      cancellationRequestId: null,
    };
    writer.commitDirectoryMutations(SERVER_ID, [
      { kind: "agent", type: "upsert", id: identified.id, value: identified },
      { kind: "agent", type: "upsert", id: anonymous.id, value: anonymous },
    ]);
    await writer.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);

    expect(restored.agents.get("identified")).toMatchObject({
      status: "idle",
      turn: {
        phase: "open",
        turnId: "turn-1",
        startedAt: new Date("2026-08-31T12:00:00.000Z"),
        cancellationRequestId: null,
      },
    });
    expect(restored.agents.get("anonymous")).toMatchObject({
      status: "idle",
      turn: {
        phase: "open",
        turnId: null,
        startedAt: null,
        cancellationRequestId: null,
      },
    });
  });

  it("coalesces timeline values before serialization", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    let textReads = 0;
    const changedTimeline = timeline();
    Object.defineProperty(changedTimeline.items[0], "text", {
      configurable: true,
      enumerable: true,
      get: () => {
        textReads += 1;
        return "Latest";
      },
    });

    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Old"));
    cache.commitTimeline(SERVER_ID, "agent-1", changedTimeline);

    expect(textReads).toBe(0);
    await cache.flush();
    expect(textReads).toBe(1);
    expect(storage.changes[0]?.upserts.map(({ kind, id }) => ({ kind, id }))).toEqual([
      { kind: "timeline", id: "agent-1" },
    ]);
  });

  it("never reads directory rows older than an accepted deferred deletion", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();

    deleteDirectory(cache, SERVER_ID);

    expect(await cache.readAgent(SERVER_ID, "agent-1")).toBeUndefined();
    expect(await cache.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
    expect((await cache.readDirectory(SERVER_ID)).projects.size).toBe(0);
  });

  it("does not return an accepted agent that storage rejected", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    storage.persistentWriteFailure = new Error("disk unavailable");
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();

    const result = await cache.readAgent(SERVER_ID, "agent-1");

    expect(storage.rows.size).toBe(0);
    expect(result).toBeUndefined();
  });

  it("fails closed when an accepted deletion cannot be persisted before a read", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    storage.nextWriteFailure = new Error("disk busy");

    deleteDirectory(cache, SERVER_ID);

    expect(await cache.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
  });

  it("gives up a read instead of retrying while the store keeps rejecting writes", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    storage.persistentWriteFailure = new Error("QuotaExceededError");
    storage.reads.length = 0;
    storage.readLimit = 5;

    deleteDirectory(cache, SERVER_ID);

    expect(await cache.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
    expect(storage.reads.length).toBeLessThanOrEqual(1);
  });

  it("still reads a host whose rows are stored when another host's write is rejected", async () => {
    const storage = new MemoryStorage();
    const cache = new ReplicaCache(storage, noLegacyCleanup);
    cache.setHosts([SERVER_ID, "other-host"]);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    storage.persistentWriteFailure = new Error("QuotaExceededError");

    commitDirectory(cache, "other-host", directory());

    expect((await cache.readWorkspace(SERVER_ID, "workspace-1"))?.workspace.id).toBe("workspace-1");
  });

  it("discards an in-flight read across host removal and reactivation", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    const started = deferred();
    const release = deferred();
    storage.onRead = started.resolve;
    storage.readGate = release.promise;

    const reading = cache.readAgent(SERVER_ID, "agent-1");
    await started.promise;
    cache.setHosts([]);
    cache.setHosts([SERVER_ID]);
    release.resolve();

    expect(await reading).toBeUndefined();
  });

  it("discards a durable read when the host changes while it is in flight", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    const started = deferred();
    const release = deferred();
    storage.onRead = started.resolve;
    storage.readGate = release.promise;

    const reading = cache.readAgent(SERVER_ID, "agent-1");
    await started.promise;
    deleteDirectory(cache, SERVER_ID);
    release.resolve();

    expect(await reading).toBeUndefined();
  });

  it("retries a timeline read when that same timeline changes in flight", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Old"));
    await cache.flush();
    storage.onRead = () => {
      storage.onRead = null;
      cache.commitTimeline(SERVER_ID, "agent-1", timeline("New"));
    };

    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([timelineItem("New")]);
    expect(storage.reads).toHaveLength(2);
  });

  it("discards a requested row removed by a directory baseline replacement in flight", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();
    const replacement = directory();
    replacement.agents.clear();
    storage.onRead = () => {
      storage.onRead = null;
      cache.replaceDirectoryBaseline(SERVER_ID, replacement);
    };

    expect(await cache.readAgent(SERVER_ID, "agent-1")).toBeUndefined();
    expect(storage.reads).toHaveLength(2);
  });

  it("never reads a timeline older than an accepted deferred replacement", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Old"));
    await cache.flush();

    cache.commitTimeline(SERVER_ID, "agent-1", timeline("New"));

    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([timelineItem("New")]);
  });

  it("keeps a turn's stats on its footer row across cache reopen", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const answer: StreamItem = {
      ...(timelineItem("Done") as Extract<StreamItem, { kind: "assistant_message" }>),
      turnMetrics: [
        { label: "Model", value: "gemini-3.6-flash" },
        { label: "Cache", value: "64%", tone: "ok" },
      ],
    };
    writer.commitTimeline(SERVER_ID, "agent-1", {
      agentId: "agent-1",
      items: [answer],
      range: { epoch: "epoch-1", startSeq: 12, endSeq: 12 },
      hasOlder: false,
    });
    await writer.flush();

    const reader = createCache(storage);
    expect((await reader.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([answer]);
  });

  it("round-trips plugin timeline items", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const pluginItem: StreamItem = {
      kind: "plugin",
      id: "reports/test-report/1",
      turnMetrics: [{ label: "Tokens", value: "42" }],
      pluginId: "reports",
      pluginItemId: "test-report/1",
      itemKind: "test-report",
      version: 1,
      data: { passed: 4, failed: 0 },
      timestamp: new Date("2026-07-18T08:02:00.000Z"),
      timelineCursor: { epoch: "epoch-1", seq: 12, anchorSeq: 12 },
    };
    writer.commitTimeline(SERVER_ID, "agent-1", {
      agentId: "agent-1",
      items: [pluginItem],
      range: { epoch: "epoch-1", startSeq: 12, endSeq: 12 },
      hasOlder: true,
    });
    await writer.flush();

    const reader = createCache(storage);
    expect((await reader.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([pluginItem]);
  });

  it("drops cached plugin timeline items without a plugin-local id", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const pluginItem = {
      kind: "plugin",
      id: "reports/test-report/1",
      pluginId: "reports",
      pluginItemId: "test-report/1",
      itemKind: "test-report",
      version: 1,
      data: { passed: 4 },
      timestamp: new Date("2026-07-18T08:02:00.000Z"),
    } satisfies StreamItem;
    writer.commitTimeline(SERVER_ID, "agent-1", {
      agentId: "agent-1",
      items: [pluginItem],
      range: { epoch: "epoch-1", startSeq: 12, endSeq: 12 },
      hasOlder: true,
    });
    await writer.flush();
    const row = requireTimelineRow(storage);
    const payload = JSON.parse(row.payload) as { items: Array<Record<string, unknown>> };
    delete payload.items[0]?.pluginItemId;
    storage.replace({
      ...row,
      payload: JSON.stringify(payload),
    });

    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
  });

  it("keeps where each cached row started, and refetches a timeline cached without it", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const updatedAfterItStarted: StreamItem = {
      ...timelineItem(),
      timelineCursor: { epoch: "epoch-1", seq: 12, anchorSeq: 9 },
    };
    writer.commitTimeline(SERVER_ID, "agent-1", { ...timeline(), items: [updatedAfterItStarted] });
    await writer.flush();
    expect((await createCache(storage).readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([
      updatedAfterItStarted,
    ]);

    const row = requireTimelineRow(storage);
    const payload = JSON.parse(row.payload) as {
      items: Array<{ timelineCursor?: Record<string, unknown> }>;
    };
    delete payload.items[0]?.timelineCursor?.anchorSeq;
    storage.replace({
      ...row,
      payload: JSON.stringify(payload),
    });

    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
  });

  it("refetches old cached Markdown fragments instead of offering them as whole messages", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    const row = requireTimelineRow(storage);
    const payload = JSON.parse(row.payload) as { items: Array<Record<string, unknown>> };
    Object.assign(payload.items[0]!, { blockGroupId: "message-1", blockIndex: 0 });
    storage.replace({
      ...row,
      payload: JSON.stringify(payload),
    });

    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
  });

  it("forgets a chat saved before saved chats had a version, and nothing else", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(writer, SERVER_ID, directory());
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();
    const row = requireTimelineRow(storage);
    const { version, ...unversioned } = JSON.parse(row.payload) as Record<string, unknown>;
    expect(version).toBeDefined();
    storage.replace({ ...row, payload: JSON.stringify(unversioned) });
    const otherRows = () => [...storage.rows.values()].filter(({ kind }) => kind !== "timeline");
    const before = otherRows();

    const cache = createCache(storage);
    expect(await cache.readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
    expect(storage.rows.has(`${SERVER_ID}:timeline:agent-1`)).toBe(false);
    expect(otherRows()).toEqual(before);
    expect(await cache.readAgent(SERVER_ID, "agent-1")).toBeDefined();

    // Read from the daemon again, the chat is saved as before.
    cache.commitTimeline(SERVER_ID, "agent-1", timeline());
    await cache.flush();
    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toMatchObject({
      agentId: "agent-1",
    });
  });

  it("reads one requested agent and the focused timeline without scanning directory rows", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(writer, SERVER_ID, directory());
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();

    const reader = createCache(storage);
    expect((await reader.readAgent(SERVER_ID, "agent-1"))?.id).toBe("agent-1");
    expect((await reader.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([timelineItem()]);
    expect(storage.reads).toEqual([
      { serverId: SERVER_ID, kinds: ["agent"], ids: ["agent-1"] },
      { serverId: SERVER_ID, kinds: ["timeline"], ids: ["agent-1"] },
    ]);
  });

  it("reads one requested workspace and its project without scanning the directory", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(writer, SERVER_ID, directory());
    await writer.flush();

    const reader = createCache(storage);
    const restored = await reader.readWorkspace(SERVER_ID, "workspace-1");

    expect(restored?.workspace.id).toBe("workspace-1");
    expect(restored?.project?.projectId).toBe("project-1");
    expect(storage.reads).toEqual([
      { serverId: SERVER_ID, kinds: ["workspace"], ids: ["workspace-1"] },
      { serverId: SERVER_ID, kinds: ["project"], ids: ["project-1"] },
    ]);
  });

  it("treats a corrupt row as a scoped miss", async () => {
    const storage = new MemoryStorage();
    storage.rows.set(`${SERVER_ID}:agent:agent-1`, {
      serverId: SERVER_ID,
      kind: "agent",
      id: "agent-1",
      payload: "{bad",
    });
    storage.rows.set(`${SERVER_ID}:project:project-1`, {
      serverId: SERVER_ID,
      kind: "project",
      id: "project-1",
      payload: JSON.stringify({
        projectId: "project-1",
        projectDisplayName: "Paseo",
        projectCustomName: null,
        projectCustomIconRevision: null,
        projectRootPath: "/repo/paseo",
        projectKind: "git",
      }),
    });
    const cache = createCache(storage);

    const restored = await cache.readDirectory(SERVER_ID);

    expect(restored.agents.size).toBe(0);
    expect(restored.projects.get("project-1")?.projectDisplayName).toBe("Paseo");
    expect(storage.rows.has(`${SERVER_ID}:agent:agent-1`)).toBe(false);
    expect(storage.rows.has(`${SERVER_ID}:project:project-1`)).toBe(true);
  });

  it.each([
    { slack: 0, retained: [SERVER_ID, "other-host"] },
    { slack: -1, retained: [SERVER_ID] },
  ])(
    "evicts on the exact stored size of text of every UTF-8 width (budget slack $slack)",
    async ({ slack, retained }) => {
      const unbounded = new MemoryStorage();
      await cacheMultiByteTimelineAfterOtherHost(unbounded);
      let storedBytes = 0;
      for (const row of unbounded.rows.values()) storedBytes += Buffer.byteLength(row.payload);
      const storage = new MemoryStorage();

      await cacheMultiByteTimelineAfterOtherHost(storage, storedBytes + slack);

      const cachedHosts = new Set<string>();
      for (const row of storage.rows.values()) cachedHosts.add(row.serverId);
      expect([...cachedHosts].sort()).toEqual(retained);
    },
  );

  it("removes a targeted corrupt row from eviction bookkeeping", async () => {
    const otherServerId = "other-host";
    const storage = new MemoryStorage();
    const writer = new ReplicaCache(storage, noLegacyCleanup);
    writer.setHosts([SERVER_ID, otherServerId]);
    commitDirectory(writer, SERVER_ID, directory());
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    commitDirectory(writer, otherServerId, directory());
    await writer.flush();
    storage.rows.set(`${SERVER_ID}:agent:agent-1`, {
      serverId: SERVER_ID,
      kind: "agent",
      id: "agent-1",
      payload: `{${"x".repeat(5_000)}`,
    });
    const initialBytes = [...storage.rows.values()].reduce(
      (total, row) => total + Buffer.byteLength(row.payload),
      0,
    );
    const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes: initialBytes + 100 });
    cache.setHosts([SERVER_ID, otherServerId]);
    commitDirectory(cache, otherServerId, directory());
    await cache.flush();

    expect(await cache.readAgent(SERVER_ID, "agent-1")).toBeUndefined();
    cache.commitTimeline(otherServerId, "agent-1", timeline("x".repeat(1_000)));
    await cache.flush();

    expect(storage.rows.has(`${SERVER_ID}:timeline:agent-1`)).toBe(true);
  });

  it("atomically removes a targeted corrupt row and its matching persisted cursor", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(
      writer,
      SERVER_ID,
      directory({
        agents: { generation: "g", afterSeq: 12 },
        projects: { generation: "g", afterSeq: 4 },
      }),
    );
    await writer.flush();
    storage.rows.set(`${SERVER_ID}:agent:agent-1`, {
      serverId: SERVER_ID,
      kind: "agent",
      id: "agent-1",
      payload: "{bad",
    });

    expect(await createCache(storage).readAgent(SERVER_ID, "agent-1")).toBeUndefined();

    expect(storage.changes.at(-1)).toMatchObject({
      deletes: [{ serverId: SERVER_ID, kind: "agent", id: "agent-1" }],
      upserts: [{ serverId: SERVER_ID, kind: "checkpoint", id: "singleton" }],
    });
    expect((await createCache(storage).readDirectory(SERVER_ID)).checkpoint).toEqual({
      projects: { generation: "g", afterSeq: 4 },
    });
  });

  it("drops only the cursor whose cached entity baseline is corrupt", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    commitDirectory(
      writer,
      SERVER_ID,
      directory({
        agents: { generation: "g", afterSeq: 12 },
        projects: { generation: "g", afterSeq: 4 },
      }),
    );
    await writer.flush();
    storage.rows.set(`${SERVER_ID}:agent:agent-1`, {
      serverId: SERVER_ID,
      kind: "agent",
      id: "agent-1",
      payload: "{bad",
    });

    const restored = await createCache(storage).readDirectory(SERVER_ID);

    expect(restored.checkpoint).toEqual({
      projects: { generation: "g", afterSeq: 4 },
    });
    expect(storage.changes.at(-1)).toMatchObject({
      deletes: [{ serverId: SERVER_ID, kind: "agent", id: "agent-1" }],
      upserts: [{ serverId: SERVER_ID, kind: "checkpoint", id: "singleton" }],
    });
    const reopened = await createCache(storage).readDirectory(SERVER_ID);
    expect(reopened.checkpoint).toEqual({
      projects: { generation: "g", afterSeq: 4 },
    });
  });

  it("commits directory rows and their checkpoint in one storage transaction", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);

    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();

    expect(storage.changes).toHaveLength(1);
    expect(storage.changes[0]?.upserts.map((row) => row.kind).sort()).toEqual([
      "agent",
      "checkpoint",
      "project",
      "workspace",
    ]);
  });

  it("retries an explicit commit after a storage failure", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    storage.nextWriteFailure = new Error("disk busy");
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Retry me"));

    await cache.flush();
    expect(storage.rows.size).toBe(0);
    await cache.flush();

    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([
      timelineItem("Retry me"),
    ]);
  });

  it("reads a persisted timeline across a concurrent directory commit", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    cache.commitTimeline(SERVER_ID, "agent-1", timeline("Persisted timeline"));
    await cache.flush();
    storage.onRead = () => {
      storage.onRead = null;
      commitDirectory(cache, SERVER_ID, directory());
    };

    expect((await cache.readTimeline(SERVER_ID, "agent-1"))?.items).toEqual([
      timelineItem("Persisted timeline"),
    ]);
  });

  it("rebuilds every directory row before restoring its checkpoint after eviction", async () => {
    const storage = new MemoryStorage();
    const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes: 2_500 });
    cache.setHosts([SERVER_ID, "other-host"]);
    const cachedDirectory = directory();
    commitDirectory(cache, SERVER_ID, cachedDirectory);
    await cache.flush();
    commitDirectory(cache, "other-host", cachedDirectory);
    await cache.flush();
    expect([...storage.rows.values()].some((row) => row.serverId === SERVER_ID)).toBe(false);

    cache.commitDirectoryMutations(
      SERVER_ID,
      [{ kind: "agent", type: "upsert", id: "agent-1", value: agent() }],
      { agents: { generation: "new-generation", afterSeq: 99 } },
    );
    await cache.flush();

    expect([...storage.rows.values()].some((row) => row.serverId === SERVER_ID)).toBe(false);
    expect((await cache.readDirectory(SERVER_ID)).checkpoint).toBeUndefined();

    cache.replaceDirectoryBaseline(SERVER_ID, cachedDirectory);
    await cache.flush();

    expect(
      [...storage.rows.values()]
        .filter((row) => row.serverId === SERVER_ID)
        .map((row) => row.kind)
        .sort(),
    ).toEqual(["agent", "checkpoint", "project", "workspace"]);
  });

  it.each(["beforeReadIndex", "beforeDeleteHost"] as const)(
    "stores no checkpoint for a host evicted after its update was queued (%s)",
    async (pausePoint) => {
      const storage = new MemoryStorage();
      const previousSession = new ReplicaCache(storage, noLegacyCleanup);
      previousSession.setHosts([SERVER_ID, "other-host"]);
      previousSession.replaceDirectoryBaseline(SERVER_ID, directory());
      previousSession.replaceDirectoryBaseline("other-host", directory());
      await previousSession.flush();

      const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes: 8_192 });
      cache.setHosts([SERVER_ID, "other-host"]);
      const paused = deferred();
      const resume = deferred();
      storage[pausePoint] = async () => {
        storage[pausePoint] = null;
        paused.resolve();
        await resume.promise;
      };
      // Larger than the whole budget, so this persist evicts both hosts.
      cache.commitTimeline(SERVER_ID, "agent-1", timeline("x".repeat(16_384)));
      const eviction = cache.flush();
      await paused.promise;
      cache.commitDirectoryMutations(SERVER_ID, [], { agents: { generation: "g", afterSeq: 13 } });
      resume.resolve();
      await eviction;
      await cache.flush();

      const restored = await createCache(storage).readDirectory(SERVER_ID);
      expect(restored.agents.size).toBe(0);
      expect(restored.checkpoint).toBeUndefined();
    },
  );

  it("stores no checkpoint for a host evicted while a malformed row is repaired", async () => {
    const { storage } = await cacheWithoutBackgroundVisibility();
    const reader = createCache(storage, 8_192);
    storage.onRead = () => {
      if (!storage.reads.at(-1)?.kinds.includes("checkpoint")) return;
      storage.onRead = null;
      // Larger than the whole budget, so this persist evicts the host before the repair writes.
      reader.commitTimeline(SERVER_ID, "agent-1", timeline("x".repeat(16_384)));
      void reader.flush();
    };

    expect(await reader.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
    await reader.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);
    expect(restored.projects.size).toBe(0);
    expect(restored.checkpoint).toBeUndefined();
  });

  it("repairs a malformed row's cursor when the overlapping eviction fails", async () => {
    const { storage } = await cacheWithoutBackgroundVisibility();
    const reader = createCache(storage, 8_192);
    storage.onRead = () => {
      if (!storage.reads.at(-1)?.kinds.includes("checkpoint")) return;
      storage.onRead = null;
      storage.beforeDeleteHost = async () => {
        storage.beforeDeleteHost = null;
        throw new Error("Eviction aborted");
      };
      reader.commitTimeline(SERVER_ID, "agent-1", timeline("x".repeat(16_384)));
      void reader.flush();
    };

    expect(await reader.readWorkspace(SERVER_ID, "workspace-1")).toBeUndefined();
    // A newer timeline fits the budget, so no later eviction clears the checkpoint.
    reader.commitTimeline(SERVER_ID, "agent-1", timeline());
    await reader.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);
    expect(restored.workspaces.size).toBe(0);
    expect(restored.checkpoint).toEqual({
      agents: { generation: "g", afterSeq: 12 },
      projects: { generation: "g", afterSeq: 4 },
    });
  });

  it("keeps an update queued behind the baseline that rebuilds an evicted host", async () => {
    const storage = new MemoryStorage();
    const cache = new ReplicaCache(storage, { ...noLegacyCleanup, maxBytes: 2_500 });
    cache.setHosts([SERVER_ID, "other-host"]);
    const baseline = directory();
    cache.replaceDirectoryBaseline(SERVER_ID, baseline);
    await cache.flush();
    cache.replaceDirectoryBaseline("other-host", baseline);
    await cache.flush();
    expect((await cache.readDirectory(SERVER_ID)).agents.size).toBe(0);

    const renamed = { ...agent(), title: "Renamed agent" };
    cache.replaceDirectoryBaseline(SERVER_ID, baseline);
    cache.commitDirectoryMutations(
      SERVER_ID,
      [{ kind: "agent", type: "upsert", id: renamed.id, value: renamed }],
      { agents: { generation: "g", afterSeq: 13 } },
    );
    await cache.flush();
    cache.commitDirectoryMutations(SERVER_ID, [], { agents: { generation: "g", afterSeq: 14 } });
    await cache.flush();

    const restored = await createCache(storage).readDirectory(SERVER_ID);
    expect(restored.checkpoint).toEqual({ agents: { generation: "g", afterSeq: 14 } });
    expect(restored.agents.get(renamed.id)?.title).toBe("Renamed agent");
  });

  it("runs legacy cleanup once when storage is first used", async () => {
    const storage = new MemoryStorage();
    const cache = new ReplicaCache(storage, {
      clearLegacyCache: async () => {
        storage.cleanups += 1;
      },
    });
    cache.setHosts([SERVER_ID]);

    await cache.readAgent(SERVER_ID, "missing");
    commitDirectory(cache, SERVER_ID, directory());
    await cache.flush();

    expect(storage.cleanups).toBe(1);
  });

  describe.each(["timeline", "directory"] as const)(
    "while another agent streams %s updates",
    (kind) => {
      async function streamingCache() {
        const storage = new MemoryStorage();
        const cache = createCache(storage);
        commitDirectory(cache, SERVER_ID, directory());
        cache.commitTimeline(SERVER_ID, "agent-1", timeline());
        await cache.flush();
        const readsBefore = storage.reads.length;
        const writesBefore = storage.writes;
        let chunks = 0;
        storage.onRead = () => {
          if (chunks >= 200) return;
          chunks += 1;
          if (kind === "timeline") {
            cache.commitTimeline(SERVER_ID, "agent-2", {
              ...timeline(`chunk ${chunks}`),
              agentId: "agent-2",
            });
          } else {
            cache.commitDirectoryMutations(
              SERVER_ID,
              [{ type: "upsert", kind: "agent", id: "agent-2", value: agent("agent-2") }],
              { agents: { generation: "g", afterSeq: 12 + chunks } },
            );
          }
        };
        return {
          cache,
          expectReads: (count: number, writes = 0) => {
            expect(storage.reads.length - readsBefore).toBe(count);
            expect(storage.writes - writesBefore).toBe(writes);
            expect(chunks).toBe(count);
          },
        };
      }

      it("reads another cached agent without waiting for the stream to stop", async () => {
        const { cache, expectReads } = await streamingCache();

        expect((await cache.readAgent(SERVER_ID, "agent-1"))?.title).toBe("Cached agent");
        expectReads(1);
        await cache.flush();
      });

      it("reads another cached workspace without waiting for the stream to stop", async () => {
        const { cache, expectReads } = await streamingCache();

        expect((await cache.readWorkspace(SERVER_ID, "workspace-1"))?.workspace.name).toBe("main");
        expectReads(2, 0);
        await cache.flush();
      });

      it("reads another cached timeline without waiting for the stream to stop", async () => {
        const { cache, expectReads } = await streamingCache();

        expect(await cache.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
        expectReads(1);
        await cache.flush();
      });
    },
  );

  it("reads the directory after persisting a pending baseline replacement", async () => {
    const storage = new MemoryStorage();
    const cache = createCache(storage);
    commitDirectory(cache, SERVER_ID, directory());
    cache.commitTimeline(SERVER_ID, "agent-1", timeline());
    await cache.flush();
    const replacement = directory({ agents: { generation: "g2", afterSeq: 1 } });
    replacement.projects.clear();
    replacement.agents.set("agent-2", agent("agent-2"));
    cache.replaceDirectoryBaseline(SERVER_ID, replacement);

    const read = await cache.readDirectory(SERVER_ID);

    expect([...read.agents.keys()].sort()).toEqual(["agent-1", "agent-2"]);
    expect(read.projects.size).toBe(0);
    expect(read.checkpoint).toEqual({ agents: { generation: "g2", afterSeq: 1 } });
    expect(await cache.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
    expect(storage.writes).toBe(2);
  });
});

it("retains semantic agent messages across disk-cache reconstruction", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const value = timeline();
  value.items = [
    {
      kind: "tool_call",
      id: "delivery",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 12, anchorSeq: 12 },
      payload: {
        source: "agent",
        data: {
          provider: "codex",
          callId: "delivery",
          name: "agent_message",
          status: "completed",
          error: null,
          detail: { type: "plain_text", text: "Done" },
          metadata: { intent: "Deliver result" },
          mcp: { server: "paseo", tool: "send_agent_message" },
          agentMessage: {
            event: "finished",
            sender: { id: "remote::worker", title: "Reviewer" },
            text: "Done",
          },
        },
      },
    },
  ];
  writer.commitTimeline(SERVER_ID, "agent-1", value);
  await writer.flush();
  expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toEqual(value);
});

describe("cached tool_call timeline validation", () => {
  function makeToolCallRow(
    id: string,
    detail: AgentToolCallData["detail"],
    status: "running" | "completed" | "failed" | "canceled" = "completed",
    images?: AgentToolCallData["images"],
  ): StreamItem {
    const base = {
      provider: "codex" as const,
      callId: id,
      name: detail.type,
      detail,
      ...(images !== undefined ? { images } : {}),
    };
    return {
      kind: "tool_call",
      id,
      timestamp: new Date("2026-07-18T08:02:00.000Z"),
      timelineCursor: { epoch: "epoch-1", seq: 12, anchorSeq: 12 },
      payload: {
        source: "agent",
        data:
          status === "failed"
            ? { ...base, status, error: { message: "boom" } }
            : { ...base, status, error: null },
      },
    };
  }

  async function seedRawTimeline(items: StreamItem[]) {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    writer.commitTimeline(SERVER_ID, "agent-1", {
      agentId: "agent-1",
      items,
      range: { epoch: "epoch-1", startSeq: 12, endSeq: 12 },
      hasOlder: true,
    });
    await writer.flush();
    return storage;
  }

  function rewriteStoredItem(
    storage: MemoryStorage,
    mutate: (item: Record<string, unknown>) => void,
  ) {
    const row = requireTimelineRow(storage);
    const payload = JSON.parse(row.payload) as { items: Array<Record<string, unknown>> };
    mutate(payload.items[0]!);
    storage.replace({
      ...row,
      payload: JSON.stringify(payload),
    });
  }

  it("round-trips valid tool_call items across all detail shapes and statuses", async () => {
    const items: StreamItem[] = [
      makeToolCallRow(
        "tc-worktree",
        {
          type: "worktree_setup",
          worktreePath: "/tmp/wt",
          branchName: "feat/x",
          log: "ok",
          commands: [
            {
              index: 1,
              command: "npm ci",
              cwd: "/tmp/wt",
              log: "",
              status: "completed",
              exitCode: 0,
            },
          ],
        },
        "running",
      ),
      makeToolCallRow("tc-shell", { type: "shell", command: "ls", exitCode: 0 }, "completed"),
      makeToolCallRow("tc-read", { type: "read", filePath: "README.md", offset: 1, limit: 20 }),
      makeToolCallRow(
        "tc-edit",
        { type: "edit", filePath: "a.ts", oldString: "a", newString: "b" },
        "failed",
      ),
      makeToolCallRow("tc-write", { type: "write", filePath: "b.ts", content: "hi" }, "canceled"),
      makeToolCallRow("tc-search", {
        type: "search",
        query: "ToolCall",
        toolName: "grep",
        filePaths: ["a.ts", "b.ts"],
      }),
      makeToolCallRow("tc-fetch", { type: "fetch", url: "https://example.com", code: 200 }),
      makeToolCallRow("tc-sub-agent", {
        type: "sub_agent",
        subAgentType: "Explore",
        description: "Inspect repo",
        log: "",
      }),
      makeToolCallRow("tc-plain", { type: "plain_text", label: "Note", icon: "wrench" }),
      makeToolCallRow("tc-plan", { type: "plan", text: "1. Do it" }),
      makeToolCallRow("tc-unknown", { type: "unknown", input: { a: 1 }, output: null }),
    ];

    const storage = await seedRawTimeline(items);
    const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
    expect(restored?.items).toEqual(items);
  });

  it("round-trips tool_call images including non-empty arrays and explicit empty clears", async () => {
    const withImages = makeToolCallRow(
      "tc-img",
      { type: "unknown", input: null, output: null },
      "completed",
      [
        { source: "/paseo-attachments/a.png", mimeType: "image/png", alt: "Preview A" },
        { source: "https://cdn.example.com/b.webp" },
      ],
    );
    const clearedImages = makeToolCallRow(
      "tc-cleared",
      { type: "read", filePath: "shot.png" },
      "completed",
      [],
    );

    const storage = await seedRawTimeline([withImages, clearedImages]);
    const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
    expect(restored?.items).toEqual([withImages, clearedImages]);
  });

  it("rejects malformed tool_call images arrays in cached timeline rows", async () => {
    const storage = await seedRawTimeline([
      makeToolCallRow("tc-bad-images", { type: "unknown", input: null, output: null }),
    ]);
    rewriteStoredItem(storage, (stored) => {
      const item = stored.item as Record<string, unknown>;
      item.images = [{ source: 123 }];
    });

    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
  });

  it("rejects non-tool_call payloads in a tool_call slot", async () => {
    const storage = await seedRawTimeline([
      makeToolCallRow("tc-1", { type: "shell", command: "pwd" }),
    ]);
    rewriteStoredItem(storage, (stored) => {
      stored.item = { type: "assistant_message", text: "wrong variant" };
    });

    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
  });

  it("rejects malformed tool_call envelope fields", async () => {
    const storage = await seedRawTimeline([
      makeToolCallRow("tc-1", {
        type: "search",
        query: "foo",
        filePaths: ["a.ts"],
      }),
    ]);
    rewriteStoredItem(storage, (stored) => {
      const item = stored.item as Record<string, unknown>;
      item.detail = "not-an-object";
    });

    expect(await createCache(storage).readTimeline(SERVER_ID, "agent-1")).toBeUndefined();
  });

  it("preserves forward-compatible extra fields on tool_call detail objects without rejecting", async () => {
    const original = makeToolCallRow("tc-1", {
      type: "search",
      query: "foo",
      filePaths: ["a.ts"],
    });
    const storage = await seedRawTimeline([original]);
    rewriteStoredItem(storage, (stored) => {
      const item = stored.item as Record<string, unknown> & { detail: Record<string, unknown> };
      item.extraTopLevel = "ignored";
      item.detail.extraDetailField = "forward-compat";
    });

    const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
    expect(restored?.items).toHaveLength(1);
    expect(restored?.items[0]).toMatchObject({
      kind: "tool_call",
      id: "tc-1",
      payload: {
        source: "agent",
        data: {
          callId: "tc-1",
          name: "search",
          status: "completed",
          detail: {
            type: "search",
            query: "foo",
            filePaths: ["a.ts"],
            extraDetailField: "forward-compat",
          },
        },
      },
    });
  });
});

it("heals cached user_message rows whose stored id collided on a shared provider messageId", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const sharedProviderMessageId = "9ffc3d6e-f0ff-4005-8675-e76e9c5eb5a8";
  const value = timeline();
  value.items = [
    {
      kind: "user_message",
      id: sharedProviderMessageId,
      messageId: sharedProviderMessageId,
      clientMessageId: "client-queued-1",
      text: "first queued prompt",
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    },
    {
      kind: "user_message",
      id: sharedProviderMessageId,
      messageId: sharedProviderMessageId,
      clientMessageId: "client-direct-2",
      text: "second direct prompt",
      timestamp: new Date(2),
      timelineCursor: { epoch: "epoch-1", seq: 2, anchorSeq: 2 },
    },
  ];
  writer.commitTimeline(SERVER_ID, "agent-1", value);
  await writer.flush();

  const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
  expect(restored?.items.map((item) => item.id)).toEqual(["client-queued-1", "client-direct-2"]);
  expect(restored?.items).toMatchObject([
    {
      kind: "user_message",
      id: "client-queued-1",
      clientMessageId: "client-queued-1",
      messageId: sharedProviderMessageId,
    },
    {
      kind: "user_message",
      id: "client-direct-2",
      clientMessageId: "client-direct-2",
      messageId: sharedProviderMessageId,
    },
  ]);
});

it("keeps who wrote a cached prompt", async () => {
  const storage = new MemoryStorage();
  const author = { accountId: "alex", label: "Alex", avatarRevision: null };
  const value = timeline();
  value.items = [
    {
      kind: "user_message",
      id: "m1",
      messageId: "m1",
      text: "from Alex",
      author,
      timestamp: new Date(1),
      timelineCursor: { epoch: "epoch-1", seq: 1, anchorSeq: 1 },
    },
  ];
  const writer = createCache(storage);
  writer.commitTimeline(SERVER_ID, "agent-1", value);
  await writer.flush();

  const restored = await createCache(storage).readTimeline(SERVER_ID, "agent-1");
  expect(restored?.items).toMatchObject([{ kind: "user_message", author }]);
});

it("retains workspace metadata across replica-cache reload and invalidates pre-metadata rows", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const checkpoint: DirectoryCheckpoint = {
    agents: { generation: "g", afterSeq: 12 },
    projects: { generation: "g", afterSeq: 4 },
    workspaces: { generation: "g", afterSeq: 8 },
  };
  const baseline = directory(checkpoint);
  const withMetadata = normalizeWorkspaceDescriptor({
    ...workspacePayload(),
    metadata: {
      issues: ["https://github.com/getpaseo/paseo/issues/42"],
      body: "Persisted across app restart",
    },
  });
  baseline.workspaces.set(withMetadata.id, withMetadata);
  commitDirectory(writer, SERVER_ID, baseline);
  await writer.flush();

  const restoredDirectory = await createCache(storage).readDirectory(SERVER_ID);
  const restoredWorkspace = restoredDirectory.workspaces.get(withMetadata.id);
  expect(restoredWorkspace?.metadata).toEqual({
    issues: ["https://github.com/getpaseo/paseo/issues/42"],
    body: "Persisted across app restart",
  });
  expect(createPluginWorkspaceSnapshot(restoredWorkspace!, SERVER_ID).metadata).toEqual({
    issues: ["https://github.com/getpaseo/paseo/issues/42"],
    body: "Persisted across app restart",
  });

  const restoredSingle = await createCache(storage).readWorkspace(SERVER_ID, withMetadata.id);
  expect(restoredSingle?.workspace.metadata).toEqual({
    issues: ["https://github.com/getpaseo/paseo/issues/42"],
    body: "Persisted across app restart",
  });

  // Simulate a cached workspace row written before metadata was stored: it must invalidate
  // the workspace cursor so the daemon resends workspaces with their metadata on reconnect.
  const key = `${SERVER_ID}:workspace:${withMetadata.id}`;
  const row = storage.rows.get(key)!;
  const legacyPayload = JSON.parse(row.payload) as Record<string, unknown>;
  delete legacyPayload.metadata;
  storage.rows.set(key, { ...row, payload: JSON.stringify(legacyPayload) });

  const afterLegacy = await createCache(storage).readDirectory(SERVER_ID);
  expect(afterLegacy.workspaces.size).toBe(0);
  expect(afterLegacy.checkpoint).toEqual({
    agents: checkpoint.agents,
    projects: checkpoint.projects,
  });
});

it("retains a workspace's waiting count across reload and invalidates rows written without it", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const checkpoint: DirectoryCheckpoint = {
    agents: { generation: "g", afterSeq: 12 },
    projects: { generation: "g", afterSeq: 4 },
    workspaces: { generation: "g", afterSeq: 8 },
  };
  const baseline = directory(checkpoint);
  const waiting = normalizeWorkspaceDescriptor({
    ...workspacePayload(),
    status: "waiting",
    waitingOn: 3,
  });
  baseline.workspaces.set(waiting.id, waiting);
  commitDirectory(writer, SERVER_ID, baseline);
  await writer.flush();

  const restored = await createCache(storage).readDirectory(SERVER_ID);
  expect(restored.workspaces.get(waiting.id)?.waitingOn).toBe(3);

  // A row written before the count was stored would restore as "waiting on nothing" and the
  // cursor would stay current, so it must invalidate the workspace cursor instead.
  const key = `${SERVER_ID}:workspace:${waiting.id}`;
  const row = storage.rows.get(key)!;
  const legacyPayload = JSON.parse(row.payload) as Record<string, unknown>;
  delete legacyPayload.waitingOn;
  storage.rows.set(key, { ...row, payload: JSON.stringify(legacyPayload) });

  const afterLegacy = await createCache(storage).readDirectory(SERVER_ID);
  expect(afterLegacy.workspaces.size).toBe(0);
  expect(afterLegacy.checkpoint).toEqual({
    agents: checkpoint.agents,
    projects: checkpoint.projects,
  });
});

it("retains a workspace's heartbeat count across reload and invalidates rows written without it", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const checkpoint: DirectoryCheckpoint = {
    agents: { generation: "g", afterSeq: 12 },
    projects: { generation: "g", afterSeq: 4 },
    workspaces: { generation: "g", afterSeq: 8 },
  };
  const baseline = directory(checkpoint);
  const beating = normalizeWorkspaceDescriptor({ ...workspacePayload(), heartbeatCount: 2 });
  baseline.workspaces.set(beating.id, beating);
  commitDirectory(writer, SERVER_ID, baseline);
  await writer.flush();

  const restored = await createCache(storage).readDirectory(SERVER_ID);
  expect(restored.workspaces.get(beating.id)?.heartbeatCount).toBe(2);

  // A row written before the count was stored would restore with no heartbeats while the cursor
  // stayed current, so it must invalidate the workspace cursor instead.
  const key = `${SERVER_ID}:workspace:${beating.id}`;
  const row = storage.rows.get(key)!;
  const legacyPayload = JSON.parse(row.payload) as Record<string, unknown>;
  delete legacyPayload.heartbeatCount;
  storage.rows.set(key, { ...row, payload: JSON.stringify(legacyPayload) });

  const afterLegacy = await createCache(storage).readDirectory(SERVER_ID);
  expect(afterLegacy.workspaces.size).toBe(0);
  expect(afterLegacy.checkpoint).toEqual({
    agents: checkpoint.agents,
    projects: checkpoint.projects,
  });
});

it("restores agent metadata for plugins when the directory cache reopens", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const baseline = directory();
  const metadata = { "plugin.waiting": { kind: "plan", at: "2026-07-18T08:02:00.000Z" } };
  baseline.agents.set("agent-1", { ...agent(), metadata });
  commitDirectory(writer, SERVER_ID, baseline);
  await writer.flush();

  const restored = await createCache(storage).readDirectory(SERVER_ID);
  expect(
    createPluginAgentSnapshot(restored.agents.get("agent-1")!, "workspace-1").metadata,
  ).toEqual(metadata);
  expect(restored.checkpoint).toEqual(baseline.checkpoint);
});

it("retains an agent's pending permissions across reload and preserves forward-compatible fields", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const checkpoint: DirectoryCheckpoint = {
    agents: { generation: "g", afterSeq: 12 },
    projects: { generation: "g", afterSeq: 4 },
    workspaces: { generation: "g", afterSeq: 8 },
  };
  const baseline = directory(checkpoint);
  const request = {
    id: "permission-1",
    provider: "codex" as const,
    name: "plan",
    kind: "plan" as const,
    title: "Plan approval",
    input: { plan: "Inspect the repository" },
  };
  baseline.agents.set("agent-1", { ...agent(), pendingPermissions: [request] });
  commitDirectory(writer, SERVER_ID, baseline);
  await writer.flush();

  const reader = createCache(storage);
  const restored = await reader.readDirectory(SERVER_ID);
  expect(restored.agents.get("agent-1")?.pendingPermissions).toEqual([request]);
  expect((await reader.readAgent(SERVER_ID, "agent-1"))?.pendingPermissions).toEqual([request]);
  expect(restored.checkpoint).toEqual(checkpoint);

  // Extra fields added by a newer build must not break deserialization.
  const key = `${SERVER_ID}:agent:agent-1`;
  const row = storage.rows.get(key)!;
  const extendedPayload = JSON.parse(row.payload) as {
    snapshot: { pendingPermissions: Array<Record<string, unknown>> };
  };
  extendedPayload.snapshot.pendingPermissions[0].futurePermissionField = "v2";
  storage.rows.set(key, { ...row, payload: JSON.stringify(extendedPayload) });

  const restoredExtended = await createCache(storage).readDirectory(SERVER_ID);
  expect(restoredExtended.agents.get("agent-1")?.pendingPermissions[0]).toMatchObject({
    ...request,
    futurePermissionField: "v2",
  });
  expect(restoredExtended.checkpoint).toEqual(checkpoint);
});

it("discards the agent cursor when a pre-metadata agent row is restored", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const baseline = directory({
    agents: { generation: "g", afterSeq: 12 },
    projects: { generation: "g", afterSeq: 4 },
  });
  commitDirectory(writer, SERVER_ID, baseline);
  await writer.flush();

  const key = `${SERVER_ID}:agent:agent-1`;
  const row = storage.rows.get(key)!;
  const legacyPayload = JSON.parse(row.payload) as { snapshot: Record<string, unknown> };
  delete legacyPayload.snapshot.metadata;
  storage.rows.set(key, { ...row, payload: JSON.stringify(legacyPayload) });

  const restored = await createCache(storage).readDirectory(SERVER_ID);
  expect(restored.checkpoint).toEqual({ projects: baseline.checkpoint.projects });
  expect(restored.agents.size).toBe(0);
});

it("omits supportsActiveTurnSteering on write while still restoring legacy cached rows containing it", async () => {
  const storage = new MemoryStorage();
  const writer = createCache(storage);
  const baseline = directory();
  const legacyAgent = agent("agent-steer");
  legacyAgent.capabilities = { ...legacyAgent.capabilities, supportsActiveTurnSteering: true };
  baseline.agents.set(legacyAgent.id, legacyAgent);
  commitDirectory(writer, SERVER_ID, baseline);
  await writer.flush();

  const restored = await createCache(storage).readDirectory(SERVER_ID);
  expect(
    restored.agents.get(legacyAgent.id)?.capabilities.supportsActiveTurnSteering,
  ).toBeUndefined();

  // Inject a legacy cached agent row that still includes supportsActiveTurnSteering on disk.
  const agentEntry = [...storage.rows.entries()].find(
    ([, row]) => row.kind === "agent" && row.id === legacyAgent.id,
  );
  expect(agentEntry).toBeDefined();
  const [agentKey, agentRow] = agentEntry!;
  const raw = JSON.parse(agentRow.payload) as {
    snapshot: { capabilities: Record<string, unknown> };
  };
  expect(raw.snapshot.capabilities).not.toHaveProperty("supportsActiveTurnSteering");
  raw.snapshot.capabilities.supportsActiveTurnSteering = false;
  storage.rows.set(agentKey, { ...agentRow, payload: JSON.stringify(raw) });

  const restoredLegacy = await createCache(storage).readDirectory(SERVER_ID);
  expect(restoredLegacy.agents.get(legacyAgent.id)?.id).toBe(legacyAgent.id);
});

describe("ReplicaCache asleep agent metadata", () => {
  const fullCheckpoint: DirectoryCheckpoint = {
    agents: { generation: "g", afterSeq: 12 },
    workspaces: { generation: "g", afterSeq: 8 },
    projects: { generation: "g", afterSeq: 4 },
  };

  it("round-trips availableModes, controls, options, runtimeInfo, and rewind capabilities", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const cachedAgent = richAgent();
    const baseline = directory(fullCheckpoint);
    baseline.agents.set(cachedAgent.id, cachedAgent);
    commitDirectory(writer, SERVER_ID, baseline);
    await writer.flush();

    const reader = createCache(storage);
    const restoredDirectory = await reader.readDirectory(SERVER_ID);
    const fromDirectory = restoredDirectory.agents.get(cachedAgent.id);
    const fromSingle = await reader.readAgent(SERVER_ID, cachedAgent.id);

    for (const restored of [fromDirectory, fromSingle]) {
      expect(restored?.availableModes).toEqual(cachedAgent.availableModes);
      expect(restored?.controls).toEqual(cachedAgent.controls);
      expect(restored?.options).toEqual(cachedAgent.options);
      expect(restored?.runtimeInfo).toEqual(cachedAgent.runtimeInfo);
      expect(restored?.currentModeId).toBe("auto");
      expect(restored?.model).toBe("gpt-5");
      expect(restored?.thinkingOptionId).toBe("high");
      expect(restored?.capabilities).toMatchObject({
        supportsRewindConversation: true,
        supportsRewindFiles: true,
        supportsRewindBoth: true,
      });
    }
    expect(restoredDirectory.checkpoint).toEqual(fullCheckpoint);
  });

  it("distinguishes empty collections from omitted optional metadata", async () => {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const withEmpty: Agent = {
      ...agent("agent-empty"),
      availableModes: [],
      controls: [],
      options: {},
      runtimeInfo: undefined,
    };
    const withOmitted: Agent = {
      ...agent("agent-omitted"),
      availableModes: [],
      controls: undefined,
      options: undefined,
      runtimeInfo: undefined,
    };
    writer.commitDirectoryMutations(SERVER_ID, [
      { kind: "agent", type: "upsert", id: withEmpty.id, value: withEmpty },
      { kind: "agent", type: "upsert", id: withOmitted.id, value: withOmitted },
    ]);
    await writer.flush();

    const omittedRow = storage.rows.get(`${SERVER_ID}:agent:${withOmitted.id}`)!;
    const omittedRaw = JSON.parse(omittedRow.payload) as { snapshot: Record<string, unknown> };
    expect(omittedRaw.snapshot).not.toHaveProperty("controls");
    expect(omittedRaw.snapshot).not.toHaveProperty("options");
    expect(omittedRaw.snapshot).not.toHaveProperty("runtimeInfo");

    const reader = createCache(storage);
    const restoredEmpty = await reader.readAgent(SERVER_ID, withEmpty.id);
    const restoredOmitted = await reader.readAgent(SERVER_ID, withOmitted.id);

    expect(restoredEmpty?.availableModes).toEqual([]);
    expect(restoredEmpty?.controls).toEqual([]);
    expect(restoredEmpty?.options).toEqual({});
    expect(restoredEmpty?.runtimeInfo).toBeUndefined();

    expect(restoredOmitted?.availableModes).toEqual([]);
    expect(restoredOmitted?.controls).toBeUndefined();
    expect(restoredOmitted?.options).toBeUndefined();
    expect(restoredOmitted?.runtimeInfo).toBeUndefined();
  });

  async function seedRichAgentWithEdit(
    mutateSnapshot: (snapshot: Record<string, unknown>) => void,
  ): Promise<{ storage: MemoryStorage; agentKey: string }> {
    const storage = new MemoryStorage();
    const writer = createCache(storage);
    const baseline = directory(fullCheckpoint);
    baseline.agents.set("agent-1", richAgent());
    writer.replaceDirectoryBaseline(SERVER_ID, baseline);
    writer.commitTimeline(SERVER_ID, "agent-1", timeline());
    await writer.flush();

    const agentKey = `${SERVER_ID}:agent:agent-1`;
    const agentRow = storage.rows.get(agentKey);
    if (!agentRow) throw new Error(`missing seeded agent row ${agentKey}`);
    const raw = JSON.parse(agentRow.payload) as { snapshot: Record<string, unknown> };
    mutateSnapshot(raw.snapshot);
    storage.rows.set(agentKey, { ...agentRow, payload: JSON.stringify(raw) });
    return { storage, agentKey };
  }

  it("accepts forward-compatible extra fields on snapshot and nested modes, controls, and runtimeInfo", async () => {
    const { storage } = await seedRichAgentWithEdit((snapshot) => {
      const availableModes = snapshot.availableModes as Array<Record<string, unknown>>;
      const controls = snapshot.controls as Array<Record<string, unknown>>;
      const runtimeInfo = snapshot.runtimeInfo as Record<string, unknown>;
      snapshot.futureField = "forward-compatible";
      availableModes[0].futureModeField = true;
      controls[0].futureControlField = "v2";
      runtimeInfo.futureRuntimeField = 123;
    });

    const reader = createCache(storage);
    const restored = await reader.readDirectory(SERVER_ID);
    expect(restored.agents.get("agent-1")?.availableModes[0]?.id).toBe("auto");
    expect(restored.agents.get("agent-1")?.controls?.[0]?.key).toBe("fast");
    expect(restored.agents.get("agent-1")?.runtimeInfo?.sessionId).toBe("sess-1");
    expect(restored.checkpoint).toEqual(fullCheckpoint);
  });

  it.each([
    [
      "non-array availableModes",
      (snapshot: Record<string, unknown>) => {
        snapshot.availableModes = "not-an-array";
      },
    ],
    [
      "non-array pendingPermissions",
      (snapshot: Record<string, unknown>) => {
        snapshot.pendingPermissions = "not-an-array";
      },
    ],
    [
      "non-record pendingPermissions entry",
      (snapshot: Record<string, unknown>) => {
        snapshot.pendingPermissions = ["not-a-record"];
      },
    ],
    [
      "pendingPermissions entry missing required fields",
      (snapshot: Record<string, unknown>) => {
        snapshot.pendingPermissions = [{ id: "permission-1", provider: "codex" }];
      },
    ],
    [
      "pendingPermissions entry with malformed nested action",
      (snapshot: Record<string, unknown>) => {
        snapshot.pendingPermissions = [
          {
            id: "permission-1",
            provider: "codex",
            name: "plan",
            kind: "plan",
            actions: [null],
          },
        ];
      },
    ],
    [
      "non-array controls",
      (snapshot: Record<string, unknown>) => {
        snapshot.controls = "not-an-array";
      },
    ],
    [
      "non-record options",
      (snapshot: Record<string, unknown>) => {
        snapshot.options = ["not-a-record"];
      },
    ],
    [
      "non-record runtimeInfo",
      (snapshot: Record<string, unknown>) => {
        snapshot.runtimeInfo = ["not-a-record"];
      },
    ],
    [
      "invalid createdAt timestamp",
      (snapshot: Record<string, unknown>) => {
        snapshot.createdAt = "not-a-date";
      },
    ],
  ])(
    "self-heals %s via readDirectory without losing other entities or timelines",
    async (_caseName, mutateSnapshot) => {
      const { storage, agentKey } = await seedRichAgentWithEdit(mutateSnapshot);

      const reader = createCache(storage);
      const restored = await reader.readDirectory(SERVER_ID);

      expect(restored.agents.size).toBe(0);
      expect(restored.workspaces.size).toBe(1);
      expect(restored.projects.size).toBe(1);
      expect(restored.checkpoint).toEqual({
        workspaces: fullCheckpoint.workspaces,
        projects: fullCheckpoint.projects,
      });
      expect(storage.rows.has(agentKey)).toBe(false);
      expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
    },
  );

  it("self-heals malformed agent row via readAgent without losing other cursors or timelines", async () => {
    const { storage, agentKey } = await seedRichAgentWithEdit((snapshot) => {
      snapshot.runtimeInfo = ["not-a-record"];
    });

    const reader = createCache(storage);
    expect(await reader.readAgent(SERVER_ID, "agent-1")).toBeUndefined();
    expect(storage.rows.has(agentKey)).toBe(false);
    expect(await reader.readTimeline(SERVER_ID, "agent-1")).toEqual(timeline());
    expect((await reader.readDirectory(SERVER_ID)).checkpoint).toEqual({
      workspaces: fullCheckpoint.workspaces,
      projects: fullCheckpoint.projects,
    });
  });
});
