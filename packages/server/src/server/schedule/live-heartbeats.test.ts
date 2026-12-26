import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import type { SyncCollectionDelta } from "@getpaseo/protocol/sync/descriptor";
import { LiveHeartbeatCollection } from "@getpaseo/protocol/sync/resources";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { ProjectIconStore } from "../../utils/project-custom-icon.js";
import { Session } from "../session.js";
import { SessionDelivery } from "../session/owned-subscriptions/index.js";
import { handleSyncRequest, SyncRefusedError, type SyncLiveFrame } from "../sync/index.js";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import {
  asAgentManager,
  asAgentStorage,
  asCheckoutDiffManager,
  asDaemonConfigStore,
  asDownloadTokenStore,
  asGitHubService,
  asPushNotifications,
  asWorkspaceGitService,
  createAgentMessageDeliveryStub,
  createMessageReceiptsStub,
  createProviderSnapshotManagerStub,
  createTestCreationService,
  createTestProjectConfigResources,
  findByType,
} from "../test-utils/session-stubs.js";
import { createStub } from "../test-utils/class-mocks.js";
import type { SessionOutboundMessage } from "../messages.js";
import { createLiveHeartbeatsBackend } from "./live-heartbeats.js";
import { ScheduleService, type ScheduleServiceOptions } from "./service.js";
import { ScheduleStore } from "./store.js";

const AGENT_A = "11111111-1111-4111-8111-111111111111";
const AGENT_B = "22222222-2222-4222-8222-222222222222";

function createTestScheduleService(
  paseoHome: string,
  options: {
    now?: () => Date;
    runner?: ScheduleServiceOptions["runner"];
  } = {},
) {
  const logger = createTestLogger();
  const backgroundWorkCalls: Array<{ op: "set" | "remove"; agentId: string; id: string }> = [];
  const agentManager = createStub<ScheduleServiceOptions["agentManager"]>({
    setDaemonBackgroundWork: (entry) => {
      backgroundWorkCalls.push({ op: "set", agentId: entry.agentId, id: entry.id });
    },
    removeDaemonBackgroundWork: (entry) => {
      backgroundWorkCalls.push({ op: "remove", agentId: entry.agentId, id: entry.id });
    },
  });
  const service = new ScheduleService({
    paseoHome,
    logger,
    agentManager,
    agentStorage: createStub<ScheduleServiceOptions["agentStorage"]>({}),
    createAgent: createStub<ScheduleServiceOptions["createAgent"]>({}),
    createDirectoryWorkspace: async () => {
      throw new Error("not used");
    },
    createPaseoWorktreeWorkspace: async () => {
      throw new Error("not used");
    },
    archiveWorkspace: async () => {},
    now: options.now ?? (() => new Date("2026-12-08T10:00:00.000Z")),
    runner: options.runner ?? (async () => ({ agentId: null, output: "ok" })),
  });
  return { service, backgroundWorkCalls };
}

describe("ScheduleStore.onChange multiple listeners", () => {
  let dir = "";

  beforeEach(async () => {
    dir = await createTempDir("paseo-schedule-store-listeners-");
  });

  afterEach(async () => {
    await removeTempDir(dir);
  });

  test("delivers defensive clones to both constructor and registered listeners and supports unsubscribe", async () => {
    const firstEvents: Array<{ id: string; change: "write" | "delete" }> = [];
    const secondEvents: Array<{ id: string; change: "write" | "delete" }> = [];

    const store = new ScheduleStore(dir, createTestLogger(), (schedule, change) => {
      firstEvents.push({ id: schedule.id, change });
      schedule.prompt = "mutated-by-first";
    });
    const unsubscribeSecond = store.onChange((schedule, change) => {
      secondEvents.push({ id: schedule.id, change });
      expect(schedule.prompt).not.toBe("mutated-by-first");
    });

    const created = await store.create({
      name: "Probe",
      prompt: "Check health",
      cadence: { type: "cron", expression: "0 8 * * *" },
      target: { type: "agent", agentId: AGENT_A },
      status: "active",
      createdAt: "2026-12-08T10:00:00.000Z",
      updatedAt: "2026-12-08T10:00:00.000Z",
      nextRunAt: "2026-12-09T08:00:00.000Z",
      lastRunAt: null,
      pausedAt: null,
      expiresAt: null,
      maxRuns: null,
      runs: [],
    });

    expect(firstEvents).toEqual([{ id: created.id, change: "write" }]);
    expect(secondEvents).toEqual([{ id: created.id, change: "write" }]);

    unsubscribeSecond();
    await store.delete(created.id);

    expect(firstEvents).toEqual([
      { id: created.id, change: "write" },
      { id: created.id, change: "delete" },
    ]);
    expect(secondEvents).toEqual([{ id: created.id, change: "write" }]);
  });
});

