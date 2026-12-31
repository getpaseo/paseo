import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LiveHeartbeatCollection, type CollectionState } from "@getpaseo/client";
import type { SessionScope } from "@getpaseo/protocol/access";
import { DAEMON_PERMISSIONS, type DaemonPermission } from "@getpaseo/protocol/daemon-permissions";
import type { ScheduleSummary } from "@getpaseo/protocol/schedule/types";
import type { SyncCollectionDelta } from "@getpaseo/protocol/sync/descriptor";
import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { ProjectIconStore } from "../../utils/project-custom-icon.js";
import { agentStorageSchema, type StoredAgentRecord } from "../agent/agent-storage.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import type { SessionInboundMessage, SessionOutboundMessage } from "../messages.js";
import { Session, type SessionOptions } from "../session.js";
import { TestAgentStorage } from "../test-utils/agent-storage.js";
import { createStub } from "../test-utils/class-mocks.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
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
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../workspace-registry.js";
import { createWorkspaceRuntimeStore } from "../workspace-runtime-store/index.js";
import { createLiveHeartbeatsBackend, type LiveHeartbeatsBackend } from "./live-heartbeats.js";
import { ScheduleService } from "./service.js";

const AGENT_A = "11111111-1111-4111-8111-111111111111";
const AGENT_B = "22222222-2222-4222-8222-222222222222";
const WS_A = "wks_alpha";
const WS_B = "wks_beta";

type HeartbeatResponse = Extract<SessionOutboundMessage, { type: "heartbeat.live.sync.response" }>;
type HeartbeatUpdate = Extract<SessionOutboundMessage, { type: "heartbeat.live.update" }>;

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

function createTestScheduleService(
  paseoHome: string,
  agentStorage: TestAgentStorage,
  nowMs = Date.parse("2026-12-01T00:00:00.000Z"),
): { scheduleService: ScheduleService; advanceClock: (ms: number) => void } {
  let currentMs = nowMs;
  const scheduleService = new ScheduleService({
    paseoHome,
    logger: createTestLogger(),
    agentManager: createStub({
      getAgent: () => undefined,
      setDaemonBackgroundWork: () => {},
      removeDaemonBackgroundWork: () => {},
    }),
    agentStorage,
    createAgent: createStub({}),
    createDirectoryWorkspace: async () => makeWorkspace(WS_A, paseoHome),
    createPaseoWorktreeWorkspace: async () => {
      throw new Error("not used");
    },
    archiveWorkspace: async () => {},
    getWorkspace: async () => null,
    getArchivingAt: () => null,
    archiveAgent: async () => {},
    now: () => new Date(currentMs),
    runner: async () => ({ agentId: AGENT_A, output: "ok" }),
  });
  return {
    scheduleService,
    advanceClock: (ms: number) => {
      currentMs += ms;
    },
  };
}

