import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import type { SessionScope } from "@getpaseo/protocol/access";
import { DAEMON_PERMISSIONS, type DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { ScheduleSummary, StoredSchedule } from "@getpaseo/protocol/schedule/types";
import type { SyncCollectionDelta } from "@getpaseo/protocol/sync/descriptor";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { agentStorageSchema, type StoredAgentRecord } from "../agent/agent-storage.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import { Session, type SessionOptions } from "../session.js";
import { ScheduleSession } from "../session/schedule/schedule-session.js";
import { ProjectIconStore } from "../../utils/project-custom-icon.js";
import { createStub } from "../test-utils/class-mocks.js";
import { TestAgentStorage } from "../test-utils/agent-storage.js";
import {
  asCheckoutDiffManager,
  asDaemonConfigStore,
  asDownloadTokenStore,
  asPushNotifications,
  asTerminalManager,
  createAgentMessageDeliveryStub,
  createMessageReceiptsStub,
  createTestCreationService,
  createTestProjectConfigResources,
} from "../test-utils/session-stubs.js";
import { createWorkspaceRuntimeStore } from "../workspace-runtime-store/index.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";
import { createLiveHeartbeatsBackend, type LiveHeartbeatsBackend } from "./live-heartbeats.js";
import type { ScheduleService } from "./service.js";
import { ScheduleStore } from "./store.js";

const AGENT_A = "11111111-1111-4111-8111-111111111111";
const AGENT_B = "22222222-2222-4222-8222-222222222222";
const WS_A = "wks_alpha";
const WS_B = "wks_beta";

type HeartbeatResponse = Extract<SessionOutboundMessage, { type: "heartbeat.live.sync.response" }>;
type HeartbeatUpdate = Extract<SessionOutboundMessage, { type: "heartbeat.live.update" }>;

function makeStoredSchedule(
  overrides: Partial<Omit<StoredSchedule, "id">> = {},
): Omit<StoredSchedule, "id"> {
  return {
    name: "Probe",
    prompt: "Check status",
    cadence: { type: "every", everyMs: 60_000 },
    target: { type: "agent", agentId: AGENT_A },
    status: "active",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    nextRunAt: "2026-12-01T00:01:00.000Z",
    lastRunAt: null,
    pausedAt: null,
    expiresAt: null,
    maxRuns: null,
    runs: [],
    ...overrides,
  };
}

function makeWorkspace(workspaceId: string, cwd: string): PersistedWorkspaceRecord {
  return {
    workspaceId,
    projectId: "proj-1",
    cwd,
    worktreeType: "local",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeStoredAgent(id: string, workspaceId: string, cwd: string): StoredAgentRecord {
  return {
    id,
    provider: "claude",
    cwd,
    workspaceId,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    labels: {},
    lastStatus: "idle",
  };
}

describe("LiveHeartbeatsBackend", () => {
  let tempDir: string;
  let store: ScheduleStore;
  let backend: LiveHeartbeatsBackend;

  beforeEach(() => {
    tempDir = createTempDirSync("paseo-live-hb-");
    store = new ScheduleStore(path.join(tempDir, "schedules"), createTestLogger());
    backend = createLiveHeartbeatsBackend({ scheduleService: store });
  });

  afterEach(() => {
    backend.close();
    removeTempDirSync(tempDir);
  });

  test("emits create, pause, resume, complete, and delete deltas and ignores new-agent writes", async () => {
    const frames: Array<{ seq: number; event: SyncCollectionDelta<ScheduleSummary, null> }> = [];
    const detach = backend.subscribe({}, (frame) => frames.push(frame));

    const initial = await backend.read({});
    expect(initial.mode).toBe("snapshot");
    if (initial.mode !== "snapshot") throw new Error("expected snapshot");
    expect(initial.snapshot).toEqual({ items: [], meta: null });

    const created = await store.create(makeStoredSchedule());
    await backend.flush({});
    expect(frames).toHaveLength(1);
    expect(frames[0]?.event.upserts.map((u) => [u.value.id, u.value.status])).toEqual([
      [created.id, "active"],
    ]);

    // new-agent schedules are ignored completely (no frame, no sequence advance).
    await store.create(
      makeStoredSchedule({
        target: { type: "new-agent", config: { provider: "claude", cwd: tempDir } },
      }),
    );
    await backend.flush({});
    expect(frames).toHaveLength(1);

    await store.update(created.id, (s) => ({
      ...s,
      status: "paused",
      pausedAt: "2026-12-01T00:02:00.000Z",
      nextRunAt: null,
    }));
    await backend.flush({});
    expect(frames.at(-1)?.event.upserts[0]?.value.status).toBe("paused");

    await store.update(created.id, (s) => ({
      ...s,
      status: "active",
      pausedAt: null,
      nextRunAt: "2026-12-01T00:03:00.000Z",
    }));
    await backend.flush({});
    expect(frames.at(-1)?.event.upserts[0]?.value.status).toBe("active");

    // Completing removes it from the live collection.
    await store.update(created.id, (s) => ({
      ...s,
      status: "completed",
      nextRunAt: null,
    }));
    await backend.flush({});
    expect(frames.at(-1)?.event.removals.map((r) => r.id)).toEqual([created.id]);

    // Deleting a second live heartbeat also emits a removal.
    const second = await store.create(
      makeStoredSchedule({ createdAt: "2026-12-01T00:04:00.000Z" }),
    );
    await backend.flush({});
    await store.delete(second.id);
    await backend.flush({});
    expect(frames.at(-1)?.event.removals.map((r) => r.id)).toEqual([second.id]);

    detach();
  });
});

describe("Session heartbeat.live sync & scoping", () => {
  let tempDir: string;
  let database: DaemonDatabase;
  let agentStorage: TestAgentStorage;
  let store: ScheduleStore;
  let liveHeartbeats: LiveHeartbeatsBackend;
  const sessions: Session[] = [];

  beforeEach(async () => {
    tempDir = createTempDirSync("paseo-live-hb-session-");
    const logger = createTestLogger();
    database = openDaemonDatabase({
      path: ":memory:",
      modules: [agentStorageSchema],
      logger,
    });
    agentStorage = new TestAgentStorage(path.join(tempDir, "agents"), logger, { database });
    await agentStorage.initialize();
    store = new ScheduleStore(path.join(tempDir, "schedules"), logger);
    liveHeartbeats = createLiveHeartbeatsBackend({ scheduleService: store });
  });

  afterEach(async () => {
    for (const session of sessions.splice(0)) {
      await session.cleanup();
    }
    liveHeartbeats.close();
    database.close();
    removeTempDirSync(tempDir);
  });

  function createHarness(
    options: {
      permissions?: readonly DaemonPermission[];
      scope?: SessionScope;
      liveAgents?: Map<string, { workspaceId: string; cwd: string }>;
      onListActive?: () => void;
    } = {},
  ) {
    const logger = createTestLogger();
    const dirA = path.join(tempDir, "ws-a");
    const dirB = path.join(tempDir, "ws-b");
    const workspaces = new Map<string, PersistedWorkspaceRecord>([
      [WS_A, makeWorkspace(WS_A, dirA)],
      [WS_B, makeWorkspace(WS_B, dirB)],
    ]);
    const liveAgents = options.liveAgents ?? new Map();
    const emitted: SessionOutboundMessage[] = [];
    const workspaceRegistry = createStub<WorkspaceRegistry>({
      listActive: async () => {
        options.onListActive?.();
        return [...workspaces.values()];
      },
      get: async (id: string) => workspaces.get(id) ?? null,
      peekSync: (id: string) => workspaces.get(id) ?? null,
      peekNearDirectories: () => [...workspaces.values()],
      subscribeToMutations: () => () => {},
      subscribeBeforePublish: () => () => {},
    });
    const projectRegistry = createStub<SessionOptions["projectRegistry"]>({
      list: async () => [{ projectId: "proj-1", rootPath: tempDir }],
      get: async () => ({ projectId: "proj-1", rootPath: tempDir }),
      subscribeToMutations: () => () => {},
    });
    const session = new Session({
      sessionId: "sess-1",
      clientId: "client-1",
      permissions: options.permissions ?? DAEMON_PERMISSIONS,
      ...(options.scope ? { scope: options.scope } : {}),
      logger,
      agentManager: createStub<SessionOptions["agentManager"]>({
        getAgent: (id: string) => liveAgents.get(id),
        listAgents: () => [],
        subscribe: () => () => {},
        onStop: () => () => {},
      }),
      agentStorage,
      agentMessages: createAgentMessageDeliveryStub(),
      downloadTokenStore: asDownloadTokenStore(),
      pushNotifications: asPushNotifications(),
      scheduleService: createStub<ScheduleService>({
        listLiveAgentHeartbeats: () => store.listLiveAgentHeartbeats(),
        onChange: (listener) => store.onChange(listener),
      }),
      liveHeartbeats,
      checkoutDiffManager: asCheckoutDiffManager({
        subscribe: async () => ({
          initial: { cwd: tempDir, files: [], error: null },
          unsubscribe: () => {},
        }),
        scheduleRefreshForCwd: () => {},
        onWorkspaceStateMayHaveChanged: () => {},
      }),
      daemonConfigStore: asDaemonConfigStore({ onChange: () => () => {} }),
      terminalManager: asTerminalManager({}),
      workspaceFileObserver: createStub<SessionOptions["workspaceFileObserver"]>({}),
      workspaceGitService: createStub<SessionOptions["workspaceGitService"]>({}),
      workspaceAutoName: createStub<SessionOptions["workspaceAutoName"]>({}),
      projectConfigStore: createTestProjectConfigResources().projectConfigStore,
      creationService: createTestCreationService(),
      workspaceRegistry,
      projectRegistry,
      workspaceRuntimeStore: createWorkspaceRuntimeStore(),
      messageReceipts: createMessageReceiptsStub(),
      paseoHome: tempDir,
      projectIconStore: new ProjectIconStore({ paseoHome: tempDir }),
      onMessage: (message) => {
        emitted.push(message);
      },
    });
    sessions.push(session);
    const send = (msg: SessionInboundMessage) => session.handleMessage(msg);
    return { session, emitted, send, dirA, dirB, liveAgents };
  }

  test("unscoped session uses cursor catch-up across reconnects", async () => {
    const hb = await store.create(
      makeStoredSchedule({ target: { type: "agent", agentId: AGENT_A } }),
    );
    const { send, emitted } = createHarness();

    await send({ type: "heartbeat.live.sync.request", requestId: "r1", args: {}, subscribe: {} });
    const first = emitted.find(
      (m): m is HeartbeatResponse =>
        m.type === "heartbeat.live.sync.response" && m.payload.requestId === "r1",
    );
    expect(first?.payload.sync?.mode).toBe("snapshot");
    expect(first?.payload.snapshot?.items.map((i) => i.value.id)).toEqual([hb.id]);

    const cursor = { epoch: first!.payload.sync!.epoch, afterSeq: first!.payload.sync!.headSeq };
    await store.delete(hb.id);
    await liveHeartbeats.flush({});

    await send({
      type: "heartbeat.live.sync.request",
      requestId: "r2",
      args: {},
      sync: cursor,
    });
    const second = emitted.find(
      (m): m is HeartbeatResponse =>
        m.type === "heartbeat.live.sync.response" && m.payload.requestId === "r2",
    );
    expect(second?.payload.sync?.mode).toBe("changes");
    expect(second?.payload.delta?.removals.map((r) => r.id)).toEqual([hb.id]);
  });

  test("resolves stored-only agents via AgentStorage.peekSync, filters scoped snapshots and removals, and recovers on scoped resume after agent deletion", async () => {
    const dirA = path.join(tempDir, "ws-a");
    const dirB = path.join(tempDir, "ws-b");
    // Stored-only agents (absent from live agentManager, simulating daemon restart).
    await agentStorage.upsert(makeStoredAgent(AGENT_A, WS_A, dirA));
    await agentStorage.upsert(makeStoredAgent(AGENT_B, WS_B, dirB));

    const hbA = await store.create(
      makeStoredSchedule({ target: { type: "agent", agentId: AGENT_A } }),
    );
    const hbB = await store.create(
      makeStoredSchedule({ target: { type: "agent", agentId: AGENT_B } }),
    );

    const { send, emitted } = createHarness({ scope: { workspaceIds: [WS_A] } });

    // Initial subscribe returns only WS_A's stored-only agent heartbeat.
    await send({ type: "heartbeat.live.sync.request", requestId: "r1", args: {}, subscribe: {} });
    const first = emitted.find(
      (m): m is HeartbeatResponse =>
        m.type === "heartbeat.live.sync.response" && m.payload.requestId === "r1",
    );
    expect(first?.payload.sync?.mode).toBe("snapshot");
    expect(first?.payload.snapshot?.items.map((i) => i.value.id)).toEqual([hbA.id]);
    const staleCursor = {
      epoch: first!.payload.sync!.epoch,
      afterSeq: first!.payload.sync!.headSeq,
    };

    // Foreign workspace update and deletion emit zero frames to WS_A session.
    const countBeforeForeign = emitted.length;
    await store.update(hbB.id, (s) => ({
      ...s,
      status: "paused",
      pausedAt: "2026-12-01T00:05:00.000Z",
    }));
    await store.delete(hbB.id);
    await liveHeartbeats.flush({});
    expect(emitted).toHaveLength(countBeforeForeign);

    // Allowed agent deleted from storage BEFORE its heartbeat is deleted -> live removal still delivered.
    await agentStorage.remove(AGENT_A);
    await store.delete(hbA.id);
    await liveHeartbeats.flush({});
    const updates = emitted.filter((m): m is HeartbeatUpdate => m.type === "heartbeat.live.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.payload.event.removals.map((r) => r.id)).toEqual([hbA.id]);

    // Scoped resume passing a stale cursor strips sync and returns a fresh filtered snapshot.
    await send({
      type: "heartbeat.live.sync.request",
      requestId: "r2",
      args: {},
      sync: staleCursor,
    });
    const resumed = emitted.find(
      (m): m is HeartbeatResponse =>
        m.type === "heartbeat.live.sync.response" && m.payload.requestId === "r2",
    );
    expect(resumed?.payload.sync?.mode).toBe("snapshot");
    expect(resumed?.payload.snapshot?.items).toEqual([]);
  });

  test("dynamic applyScope narrowing blocks revoked workspace removals without breaking still-allowed workspace removals", async () => {
    const dirA = path.join(tempDir, "ws-a");
    const dirB = path.join(tempDir, "ws-b");
    await agentStorage.upsert(makeStoredAgent(AGENT_A, WS_A, dirA));
    await agentStorage.upsert(makeStoredAgent(AGENT_B, WS_B, dirB));

    const hbA = await store.create(
      makeStoredSchedule({ target: { type: "agent", agentId: AGENT_A } }),
    );
    const hbB = await store.create(
      makeStoredSchedule({ target: { type: "agent", agentId: AGENT_B } }),
    );

    const { session, send, emitted } = createHarness({ scope: { workspaceIds: [WS_A, WS_B] } });

    await send({ type: "heartbeat.live.sync.request", requestId: "r1", args: {}, subscribe: {} });
    const first = emitted.find(
      (m): m is HeartbeatResponse =>
        m.type === "heartbeat.live.sync.response" && m.payload.requestId === "r1",
    );
    expect(first?.payload.snapshot?.items.map((i) => i.value.id)).toEqual([hbA.id, hbB.id]);

    // Dynamically revoke WS_B while subscription stays active.
    await session.applyScope({ workspaceIds: [WS_A] });

    const countAfterNarrow = emitted.length;
    await store.delete(hbB.id);
    await liveHeartbeats.flush({});
    expect(emitted).toHaveLength(countAfterNarrow);

    // WS_A remains allowed even if AGENT_A is removed before hbA is deleted.
    await agentStorage.remove(AGENT_A);
    await store.delete(hbA.id);
    await liveHeartbeats.flush({});
    const updates = emitted.filter((m): m is HeartbeatUpdate => m.type === "heartbeat.live.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.payload.event.removals.map((r) => r.id)).toEqual([hbA.id]);
  });

  test("rejects unauthorized sessions and stops live delivery when automation.manage is revoked", async () => {
    const { send, emitted } = createHarness({ permissions: ["workspace.read"] });
    await send({ type: "heartbeat.live.sync.request", requestId: "r-denied", args: {} });
    expect(emitted).toContainEqual(
      expect.objectContaining({
        type: "rpc_error",
        payload: expect.objectContaining({ requestId: "r-denied", code: "access_denied" }),
      }),
    );

    const allowed = createHarness({ permissions: ["automation.manage"] });
    await allowed.send({
      type: "heartbeat.live.sync.request",
      requestId: "r-ok",
      args: {},
      subscribe: {},
    });
    const countAfterSub = allowed.emitted.length;
    allowed.session.setPermissions(["workspace.read"]);

    await store.create(makeStoredSchedule({ target: { type: "agent", agentId: AGENT_A } }));
    await liveHeartbeats.flush({});
    expect(allowed.emitted).toHaveLength(countAfterSub);

    // If automation.manage is revoked mid-flight (during scope refresh), authorize refuses before
    // reading or opening a subscription, and fail-closed outbound checks emit zero heartbeat data.
    let midFlightSession: Session | undefined;
    const midFlight = createHarness({
      permissions: ["automation.manage"],
      scope: { workspaceIds: [WS_A] },
      onListActive: () => midFlightSession?.setPermissions(["workspace.read"]),
    });
    midFlightSession = midFlight.session;
    await midFlight.send({
      type: "heartbeat.live.sync.request",
      requestId: "r-forbidden",
      args: {},
      subscribe: {},
    });
    expect(midFlight.emitted).toEqual([]);
    await store.create(makeStoredSchedule({ target: { type: "agent", agentId: AGENT_A } }));
    await liveHeartbeats.flush({});
    expect(midFlight.emitted).toEqual([]);
  });

  test("ScheduleSession flushes live heartbeats before emitting mutation responses", async () => {
    const order: string[] = [];
    const stored = { ...makeStoredSchedule(), id: "hb-order" };
    const scheduleSession = new ScheduleSession({
      host: { emit: (msg) => order.push(`emit:${msg.type}`) },
      scheduleService: createStub<ScheduleService>({
        create: async () => {
          order.push("service:create");
          return stored;
        },
        pause: async () => {
          order.push("service:pause");
          return { ...stored, status: "paused" };
        },
        resume: async () => {
          order.push("service:resume");
          return stored;
        },
        update: async () => {
          order.push("service:update");
          return stored;
        },
        runOnce: async () => {
          order.push("service:runOnce");
          return stored;
        },
        delete: async () => {
          order.push("service:delete");
        },
      }),
      logger: createTestLogger(),
      flushLiveHeartbeats: async () => {
        order.push("flush");
      },
    });

    await scheduleSession.handleScheduleCreateRequest({
      type: "schedule/create",
      requestId: "1",
      prompt: "p",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId: AGENT_A },
    });
    await scheduleSession.handleSchedulePauseRequest({
      type: "schedule/pause",
      requestId: "2",
      scheduleId: "hb-order",
    });
    await scheduleSession.handleScheduleResumeRequest({
      type: "schedule/resume",
      requestId: "3",
      scheduleId: "hb-order",
    });
    await scheduleSession.handleScheduleUpdateRequest({
      type: "schedule/update",
      requestId: "4",
      scheduleId: "hb-order",
      prompt: "p2",
    });
    await scheduleSession.handleScheduleRunOnceRequest({
      type: "schedule/run-once",
      requestId: "5",
      scheduleId: "hb-order",
    });
    await scheduleSession.handleScheduleDeleteRequest({
      type: "schedule/delete",
      requestId: "6",
      scheduleId: "hb-order",
    });

    expect(order).toEqual([
      "service:create",
      "flush",
      "emit:schedule/create/response",
      "service:pause",
      "flush",
      "emit:schedule/pause/response",
      "service:resume",
      "flush",
      "emit:schedule/resume/response",
      "service:update",
      "flush",
      "emit:schedule/update/response",
      "service:runOnce",
      "flush",
      "emit:schedule/run-once/response",
      "service:delete",
      "flush",
      "emit:schedule/delete/response",
    ]);
  });
});