describe("createLiveHeartbeatsBackend", () => {
  let paseoHome = "";

  beforeEach(async () => {
    paseoHome = await createTempDir("paseo-live-heartbeats-");
  });

  afterEach(async () => {
    await removeTempDir(paseoHome);
  });

  test("tracks create, pause, resume, run bookkeeping, complete, and delete while ignoring new-agent schedules", async () => {
    let now = new Date("2026-12-08T10:00:00.000Z");
    const { service, backgroundWorkCalls } = createTestScheduleService(paseoHome, {
      now: () => now,
      runner: async () => ({ agentId: AGENT_A, output: "done" }),
    });
    await service.start();
    const listSpy = vi.spyOn(service, "listLiveAgentHeartbeats");
    const backend = createLiveHeartbeatsBackend({ scheduleService: service });
    const frames: SyncLiveFrame<SyncCollectionDelta<ScheduleSummary, null>>[] = [];
    const unsubscribe = backend.subscribe({}, (frame) => frames.push(frame));

    try {
      const initial = await backend.read({});
      expect(initial.mode).toBe("snapshot");
      if (initial.mode !== "snapshot") throw new Error("expected snapshot");
      expect(initial.snapshot).toEqual({ items: [], meta: null });
      const readsAfterInitial = listSpy.mock.calls.length;

      // new-agent schedules are completely ignored (no re-read, no delta).
      const newAgent = await service.create({
        name: "Nightly sweep",
        prompt: "Audit repo",
        cadence: { type: "cron", expression: "0 2 * * *" },
        target: { type: "new-agent", config: { provider: "codex", cwd: "/tmp" } },
      });
      await service.pause(newAgent.id);
      await service.delete(newAgent.id);
      await backend.flush({});
      expect(listSpy.mock.calls.length).toBe(readsAfterInitial);
      expect(frames).toHaveLength(0);

      // Creating an agent heartbeat updates both syncHeartbeat and liveHeartbeats.
      const created = await service.create({
        name: "Build check",
        prompt: "Check CI",
        cadence: { type: "cron", expression: "0 12 * * *" },
        target: { type: "agent", agentId: AGENT_A },
        maxRuns: 2,
      });
      await backend.flush({});
      expect(backgroundWorkCalls).toContainEqual({
        op: "set",
        agentId: AGENT_A,
        id: created.id,
      });
      expect(frames).toHaveLength(1);
      expect(frames[0]!.event.upserts).toHaveLength(1);
      expect(frames[0]!.event.upserts[0]!.value).toMatchObject({
        id: created.id,
        status: "active",
        target: { type: "agent", agentId: AGENT_A },
      });
      expect(frames[0]!.event.upserts[0]!.value).not.toHaveProperty("runs");

      // Pause emits an upsert keeping the heartbeat in the live collection.
      await service.pause(created.id);
      await backend.flush({});
      expect(frames).toHaveLength(2);
      expect(frames[1]!.event.upserts[0]!.value).toMatchObject({
        id: created.id,
        status: "paused",
        nextRunAt: null,
      });
      expect(frames[1]!.event.removals).toEqual([]);

      // Resume emits an upsert with status active and nextRunAt restored.
      now = new Date("2026-12-08T10:30:00.000Z");
      await service.resume(created.id);
      await backend.flush({});
      expect(frames).toHaveLength(3);
      expect(frames[2]!.event.upserts[0]!.value).toMatchObject({
        id: created.id,
        status: "active",
      });
      expect(frames[2]!.event.upserts[0]!.value.nextRunAt).toBeTruthy();

      // Run bookkeeping updates lastRunAt / nextRunAt on live heartbeat.
      now = new Date("2026-12-08T11:00:00.000Z");
      const afterRun = await service.runOnce(created.id);
      await backend.flush({});
      const latestAfterRun = frames.at(-1)!;
      expect(latestAfterRun.event.upserts[0]!.value).toMatchObject({
        id: created.id,
        status: "active",
        lastRunAt: afterRun.lastRunAt,
        nextRunAt: afterRun.nextRunAt,
      });
      expect(latestAfterRun.event.upserts[0]!.value).not.toHaveProperty("runs");

      // Completing drops it from read() and emits a removal delta.
      await service.completeForAgent(AGENT_A);
      await backend.flush({});
      const afterComplete = frames.at(-1)!;
      expect(afterComplete.event.removals).toEqual([{ id: created.id, seq: afterComplete.seq }]);
      expect(afterComplete.event.upserts).toEqual([]);

      // Deleting an active heartbeat also emits a removal delta.
      const second = await service.create({
        name: "Second probe",
        prompt: "Ping",
        cadence: { type: "cron", expression: "0 14 * * *" },
        target: { type: "agent", agentId: AGENT_A },
      });
      await backend.flush({});
      const countBeforeDelete = frames.length;
      await service.delete(second.id);
      await backend.flush({});
      expect(frames.length).toBe(countBeforeDelete + 1);
      const afterDelete = frames.at(-1)!;
      expect(afterDelete.event.removals).toEqual([{ id: second.id, seq: afterDelete.seq }]);
      expect(afterDelete.event.upserts).toEqual([]);

      const finalSnapshot = await backend.read({});
      expect(finalSnapshot.mode).toBe("snapshot");
      if (finalSnapshot.mode === "snapshot") {
        expect(finalSnapshot.snapshot.items).toEqual([]);
      }
    } finally {
      unsubscribe();
      backend.close();
      await service.stop();
    }
  });
});