describe("LiveHeartbeatsBackend", () => {
  let tempDir: string;
  let database: DaemonDatabase;
  let agentStorage: TestAgentStorage;
  let scheduleService: ScheduleService;
  let advanceClock: (ms: number) => void;
  let backend: LiveHeartbeatsBackend;

  beforeEach(async () => {
    tempDir = createTempDirSync("paseo-live-hb-");
    const logger = createTestLogger();
    database = openDaemonDatabase({ path: ":memory:", modules: [agentStorageSchema], logger });
    agentStorage = new TestAgentStorage(path.join(tempDir, "agents"), logger, { database });
    await agentStorage.initialize();
    await agentStorage.upsert(makeStoredAgent(AGENT_A, WS_A, tempDir));
    ({ scheduleService, advanceClock } = createTestScheduleService(tempDir, agentStorage));
    backend = createLiveHeartbeatsBackend({ scheduleService });
  });

  afterEach(async () => {
    backend.close();
    await scheduleService.stop();
    database.close();
    removeTempDirSync(tempDir);
  });

  test("emits create, pause, resume, complete, and delete deltas and ignores new-agent writes", async () => {
    const frames: Array<{ seq: number; event: SyncCollectionDelta<ScheduleSummary, null> }> = [];
    const detach = backend.subscribe({}, (frame) => frames.push(frame));

    const initial = await backend.read({});
    expect(initial.mode).toBe("snapshot");
    if (initial.mode !== "snapshot") throw new Error("expected snapshot");
    expect(initial.snapshot).toEqual({ items: [], meta: null });

    const created = await scheduleService.create({
      name: "Probe",
      prompt: "Check status",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId: AGENT_A },
      maxRuns: 1,
    });
    await backend.flush({});
    expect(frames).toHaveLength(1);
    expect(frames[0]?.event.upserts.map((u) => [u.value.id, u.value.status])).toEqual([
      [created.id, "active"],
    ]);

    // new-agent schedules are filtered at ScheduleService before notifying listeners.
    await scheduleService.create({
      name: "Spawn",
      prompt: "Run once",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "new-agent", config: { provider: "claude", cwd: tempDir } },
    });
    await backend.flush({});
    expect(frames).toHaveLength(1);

    await scheduleService.pause(created.id);
    await backend.flush({});
    expect(frames.at(-1)?.event.upserts[0]?.value.status).toBe("paused");

    await scheduleService.resume(created.id);
    await backend.flush({});
    expect(frames.at(-1)?.event.upserts[0]?.value.status).toBe("active");

    // Reaching maxRuns on a scheduled tick completes the heartbeat and emits a removal.
    advanceClock(60_000);
    await scheduleService.tick();
    await backend.flush({});
    expect(frames.at(-1)?.event.removals.map((r) => r.id)).toEqual([created.id]);

    // Deleting a live heartbeat also emits a removal.
    const second = await scheduleService.create({
      name: "Second",
      prompt: "Ping",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId: AGENT_A },
    });
    await backend.flush({});
    await scheduleService.delete(second.id);
    await backend.flush({});
    expect(frames.at(-1)?.event.removals.map((r) => r.id)).toEqual([second.id]);

    detach();
  });
});

describe("Session heartbeat.live sync & scoping", () => {
  let tempDir: string;
  let database: DaemonDatabase;
  let agentStorage: TestAgentStorage;
  let scheduleService: ScheduleService;
  let liveHeartbeats: LiveHeartbeatsBackend;
  const sessions: Session[] = [];

  beforeEach(async () => {
    tempDir = createTempDirSync("paseo-live-hb-session-");
    const logger = createTestLogger();
    database = openDaemonDatabase({ path: ":memory:", modules: [agentStorageSchema], logger });
    agentStorage = new TestAgentStorage(path.join(tempDir, "agents"), logger, { database });
    await agentStorage.initialize();
    ({ scheduleService } = createTestScheduleService(tempDir, agentStorage));
    await scheduleService.start();
    liveHeartbeats = createLiveHeartbeatsBackend({ scheduleService });
  });

  afterEach(async () => {
    for (const session of sessions.splice(0)) {
      await session.cleanup();
    }
    liveHeartbeats.close();
    await scheduleService.stop();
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
      scheduleService,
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
    return { session, emitted, send, dirA, dirB };
  }

  test("unscoped reconnect resumes via cursor catch-up after the last subscriber disconnects", async () => {
    await agentStorage.upsert(makeStoredAgent(AGENT_A, WS_A, path.join(tempDir, "ws-a")));
    const hb = await scheduleService.create({
      name: "Probe",
      prompt: "Check",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId: AGENT_A },
    });

    const firstHarness = createHarness();
    await firstHarness.send({
      type: "heartbeat.live.sync.request",
      requestId: "r1",
      args: {},
      subscribe: {},
    });
    const first = firstHarness.emitted.find(
      (m): m is HeartbeatResponse =>
        m.type === "heartbeat.live.sync.response" && m.payload.requestId === "r1",
    );
    expect(first?.payload.sync?.mode).toBe("snapshot");
    expect(first?.payload.snapshot?.items.map((i) => i.value.id)).toEqual([hb.id]);
    const cursor = { epoch: first!.payload.sync!.epoch, afterSeq: first!.payload.sync!.headSeq };

    // Disconnect the last subscriber before mutating so the retained partition becomes dirty.
    await firstHarness.session.cleanup();
    await scheduleService.delete(hb.id);

    const secondHarness = createHarness();
    await secondHarness.send({
      type: "heartbeat.live.sync.request",
      requestId: "r2",
      args: {},
      sync: cursor,
    });
    const second = secondHarness.emitted.find(
      (m): m is HeartbeatResponse =>
        m.type === "heartbeat.live.sync.response" && m.payload.requestId === "r2",
    );
    expect(second?.payload.sync?.mode).toBe("changes");
    expect(second?.payload.delta?.removals.map((r) => r.id)).toEqual([hb.id]);
  });

  test("resolves stored-only agents via AgentStorage.peekSync, filters scoped snapshots and removals, and recovers on scoped resume after agent deletion", async () => {
    await agentStorage.upsert(makeStoredAgent(AGENT_A, WS_A, path.join(tempDir, "ws-a")));
    await agentStorage.upsert(makeStoredAgent(AGENT_B, WS_B, path.join(tempDir, "ws-b")));

    const hbA = await scheduleService.create({
      name: "A",
      prompt: "Check A",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId: AGENT_A },
    });
    const hbB = await scheduleService.create({
      name: "B",
      prompt: "Check B",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId: AGENT_B },
    });

    const { send, emitted } = createHarness({ scope: { workspaceIds: [WS_A] } });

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

    // Foreign workspace pause and deletion emit zero frames to WS_A session.
    const countBeforeForeign = emitted.length;
    await scheduleService.pause(hbB.id);
    await scheduleService.delete(hbB.id);
    await liveHeartbeats.flush({});
    expect(emitted).toHaveLength(countBeforeForeign);

    // Allowed agent deleted from storage BEFORE its heartbeat is deleted -> live removal delivered.
    await agentStorage.remove(AGENT_A);
    await scheduleService.delete(hbA.id);
    await liveHeartbeats.flush({});
    const updates = emitted.filter((m): m is HeartbeatUpdate => m.type === "heartbeat.live.update");
    expect(updates).toHaveLength(1);
    expect(updates[0]?.payload.event.removals.map((r) => r.id)).toEqual([hbA.id]);

    // Scoped resume with a stale cursor strips sync and returns a fresh filtered snapshot.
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

  test.each([
    {
      label: "explicit A+B scope",
      initialScope: { workspaceIds: [WS_A, WS_B] } as SessionScope,
      cursorResume: false,
    },
    { label: "unrestricted snapshot", initialScope: undefined, cursorResume: false },
    { label: "unrestricted cursor resume", initialScope: undefined, cursorResume: true },
  ])(
    "dynamic applyScope narrowing from $label blocks revoked workspace removals while preserving allowed removals after agent deletion",
    async ({ initialScope, cursorResume }) => {
      await agentStorage.upsert(makeStoredAgent(AGENT_A, WS_A, path.join(tempDir, "ws-a")));
      await agentStorage.upsert(makeStoredAgent(AGENT_B, WS_B, path.join(tempDir, "ws-b")));

      const hbA = await scheduleService.create({
        name: "A",
        prompt: "Check A",
        cadence: { type: "every", everyMs: 60_000 },
        target: { type: "agent", agentId: AGENT_A },
      });
      const hbB = await scheduleService.create({
        name: "B",
        prompt: "Check B",
        cadence: { type: "every", everyMs: 60_000 },
        target: { type: "agent", agentId: AGENT_B },
      });

      let cursor: { epoch: string; afterSeq: number } | undefined;
      if (cursorResume) {
        const seed = createHarness();
        await seed.send({ type: "heartbeat.live.sync.request", requestId: "seed", args: {} });
        const seedResponse = seed.emitted.find(
          (m): m is HeartbeatResponse =>
            m.type === "heartbeat.live.sync.response" && m.payload.requestId === "seed",
        );
        cursor = {
          epoch: seedResponse!.payload.sync!.epoch,
          afterSeq: seedResponse!.payload.sync!.headSeq,
        };
        await seed.session.cleanup();
      }

      const { session, send, emitted } = createHarness(initialScope ? { scope: initialScope } : {});

      await send({
        type: "heartbeat.live.sync.request",
        requestId: "r1",
        args: {},
        subscribe: {},
        ...(cursor ? { sync: cursor } : {}),
      });
      const first = emitted.find(
        (m): m is HeartbeatResponse =>
          m.type === "heartbeat.live.sync.response" && m.payload.requestId === "r1",
      );
      if (cursorResume) {
        expect(first?.payload.sync?.mode).toBe("changes");
        expect(first?.payload.delta).toEqual({ upserts: [], removals: [] });
      } else {
        expect(first?.payload.snapshot?.items.map((i) => i.value.id).toSorted()).toEqual(
          [hbA.id, hbB.id].toSorted(),
        );
      }

      // Dynamically revoke WS_B while subscription stays active.
      await session.applyScope({ workspaceIds: [WS_A] });

      const countAfterNarrow = emitted.length;
      await scheduleService.delete(hbB.id);
      await liveHeartbeats.flush({});
      expect(emitted).toHaveLength(countAfterNarrow);

      // WS_A remains allowed even if AGENT_A is removed before hbA is deleted.
      await agentStorage.remove(AGENT_A);
      await scheduleService.delete(hbA.id);
      await liveHeartbeats.flush({});
      const updates = emitted.filter(
        (m): m is HeartbeatUpdate => m.type === "heartbeat.live.update",
      );
      expect(updates).toHaveLength(1);
      expect(updates[0]?.payload.event.removals.map((r) => r.id)).toEqual([hbA.id]);
    },
  );

  test("rejects unauthorized sessions and stops live delivery when automation.manage is revoked", async () => {
    await agentStorage.upsert(makeStoredAgent(AGENT_A, WS_A, path.join(tempDir, "ws-a")));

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

    await scheduleService.create({
      name: "After revoke",
      prompt: "Ping",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId: AGENT_A },
    });
    await liveHeartbeats.flush({});
    expect(allowed.emitted).toHaveLength(countAfterSub);

    // Mid-flight revocation during scope refresh refuses before reading or opening a subscription.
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
    await scheduleService.create({
      name: "After mid-flight revoke",
      prompt: "Ping",
      cadence: { type: "every", everyMs: 60_000 },
      target: { type: "agent", agentId: AGENT_A },
    });
    await liveHeartbeats.flush({});
    expect(midFlight.emitted).toEqual([]);
  });

  test("emits live heartbeat updates before schedule mutation RPC responses on a subscribed session", async () => {
    await agentStorage.upsert(makeStoredAgent(AGENT_A, WS_A, path.join(tempDir, "ws-a")));
    const { send, emitted } = createHarness();

    await send({ type: "heartbeat.live.sync.request", requestId: "sub", args: {}, subscribe: {} });

    const assertUpdateBeforeResponse = async (
      request: SessionInboundMessage,
      responseType: SessionOutboundMessage["type"],
    ): Promise<SessionOutboundMessage> => {
      const startIndex = emitted.length;
      await send(request);
      const batch = emitted.slice(startIndex);
      const updateIndex = batch.findIndex((m) => m.type === "heartbeat.live.update");
      const responseIndex = batch.findIndex((m) => m.type === responseType);
      expect(updateIndex).toBeGreaterThanOrEqual(0);
      expect(responseIndex).toBeGreaterThan(updateIndex);
      return batch[responseIndex]!;
    };

    const created = await assertUpdateBeforeResponse(
      {
        type: "schedule/create",
        requestId: "1",
        prompt: "Initial",
        cadence: { type: "every", everyMs: 60_000 },
        target: { type: "agent", agentId: AGENT_A },
      },
      "schedule/create/response",
    );
    if (created.type !== "schedule/create/response") throw new Error("expected create response");
    const scheduleId = created.payload.schedule.id;

    await assertUpdateBeforeResponse(
      { type: "schedule/pause", requestId: "2", scheduleId },
      "schedule/pause/response",
    );
    await assertUpdateBeforeResponse(
      { type: "schedule/resume", requestId: "3", scheduleId },
      "schedule/resume/response",
    );
    await assertUpdateBeforeResponse(
      { type: "schedule/update", requestId: "4", scheduleId, prompt: "Updated" },
      "schedule/update/response",
    );
    await assertUpdateBeforeResponse(
      { type: "schedule/run-once", requestId: "5", scheduleId },
      "schedule/run-once/response",
    );
    await assertUpdateBeforeResponse(
      { type: "schedule/delete", requestId: "6", scheduleId },
      "schedule/delete/response",
    );
  });
});