describe("Session heartbeat.live authorization and scope filtering", () => {
  let paseoHome = "";

  beforeEach(async () => {
    paseoHome = await createTempDir("paseo-live-heartbeats-session-");
  });

  afterEach(async () => {
    await removeTempDir(paseoHome);
  });

  function createTestSession(options: {
    scheduleService: ScheduleService;
    liveHeartbeats: ReturnType<typeof createLiveHeartbeatsBackend>;
    permissions: readonly (typeof OWNER_PERMISSIONS)[number][];
    scope?: { workspaceIds?: string[] };
    agentsById: Map<string, { workspaceId: string; cwd: string }>;
    storedAgentsById?: Map<string, { workspaceId: string; cwd: string }>;
  }) {
    const messages: SessionOutboundMessage[] = [];
    const logger = createTestLogger();
    const { workspaceFileObserver, projectConfigStore } = createTestProjectConfigResources();
    const workspaces = new Map([
      [
        "ws-a",
        {
          id: "ws-a",
          projectId: null,
          name: "WS A",
          cwd: "/tmp/ws-a",
          branch: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          archivedAt: null,
          pinnedAt: null,
          lastActivityAt: "2026-12-01T00:00:00.000Z",
          background: false,
        },
      ],
      [
        "ws-b",
        {
          id: "ws-b",
          projectId: null,
          name: "WS B",
          cwd: "/tmp/ws-b",
          branch: null,
          worktreeRoot: null,
          isPaseoOwnedWorktree: false,
          mainRepoRoot: null,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          archivedAt: null,
          pinnedAt: null,
          lastActivityAt: "2026-12-01T00:00:00.000Z",
          background: false,
        },
      ],
    ]);
    const session = new Session({
      clientId: "test-client",
      onMessage: (message) => messages.push(message),
      onMessageToSource: (_source, message) => messages.push(message),
      logger,
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      paseoHome,
      projectIconStore: new ProjectIconStore({ paseoHome }),
      agentManager: asAgentManager({
        getAgent: (agentId: string) => options.agentsById.get(agentId),
        listAgents: () => [],
        subscribe: () => () => {},
      }),
      agentStorage: asAgentStorage({
        get: async (agentId: string) =>
          options.agentsById.get(agentId) ?? options.storedAgentsById?.get(agentId) ?? null,
      }),
      messageReceipts: createMessageReceiptsStub(),
      agentMessages: createAgentMessageDeliveryStub(),
      workspaceFileObserver,
      projectConfigStore,
      creationService: createTestCreationService(),
      projectRegistry: createStub({ list: async () => [], subscribeToMutations: undefined }),
      workspaceRegistry: createStub({
        listActive: async () => [...workspaces.values()],
        get: async (id: string) => workspaces.get(id) ?? null,
        list: async () => [],
        listArchived: async () => [],
        peekSync: () => undefined,
        peekNearDirectories: () => [],
        subscribeToMutations: undefined,
      }),
      scheduleService: options.scheduleService,
      liveHeartbeats: options.liveHeartbeats,
      checkoutDiffManager: asCheckoutDiffManager({}),
      github: asGitHubService({}),
      workspaceGitService: asWorkspaceGitService({}),
      daemonConfigStore: asDaemonConfigStore({
        readServicePorts: async () => undefined,
        get: vi.fn(() => ({ mcp: { injectIntoAgents: false }, providers: {} })),
        onChange: vi.fn(() => () => {}),
      }),
      providerSnapshotManager: createProviderSnapshotManagerStub().manager,
      permissions: options.permissions,
      scope: options.scope,
    });
    const source = {};
    session.updateClientCapabilities({ owned_subscriptions: true }, source);
    return { session, messages, source };
  }

  test("filters snapshots and live updates by session scope while passing removals through safely", async () => {
    const { service } = createTestScheduleService(paseoHome);
    const liveHeartbeats = createLiveHeartbeatsBackend({ scheduleService: service });
    const agentsById = new Map([
      [AGENT_A, { workspaceId: "ws-a", cwd: "/tmp/ws-a" }],
      [AGENT_B, { workspaceId: "ws-b", cwd: "/tmp/ws-b" }],
    ]);

    const hbA = await service.create({
      name: "Heartbeat A",
      prompt: "Check A",
      cadence: { type: "cron", expression: "0 8 * * *" },
      target: { type: "agent", agentId: AGENT_A },
    });
    const hbB = await service.create({
      name: "Heartbeat B",
      prompt: "Check B",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "agent", agentId: AGENT_B },
    });

    const { session, messages, source } = createTestSession({
      scheduleService: service,
      liveHeartbeats,
      permissions: OWNER_PERMISSIONS,
      scope: { workspaceIds: ["ws-a"] },
      agentsById,
    });

    try {
      await session.handleMessage(
        {
          type: "heartbeat.live.sync.request",
          requestId: "req-1",
          args: {},
          subscribe: {},
        },
        source,
      );

      const syncResponse = findByType(messages, "heartbeat.live.sync.response");
      expect(syncResponse?.payload.error).toBeNull();
      expect(syncResponse?.payload.snapshot?.items.map((item) => item.value.id)).toEqual([hbA.id]);
      const initialSync = syncResponse?.payload.sync;
      expect(initialSync).toBeDefined();

      const updates = () =>
        messages.filter(
          (
            message,
          ): message is Extract<SessionOutboundMessage, { type: "heartbeat.live.update" }> =>
            message.type === "heartbeat.live.update",
        );

      // Updating out-of-scope heartbeat B emits NO update frame.
      await service.pause(hbB.id);
      await liveHeartbeats.flush({});
      expect(updates()).toHaveLength(0);

      // Updating in-scope heartbeat A emits an update frame.
      await service.pause(hbA.id);
      await liveHeartbeats.flush({});
      await vi.waitFor(() => expect(updates()).toHaveLength(1));
      expect(updates()[0]!.payload.event.upserts.map((entry) => entry.value.id)).toEqual([hbA.id]);

      // Deleting out-of-scope heartbeat B emits NO frame (neither ID nor removal leaked on wire).
      await service.delete(hbB.id);
      await liveHeartbeats.flush({});
      await Promise.resolve();
      expect(updates()).toHaveLength(1);

      // Deleting in-scope heartbeat A emits its removal delta.
      await service.delete(hbA.id);
      await liveHeartbeats.flush({});
      await vi.waitFor(() => expect(updates()).toHaveLength(2));
      expect(updates()[1]!.payload.event.removals.map((entry) => entry.id)).toEqual([hbA.id]);

      // Resumed catch-up from the initial cursor delivers ONLY hbA's removal and never leaks hbB.
      await session.handleMessage(
        {
          type: "heartbeat.live.sync.request",
          requestId: "req-resume",
          args: {},
          sync: { epoch: initialSync!.epoch, afterSeq: initialSync!.headSeq },
        },
        source,
      );
      const resumeResponse = messages.find(
        (
          message,
        ): message is Extract<SessionOutboundMessage, { type: "heartbeat.live.sync.response" }> =>
          message.type === "heartbeat.live.sync.response" &&
          message.payload.requestId === "req-resume",
      );
      expect(resumeResponse?.payload.error).toBeNull();
      expect(resumeResponse?.payload.sync?.mode).toBe("changes");
      expect(resumeResponse?.payload.delta?.upserts).toEqual([]);
      expect(resumeResponse?.payload.delta?.removals.map((entry) => entry.id)).toEqual([hbA.id]);
    } finally {
      await session.cleanup();
      liveHeartbeats.close();
      await service.stop();
    }
  });

  test("delivers ordered live updates for stored-only agents in scope", async () => {
    const { service } = createTestScheduleService(paseoHome);
    const liveHeartbeats = createLiveHeartbeatsBackend({ scheduleService: service });
    const hbA = await service.create({
      name: "Stored agent heartbeat",
      prompt: "Check stored agent",
      cadence: { type: "cron", expression: "0 8 * * *" },
      target: { type: "agent", agentId: AGENT_A },
    });
    await service.pause(hbA.id);

    // Agent exists only in storage (e.g. after daemon restart before agent reload).
    const { session, messages, source } = createTestSession({
      scheduleService: service,
      liveHeartbeats,
      permissions: OWNER_PERMISSIONS,
      scope: { workspaceIds: ["ws-a"] },
      agentsById: new Map(),
      storedAgentsById: new Map([[AGENT_A, { workspaceId: "ws-a", cwd: "/tmp/ws-a" }]]),
    });

    try {
      await session.handleMessage(
        {
          type: "heartbeat.live.sync.request",
          requestId: "req-stored",
          args: {},
          subscribe: {},
        },
        source,
      );

      const snapshot = findByType(messages, "heartbeat.live.sync.response");
      expect(snapshot?.payload.snapshot?.items.map((item) => item.value.status)).toEqual([
        "paused",
      ]);

      const updates = () =>
        messages.filter(
          (
            message,
          ): message is Extract<SessionOutboundMessage, { type: "heartbeat.live.update" }> =>
            message.type === "heartbeat.live.update",
        );

      await service.resume(hbA.id);
      await liveHeartbeats.flush({});
      await service.delete(hbA.id);
      await liveHeartbeats.flush({});

      await vi.waitFor(() => expect(updates()).toHaveLength(2));
      expect(updates()[0]!.payload.event.upserts[0]!.value).toMatchObject({
        id: hbA.id,
        status: "active",
      });
      expect(updates()[1]!.payload.event.removals.map((entry) => entry.id)).toEqual([hbA.id]);
      expect(updates()[1]!.payload.prevSeq).toBe(updates()[0]!.payload.seq);
    } finally {
      await session.cleanup();
      liveHeartbeats.close();
      await service.stop();
    }
  });

  test("falls back to a scoped snapshot when catch-up removal ownership was evicted", async () => {
    const { service } = createTestScheduleService(paseoHome);
    const liveHeartbeats = createLiveHeartbeatsBackend({
      scheduleService: service,
      maxTrackedAgentIds: 2,
    });
    const agentsById = new Map([
      [AGENT_A, { workspaceId: "ws-a", cwd: "/tmp/ws-a" }],
      [AGENT_B, { workspaceId: "ws-b", cwd: "/tmp/ws-b" }],
    ]);

    const hbA = await service.create({
      name: "Heartbeat A",
      prompt: "Check A",
      cadence: { type: "cron", expression: "0 8 * * *" },
      target: { type: "agent", agentId: AGENT_A },
    });

    const initial = await liveHeartbeats.read({});
    expect(initial.mode).toBe("snapshot");

    // Delete hbA while offline, then create two unrelated heartbeats to evict hbA's owner entry
    // while VersionedCollection still retains hbA's tombstone.
    await service.delete(hbA.id);
    await liveHeartbeats.flush({});
    await service.create({
      name: "Heartbeat B1",
      prompt: "Check B1",
      cadence: { type: "cron", expression: "0 9 * * *" },
      target: { type: "agent", agentId: AGENT_B },
    });
    await service.create({
      name: "Heartbeat B2",
      prompt: "Check B2",
      cadence: { type: "cron", expression: "0 10 * * *" },
      target: { type: "agent", agentId: AGENT_B },
    });
    await liveHeartbeats.flush({});
    expect(liveHeartbeats.agentIdFor(hbA.id)).toBeUndefined();

    const { session, messages, source } = createTestSession({
      scheduleService: service,
      liveHeartbeats,
      permissions: OWNER_PERMISSIONS,
      scope: { workspaceIds: ["ws-a"] },
      agentsById,
    });

    try {
      await session.handleMessage(
        {
          type: "heartbeat.live.sync.request",
          requestId: "req-evicted",
          args: {},
          sync: { epoch: initial.epoch, afterSeq: initial.headSeq },
        },
        source,
      );

      const response = findByType(messages, "heartbeat.live.sync.response");
      expect(response?.payload.error).toBeNull();
      expect(response?.payload.sync?.mode).toBe("snapshot");
      expect(response?.payload.sync?.reason).toBe("cursor_expired");
      expect(response?.payload.snapshot?.items).toEqual([]);
    } finally {
      await session.cleanup();
      liveHeartbeats.close();
      await service.stop();
    }
  });

  test("rejects unauthorized sessions without automation.manage", async () => {
    const { service } = createTestScheduleService(paseoHome);
    const liveHeartbeats = createLiveHeartbeatsBackend({ scheduleService: service });
    const { session, messages, source } = createTestSession({
      scheduleService: service,
      liveHeartbeats,
      permissions: ["workspace.read"],
      agentsById: new Map(),
    });

    try {
      await session.handleMessage(
        {
          type: "heartbeat.live.sync.request",
          requestId: "req-denied",
          args: {},
          subscribe: {},
        },
        source,
      );

      const rpcError = findByType(messages, "rpc_error");
      expect(rpcError?.payload).toMatchObject({
        requestId: "req-denied",
        requestType: "heartbeat.live.sync.request",
        code: "access_denied",
      });

      // Also verify SyncRefusedError("forbidden") through handleSyncRequest directly.
      const directMessages: SessionOutboundMessage[] = [];
      const delivery = new SessionDelivery((_target, msg) => directMessages.push(msg));
      const directSocket = {};
      delivery.attach(directSocket, true);
      await handleSyncRequest({
        resource: LiveHeartbeatCollection,
        backend: liveHeartbeats,
        delivery,
        emitForSource: (msg) => directMessages.push(msg),
        request: { requestId: "req-forbidden", args: {}, subscribe: {} },
        sourceSocket: directSocket,
        authorize: () => {
          throw new SyncRefusedError("forbidden", "Missing automation.manage");
        },
      });
      await delivery.close();

      const response = findByType(directMessages, "heartbeat.live.sync.response");
      expect(response?.payload).toMatchObject({
        requestId: "req-forbidden",
        error: "Missing automation.manage",
        errorCode: "forbidden",
      });
    } finally {
      await session.cleanup();
      liveHeartbeats.close();
      await service.stop();
    }
  });
});