describe("LiveHeartbeatCollection client-to-daemon integration", () => {
  test("advertises liveHeartbeats and streams create, pause, and delete through a real daemon", async () => {
    const daemon = await createTestPaseoDaemon({ pluginsEnabled: false });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.23.0",
    });
    let releaseSync: (() => void) | undefined;

    try {
      await client.connect();
      expect(client.getLastServerInfoMessage()?.features?.liveHeartbeats).toBe(true);

      const agent = await client.createAgent({ provider: "claude", cwd: daemon.workDir });

      const store = client.sync(LiveHeartbeatCollection, {});
      let latest = store.getSnapshot();
      const waitForState = (
        predicate: (state: CollectionState<ScheduleSummary, null>) => boolean,
      ): Promise<CollectionState<ScheduleSummary, null>> =>
        new Promise((resolve, reject) => {
          const current = store.getSnapshot();
          if (current.status === "ready" && current.data && predicate(current.data)) {
            resolve(current.data);
            return;
          }
          const timer = setTimeout(() => {
            reject(
              new Error(
                `Timed out waiting for live heartbeat state; got ${JSON.stringify(latest)}`,
              ),
            );
          }, 5_000);
          const unsub = store.subscribe(() => {
            latest = store.getSnapshot();
            if (latest.status === "ready" && latest.data && predicate(latest.data)) {
              clearTimeout(timer);
              unsub();
              resolve(latest.data);
            }
          });
        });

      releaseSync = store.subscribe(() => {
        latest = store.getSnapshot();
      });

      const initial = await waitForState(() => true);
      expect(initial.items).toEqual([]);

      const created = await client.scheduleCreate({
        prompt: "Check repo",
        cadence: { type: "every", everyMs: 60_000 },
        target: { type: "agent", agentId: agent.id },
      });
      const afterCreate = await waitForState((state) => state.byId.has(created.schedule.id));
      expect(afterCreate.byId.get(created.schedule.id)?.status).toBe("active");

      await client.schedulePause({ id: created.schedule.id });
      const afterPause = await waitForState(
        (state) => state.byId.get(created.schedule.id)?.status === "paused",
      );
      expect(afterPause.byId.get(created.schedule.id)?.status).toBe("paused");

      await client.scheduleDelete({ id: created.schedule.id });
      const afterDelete = await waitForState((state) => !state.byId.has(created.schedule.id));
      expect(afterDelete.items).toEqual([]);
    } finally {
      releaseSync?.();
      await client.close().catch(() => undefined);
      await daemon.close();
    }
  }, 30_000);
});
