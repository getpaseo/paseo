import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationKind,
} from "@getpaseo/protocol/notification-preferences";
import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { SessionDelivery } from "./session/owned-subscriptions/index.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server as HTTPServer } from "http";
import type pino from "pino";
import type { AgentManager } from "./agent/agent-manager.js";
import type { AgentStorage } from "./agent/agent-storage.js";
import type { DownloadTokenStore } from "./file-download/token-store.js";
import type { DaemonConfigStore } from "./daemon-config-store.js";
import type { ScheduleService } from "./schedule/service.js";
import type { CheckoutDiffManager } from "./checkout-diff-manager.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";
import {
  createPushNotifications,
  type PushNotificationSender,
  type PushPayload,
  type PushSendOptions,
  type PushTokenSubscription,
} from "./push/index.js";
import type { WorkspaceRegistry } from "./workspace-registry.js";
import type { WorkspaceAutoName } from "./workspace-auto-name.js";

const WORKSPACE_ID = "workspace-1";

const wsModuleMock = vi.hoisted(() => {
  class MockWebSocketServer {
    readonly handlers = new Map<string, (...args: unknown[]) => void>();

    on(event: string, handler: (...args: unknown[]) => void) {
      this.handlers.set(event, handler);
      return this;
    }

    close() {
      // no-op
    }
  }

  return { MockWebSocketServer };
});

vi.mock("ws", () => ({
  WebSocketServer: wsModuleMock.MockWebSocketServer,
}));

vi.mock("./session.js", () => ({
  Session: function Session() {
    return {};
  },
}));

import { VoiceAssistantWebSocketServer } from "./websocket-server.js";

interface WebSocketServerInternals {
  sessions: Map<unknown, unknown>;
  broadcastAgentAttention(params: {
    agentId: string;
    reason: string;
    preview?: string;
    providerId?: string;
    timestamp?: string;
    attentionTimestamp?: Date | null;
  }): Promise<void>;
  broadcastTerminalAttention(params: {
    terminalId: string;
    cwd: string;
    workspaceId?: string;
    terminalName: string;
    reason: "needs_input" | "finished";
  }): Promise<void>;
}

function createLogger() {
  const logger = {
    child: vi.fn(() => logger),
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return logger;
}

function createWorkspaceAutoNameStub(): WorkspaceAutoName {
  return createStub<WorkspaceAutoName>({
    scheduleForWorktree: () => {},
    scheduleForDirectory: () => {},
  });
}

class RecordingPushNotificationSender implements PushNotificationSender {
  readonly sent: PushPayload[] = [];
  readonly sentWithKind: Array<{
    payload: PushPayload;
    kind?: NotificationKind;
    options?: PushSendOptions;
  }> = [];
  activeSubscriptions: PushTokenSubscription[] = [];

  async send(
    payload: PushPayload,
    kind?: NotificationKind,
    options?: PushSendOptions,
  ): Promise<void> {
    this.sent.push(payload);
    this.sentWithKind.push({ payload, kind, options });
  }

  getActiveSubscriptions(): PushTokenSubscription[] {
    return this.activeSubscriptions;
  }
}

function createServer(
  agentManagerOverrides?: Record<string, unknown>,
  customPushSender?: PushNotificationSender,
  workspaceRegistryOverrides?: Partial<WorkspaceRegistry>,
  paseoHome?: string,
  agentStorageOverrides?: Record<string, unknown>,
) {
  const pushNotifications = new RecordingPushNotificationSender();
  const sender = customPushSender ?? pushNotifications;
  const agentManager = {
    subscribe: vi.fn(() => () => {}),
    onStop: () => () => {},
    setAgentAttentionCallback: vi.fn(),
    getAgent: vi.fn(() => ({ workspaceId: WORKSPACE_ID, pendingPermissions: new Map() })),
    getLastAssistantMessage: vi.fn(async () => null),
    getMetricsSnapshot: vi.fn(() => ({
      total: 0,
      byLifecycle: {},
      withActiveForegroundTurn: 0,
      timelineStats: {
        totalItems: 0,
        maxItemsPerAgent: 0,
      },
    })),
    ...agentManagerOverrides,
  };
  const daemonConfigStore = {
    onApply: vi.fn(() => () => {}),
    onChange: vi.fn(() => () => {}),
  };

  const server = new VoiceAssistantWebSocketServer(
    createStub<HTTPServer>({}),
    createStub<pino.Logger>(createLogger()),
    "srv-test",
    createStub<AgentManager>(agentManager),
    createStub<AgentStorage>(agentStorageOverrides ?? {}),
    createStub<DownloadTokenStore>({}),
    paseoHome ?? "/tmp/paseo-test",
    createStub<DaemonConfigStore>(daemonConfigStore),
    null,
    { allowedOrigins: new Set() },
    createWorkspaceAutoNameStub(),
    createWorkspaceRuntimeStore(),
    undefined,
    undefined,
    undefined,
    undefined,
    "1.2.3-test",
    undefined,
    undefined,
    workspaceRegistryOverrides
      ? createStub<WorkspaceRegistry>(workspaceRegistryOverrides)
      : undefined,
    createStub<ScheduleService>({}),
    createStub<CheckoutDiffManager>({
      subscribe: vi.fn(),
      scheduleRefreshForCwd: vi.fn(),
      getMetrics: vi.fn(() => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      })),
      dispose: vi.fn(),
    }),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    sender,
    createProviderSnapshotManagerStub().manager,
  );

  return { server, agentManager, pushNotifications };
}

function createOpenSocket() {
  return {
    readyState: 1,
    send: vi.fn(),
    close: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
  };
}

function createSessionWithActivity(
  activity: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    focusedTerminalId?: string | null;
    lastActivityAt: Date;
    appVisible: boolean;
    appVisibilityChangedAt?: Date;
  } | null,
  subscribed = true,
) {
  return {
    getClientActivity: vi.fn(() =>
      activity
        ? {
            focusedTerminalId: null,
            ...activity,
          }
        : null,
    ),
    supports: () => false,
    supportsForSource: () => false,
    wantsSourceEvent: () => true,
    subscribesToAgent: vi.fn(async () => subscribed),
    subscribesToTerminalDirectory: vi.fn(async () => subscribed),
  };
}

function connectClient(
  server: VoiceAssistantWebSocketServer,
  activity: {
    deviceType: "web" | "mobile";
    focusedAgentId: string | null;
    focusedTerminalId?: string | null;
    lastActivityAt: Date;
    appVisible: boolean;
    appVisibilityChangedAt?: Date;
  } | null,
  options: { subscribed?: boolean; clientId?: string } = {},
) {
  const ws = createOpenSocket();
  const delivery = new SessionDelivery(() => {});
  delivery.attach(ws, false);
  asInternals<WebSocketServerInternals>(server).sessions.set(ws, {
    kind: "trusted",
    session: {
      ...createSessionWithActivity(activity, options.subscribed ?? true),
      delivery,
      wantsSourceNotification: () => true,
    },
    clientId: options.clientId ?? "client-test",
    appVersion: null,
    connectionLogger: createLogger(),
    sockets: new Set([ws]),
    externalDisconnectCleanupTimeout: null,
  });
  return ws;
}

function readAttentionRequiredMessage(ws: ReturnType<typeof createOpenSocket>) {
  const rawMessage = ws.send.mock.calls[0]?.[0];
  expect(typeof rawMessage).toBe("string");
  if (typeof rawMessage !== "string") throw new Error("Expected string WebSocket frame");
  const message = JSON.parse(rawMessage);
  expect(message.type).toBe("session");
  expect(message.message.type).toBe("agent_stream");
  expect(message.message.payload.event.type).toBe("attention_required");
  return message.message.payload.event;
}

describe("VoiceAssistantWebSocketServer notification payloads", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("does not emit attention or include presence without an agent-directory subscription", async () => {
    const { server, pushNotifications } = createServer();
    const now = new Date();
    const unsubscribed = connectClient(
      server,
      {
        deviceType: "web",
        appVisible: true,
        focusedAgentId: "agent-1",
        lastActivityAt: now,
      },
      { subscribed: false },
    );

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(unsubscribed.send).not.toHaveBeenCalled();
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("uses assistant preview text for push notifications with markdown removed", async () => {
    const getLastAssistantMessage = vi.fn(
      async () => "**Done**. Updated `README.md` and [link](https://example.com).",
    );
    const { server, pushNotifications } = createServer({
      getAgent: vi.fn(() => ({
        config: { title: null },
        cwd: "/tmp/worktree",
        workspaceId: WORKSPACE_ID,
        pendingPermissions: new Map(),
      })),
      getLastAssistantMessage,
    });

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-1",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(pushNotifications.sent).toEqual([
      {
        title: "Agent finished",
        body: "Done. Updated README.md and link.",
        data: {
          serverId: "srv-test",
          workspaceId: WORKSPACE_ID,
          agentId: "agent-1",
          reason: "finished",
        },
      },
    ]);
    expect(getLastAssistantMessage).toHaveBeenCalledWith("agent-1");
  });

  it("sends push notifications regardless of UI label presence", async () => {
    const getLastAssistantMessage = vi.fn(async () => "Done.");
    const { server, pushNotifications } = createServer({
      getAgent: vi.fn(() => ({
        config: { title: null },
        cwd: "/tmp/worktree",
        workspaceId: WORKSPACE_ID,
        labels: {},
        pendingPermissions: new Map(),
      })),
      getLastAssistantMessage,
    });

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-2",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(pushNotifications.sent).toHaveLength(1);
    expect(getLastAssistantMessage).toHaveBeenCalledWith("agent-2");
  });

  it("routes a hidden stale focused browser tab's notification to the present Electron web client", async () => {
    const { server, pushNotifications } = createServer();
    const nowMs = Date.now();
    const electronWs = connectClient(server, {
      deviceType: "web",
      appVisible: false,
      focusedAgentId: "agent-Y",
      lastActivityAt: new Date(nowMs - 5_000),
    });
    const firefoxWs = connectClient(server, {
      deviceType: "web",
      appVisible: false,
      focusedAgentId: "agent-X",
      lastActivityAt: new Date(nowMs - 300_000),
    });

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-X",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(electronWs).shouldNotify).toBe(true);
    expect(readAttentionRequiredMessage(firefoxWs).shouldNotify).toBe(false);
    expect(pushNotifications.sent).toEqual([]);
  });

  it("pushes non-error attention when the only connected client has never sent a heartbeat", async () => {
    const { server, pushNotifications } = createServer();
    const ws = connectClient(server, null);

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-no-heartbeat",
      provider: "claude",
      reason: "finished",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(ws).shouldNotify).toBe(false);
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("pushes error attention with agent error NotificationKind when the only connected client has never sent a heartbeat", async () => {
    const { server, pushNotifications } = createServer();
    const ws = connectClient(server, null);

    await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
      agentId: "agent-no-heartbeat",
      provider: "claude",
      reason: "error",
      attentionTimestamp: new Date(),
    });

    expect(readAttentionRequiredMessage(ws).shouldNotify).toBe(false);
    expect(pushNotifications.sentWithKind).toEqual([
      {
        payload: {
          title: "Agent needs attention",
          body: "Encountered an error.",
          data: {
            serverId: "srv-test",
            workspaceId: WORKSPACE_ID,
            agentId: "agent-no-heartbeat",
            reason: "error",
          },
        },
        kind: { kind: "agent", reason: "error" },
      },
    ]);
  });

  it("filters agent finished, permission, and error pushes per token preferences", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-ws-agent-prefs-"));
    try {
      const deliveries: Array<{ tokens: string[]; payload: PushPayload }> = [];
      const realPush = createPushNotifications({
        logger: createStub<pino.Logger>(createLogger()),
        filePath: path.join(home, "push-tokens.json"),
        deliver: async (tokens, payload) => {
          deliveries.push({ tokens, payload });
        },
      });
      // Phone A: explicit default preferences (permission: true, error: true, finished: false)
      realPush.renew("ExponentPushToken[phone-default]", DEFAULT_NOTIFICATION_PREFERENCES);
      // Phone B: finished enabled, error disabled
      realPush.renew("ExponentPushToken[phone-finished-only]", {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        events: {
          ...DEFAULT_NOTIFICATION_PREFERENCES.events,
          agentPermission: false,
          agentError: false,
          agentFinished: true,
        },
      });

      const { server } = createServer(undefined, realPush);

      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(1_000),
      });
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "permission",
        attentionTimestamp: new Date(2_000),
      });
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "error",
        attentionTimestamp: new Date(3_000),
      });

      expect(deliveries.map((d) => ({ tokens: d.tokens, reason: d.payload.data.reason }))).toEqual([
        { tokens: ["ExponentPushToken[phone-finished-only]"], reason: "finished" },
        { tokens: ["ExponentPushToken[phone-default]"], reason: "permission" },
        { tokens: ["ExponentPushToken[phone-default]"], reason: "error" },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("notifies once while an agent's finish stays unread", async () => {
    const { server, pushNotifications } = createServer();
    const broadcast = (attentionTimestamp: Date) =>
      asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp,
      });
    const firstUnreadFinish = new Date(1_000);

    await broadcast(firstUnreadFinish);
    await broadcast(firstUnreadFinish);
    await broadcast(firstUnreadFinish);
    expect(pushNotifications.sent).toHaveLength(1);

    // After the user reads the agent (or marks it unread), its next unread finish is new.
    await broadcast(new Date(2_000));
    expect(pushNotifications.sent).toHaveLength(2);
  });

  it("notifies a repeated finish when the user had the agent on screen for the first one", async () => {
    const { server, pushNotifications } = createServer();
    const activity = {
      deviceType: "web" as const,
      appVisible: true,
      focusedAgentId: "agent-1" as string | null,
      lastActivityAt: new Date(),
    };
    connectClient(server, activity);
    const unreadFinish = new Date(1_000);
    const broadcast = () =>
      asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-1",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: unreadFinish,
      });

    await broadcast();
    expect(pushNotifications.sent).toEqual([]);

    // The user leaves; the agent keeps finishing turns it starts on its own.
    activity.appVisible = false;
    activity.focusedAgentId = null;
    activity.lastActivityAt = new Date(Date.now() - 600_000);
    await broadcast();
    await broadcast();
    expect(pushNotifications.sent).toHaveLength(1);
  });

  it("filters in-app notifications and push subscriptions per client using workspace then agent metadata", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-ws-notif-filters-"));
    try {
      const sender = new RecordingPushNotificationSender();
      sender.activeSubscriptions = [
        {
          token: "ExponentPushToken[alice-mobile]",
          clientId: "client-alice",
          expiresAt: 1_900_000_000_000,
        },
        {
          token: "ExponentPushToken[bob-mobile]",
          clientId: "client-bob",
          expiresAt: 1_900_000_000_000,
        },
        { token: "ExponentPushToken[anon-mobile]", expiresAt: 1_900_000_000_000 },
      ];
      const agents = new Map<string, Record<string, unknown>>([
        [
          "agent-alice",
          {
            workspaceId: "ws-alice",
            pendingPermissions: new Map(),
            metadata: { owner: "bob" },
          },
        ],
        [
          "agent-fallback",
          {
            workspaceId: "ws-plain",
            pendingPermissions: new Map(),
            metadata: { nested: { owner: "bob" } },
          },
        ],
      ]);
      const workspaces = new Map<string, Record<string, unknown>>([
        ["ws-alice", { id: "ws-alice", metadata: { owner: "alice" } }],
        ["ws-plain", { id: "ws-plain" }],
      ]);

      const { server } = createServer(
        {
          getAgent: vi.fn((id: string) => agents.get(id)),
        },
        sender,
        {
          get: vi.fn(async (id: string) => workspaces.get(id) as never),
        },
        tempDir,
      );
      await server.ensureNotificationFiltersLoaded();
      await server.getNotificationFilterStore().set("client-alice", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["alice"] }],
        includeMissing: false,
      });
      await server.getNotificationFilterStore().set("client-bob", {
        mode: "selected",
        matchers: [
          { key: "owner", values: ["bob"] },
          { key: "nested", path: ["owner"], values: ["bob"] },
        ],
        includeMissing: false,
      });

      const aliceActivity = {
        deviceType: "web" as const,
        appVisible: true,
        focusedAgentId: null as string | null,
        lastActivityAt: new Date(),
      };
      const bobActivity = {
        deviceType: "web" as const,
        appVisible: true,
        focusedAgentId: null as string | null,
        lastActivityAt: new Date(),
      };
      const presentAlice = connectClient(server, aliceActivity, { clientId: "client-alice" });
      const presentBob = connectClient(server, bobActivity, { clientId: "client-bob" });

      // Workspace metadata ("alice") overrides agent metadata ("bob") for matching key "owner".
      // Present client-alice receives in-app shouldNotify=true while client-bob gets false;
      // anonymous default group ("all") is away so its push subscription receives the push.
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-alice",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(10_000),
      });

      expect(readAttentionRequiredMessage(presentAlice).shouldNotify).toBe(true);
      expect(readAttentionRequiredMessage(presentBob).shouldNotify).toBe(false);
      expect(sender.sentWithKind).toHaveLength(1);
      const aliceFilterFn = sender.sentWithKind[0]?.options?.filterSubscription;
      expect(aliceFilterFn?.(sender.activeSubscriptions[0]!)).toBe(false);
      expect(aliceFilterFn?.(sender.activeSubscriptions[1]!)).toBe(false);
      expect(aliceFilterFn?.(sender.activeSubscriptions[2]!)).toBe(true);

      // Step away so matching groups push rather than routing in-app; agent metadata nested path
      // now matches client-bob, while includeMissing=false rejects client-alice.
      aliceActivity.appVisible = false;
      aliceActivity.lastActivityAt = new Date(Date.now() - 600_000);
      bobActivity.appVisible = false;
      bobActivity.lastActivityAt = new Date(Date.now() - 600_000);
      await asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
        agentId: "agent-fallback",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(20_000),
      });

      const aliceSecond = JSON.parse(presentAlice.send.mock.calls[1]?.[0] as string);
      const bobSecond = JSON.parse(presentBob.send.mock.calls[1]?.[0] as string);
      expect(aliceSecond.message.payload.event.shouldNotify).toBe(false);
      expect(bobSecond.message.payload.event.shouldNotify).toBe(false);
      expect(sender.sentWithKind).toHaveLength(2);
      const bobFilterFn = sender.sentWithKind[1]?.options?.filterSubscription;
      expect(bobFilterFn?.(sender.activeSubscriptions[0]!)).toBe(false);
      expect(bobFilterFn?.(sender.activeSubscriptions[1]!)).toBe(true);
      expect(bobFilterFn?.(sender.activeSubscriptions[2]!)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("isolates client presence suppression and unread-finish dedup across filter groups", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-ws-notif-groups-"));
    try {
      const sender = new RecordingPushNotificationSender();
      sender.activeSubscriptions = [
        { token: "ExponentPushToken[bob]", clientId: "client-bob", expiresAt: 1_900_000_000_000 },
        { token: "ExponentPushToken[all]", clientId: "client-all", expiresAt: 1_900_000_000_000 },
      ];
      const agents = new Map<string, Record<string, unknown>>([
        ["agent-bob", { workspaceId: "ws-bob", pendingPermissions: new Map() }],
      ]);
      const workspaces = new Map<string, Record<string, unknown>>([
        ["ws-bob", { id: "ws-bob", metadata: { owner: "bob" } }],
      ]);

      const { server } = createServer(
        { getAgent: vi.fn((id: string) => agents.get(id)) },
        sender,
        { get: vi.fn(async (id: string) => workspaces.get(id) as never) },
        tempDir,
      );
      await server.ensureNotificationFiltersLoaded();
      await server.getNotificationFilterStore().set("client-alice", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["alice"] }],
        includeMissing: false,
      });
      await server.getNotificationFilterStore().set("client-bob", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["bob"] }],
        includeMissing: false,
      });

      // Active client-alice is using the desktop app, which would suppress pushes in a single global group.
      connectClient(
        server,
        {
          deviceType: "web",
          appVisible: true,
          focusedAgentId: "agent-alice",
          lastActivityAt: new Date(),
        },
        { clientId: "client-alice" },
      );

      // Client-bob has the agent on screen during the first finish; client-all is offline (push token only).
      const bobActivity = {
        deviceType: "web" as const,
        appVisible: true,
        focusedAgentId: "agent-bob" as string | null,
        lastActivityAt: new Date(),
      };
      connectClient(server, bobActivity, { clientId: "client-bob" });

      const unreadFinish = new Date(30_000);
      const broadcast = () =>
        asInternals<WebSocketServerInternals>(server).broadcastAgentAttention({
          agentId: "agent-bob",
          provider: "claude",
          reason: "finished",
          attentionTimestamp: unreadFinish,
        });

      // Group "all" is away so it receives the push; client-alice's active web session must not suppress it.
      // Meanwhile group "bob" has the agent focused, so "bob" does NOT record unread-finish dedup yet.
      await broadcast();
      expect(sender.sentWithKind).toHaveLength(1);
      const firstFilter = sender.sentWithKind[0]?.options?.filterSubscription;
      expect(firstFilter?.(sender.activeSubscriptions[0]!)).toBe(false);
      expect(firstFilter?.(sender.activeSubscriptions[1]!)).toBe(true);

      // Now client-bob steps away: group "bob" notifies once, while group "all" remains deduplicated.
      bobActivity.appVisible = false;
      bobActivity.focusedAgentId = null;
      bobActivity.lastActivityAt = new Date(Date.now() - 600_000);
      await broadcast();
      await broadcast();

      expect(sender.sentWithKind).toHaveLength(2);
      const secondFilter = sender.sentWithKind[1]?.options?.filterSubscription;
      expect(secondFilter?.(sender.activeSubscriptions[0]!)).toBe(true);
      expect(secondFilter?.(sender.activeSubscriptions[1]!)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("applies metadata filters to terminal attention and isolates presence within filter groups", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-ws-notif-terminal-"));
    try {
      const sender = new RecordingPushNotificationSender();
      sender.activeSubscriptions = [
        {
          token: "ExponentPushToken[alice-mobile]",
          clientId: "client-alice-mobile",
          expiresAt: 1_900_000_000_000,
        },
        { token: "ExponentPushToken[bob]", clientId: "client-bob", expiresAt: 1_900_000_000_000 },
      ];
      const workspaces = new Map<string, Record<string, unknown>>([
        ["ws-alice", { id: "ws-alice", metadata: { owner: "alice" } }],
      ]);

      const { server } = createServer(
        undefined,
        sender,
        { get: vi.fn(async (id: string) => workspaces.get(id) as never) },
        tempDir,
      );
      await server.ensureNotificationFiltersLoaded();
      const aliceFilter = {
        mode: "selected" as const,
        matchers: [{ key: "owner", values: ["alice"] }],
        includeMissing: false,
      };
      await server.getNotificationFilterStore().set("client-alice", aliceFilter);
      await server.getNotificationFilterStore().set("client-alice-mobile", aliceFilter);
      await server.getNotificationFilterStore().set("client-bob", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["bob"] }],
        includeMissing: false,
      });

      const aliceActivity = {
        deviceType: "web" as const,
        appVisible: true,
        focusedAgentId: null,
        lastActivityAt: new Date(),
      };
      const bobActivity = {
        deviceType: "web" as const,
        appVisible: true,
        focusedAgentId: null,
        lastActivityAt: new Date(),
      };
      const aliceWs = connectClient(server, aliceActivity, { clientId: "client-alice" });
      const bobWs = connectClient(server, bobActivity, { clientId: "client-bob" });

      await asInternals<WebSocketServerInternals>(server).broadcastTerminalAttention({
        terminalId: "term-1",
        cwd: "/tmp/repo",
        workspaceId: "ws-alice",
        terminalName: "build",
        reason: "needs_input",
      });

      const aliceTermMsg = JSON.parse(aliceWs.send.mock.calls[0]?.[0] as string);
      const bobTermMsg = JSON.parse(bobWs.send.mock.calls[0]?.[0] as string);
      expect(aliceTermMsg.message.type).toBe("terminal_attention_required");
      expect(aliceTermMsg.message.payload.shouldNotify).toBe(true);
      expect(bobTermMsg.message.payload.shouldNotify).toBe(false);
      // Both client-alice and client-alice-mobile share one normalized filter group, so active web
      // presence in that group suppresses mobile push for client-alice-mobile too.
      expect(sender.sentWithKind).toHaveLength(0);

      aliceActivity.appVisible = false;
      aliceActivity.lastActivityAt = new Date(Date.now() - 600_000);
      bobActivity.appVisible = false;
      bobActivity.lastActivityAt = new Date(Date.now() - 600_000);

      await asInternals<WebSocketServerInternals>(server).broadcastTerminalAttention({
        terminalId: "term-2",
        cwd: "/tmp/repo",
        workspaceId: "ws-alice",
        terminalName: "test",
        reason: "finished",
      });
      expect(sender.sentWithKind).toHaveLength(1);
      const terminalPushFilter = sender.sentWithKind[0]?.options?.filterSubscription;
      expect(terminalPushFilter?.(sender.activeSubscriptions[0]!)).toBe(true);
      expect(terminalPushFilter?.(sender.activeSubscriptions[1]!)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("filters workspace-scoped plugin notifications while leaving unscoped plugin notifications unfiltered", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-ws-notif-plugin-"));
    try {
      const sender = new RecordingPushNotificationSender();
      sender.activeSubscriptions = [
        {
          token: "ExponentPushToken[alice]",
          clientId: "client-alice",
          expiresAt: 1_900_000_000_000,
        },
        { token: "ExponentPushToken[bob]", clientId: "client-bob", expiresAt: 1_900_000_000_000 },
      ];
      const workspaces = new Map<string, Record<string, unknown>>([
        ["ws-alice", { id: "ws-alice", metadata: { owner: "alice" } }],
      ]);

      const { server } = createServer(
        undefined,
        sender,
        { get: vi.fn(async (id: string) => workspaces.get(id) as never) },
        tempDir,
      );
      await server.ensureNotificationFiltersLoaded();
      await server.getNotificationFilterStore().set("client-alice", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["alice"] }],
        includeMissing: false,
      });
      await server.getNotificationFilterStore().set("client-bob", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["bob"] }],
        includeMissing: false,
      });

      await server.sendPluginNotification({
        pluginId: "demo-plugin",
        notificationId: "notif-scoped",
        title: "Build done",
        body: "Workspace alice",
        open: { type: "workspace", workspaceId: "ws-alice" },
      });

      expect(sender.sentWithKind).toHaveLength(1);
      const scopedFilter = sender.sentWithKind[0]?.options?.filterSubscription;
      expect(scopedFilter?.(sender.activeSubscriptions[0]!)).toBe(true);
      expect(scopedFilter?.(sender.activeSubscriptions[1]!)).toBe(false);

      await server.sendPluginNotification({
        pluginId: "demo-plugin",
        notificationId: "notif-global",
        title: "Plugin alert",
        body: "Global screen",
        open: { type: "screen", route: "settings" },
      });

      expect(sender.sentWithKind).toHaveLength(2);
      const globalFilter = sender.sentWithKind[1]?.options?.filterSubscription;
      expect(globalFilter?.(sender.activeSubscriptions[0]!)).toBe(true);
      expect(globalFilter?.(sender.activeSubscriptions[1]!)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves stored offline agent metadata for agent-targeted plugin notifications", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-ws-notif-stored-agent-"));
    try {
      const sender = new RecordingPushNotificationSender();
      sender.activeSubscriptions = [
        {
          token: "ExponentPushToken[alice]",
          clientId: "client-alice",
          expiresAt: 1_900_000_000_000,
        },
        { token: "ExponentPushToken[bob]", clientId: "client-bob", expiresAt: 1_900_000_000_000 },
      ];

      const { server } = createServer(
        { getAgent: vi.fn(() => undefined) },
        sender,
        { get: vi.fn(async () => undefined) },
        tempDir,
        {
          get: vi.fn(async (id: string) =>
            id === "offline-agent"
              ? { id, workspaceId: "ws-offline", metadata: { owner: "alice" } }
              : undefined,
          ),
        },
      );
      await server.ensureNotificationFiltersLoaded();
      await server.getNotificationFilterStore().set("client-alice", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["alice"] }],
        includeMissing: false,
      });
      await server.getNotificationFilterStore().set("client-bob", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["bob"] }],
        includeMissing: false,
      });

      await server.sendPluginNotification({
        pluginId: "demo-plugin",
        notificationId: "notif-offline-agent",
        title: "Offline job done",
        body: "Agent alice",
        open: { type: "agent", agentId: "offline-agent" },
      });

      expect(sender.sentWithKind).toHaveLength(1);
      const filterFn = sender.sentWithKind[0]?.options?.filterSubscription;
      expect(filterFn?.(sender.activeSubscriptions[0]!)).toBe(true);
      expect(filterFn?.(sender.activeSubscriptions[1]!)).toBe(false);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("re-resolves entity metadata when a client filter activates mid-broadcast", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "paseo-ws-notif-toctou-"));
    try {
      const sender = new RecordingPushNotificationSender();
      let resolveAssistantMessage!: () => void;
      const assistantMessageGate = new Promise<null>((resolve) => {
        resolveAssistantMessage = () => resolve(null);
      });
      const { server } = createServer(
        {
          getAgent: vi.fn(() => ({
            workspaceId: "ws-alice",
            pendingPermissions: new Map(),
          })),
          getLastAssistantMessage: vi.fn(() => assistantMessageGate),
        },
        sender,
        {
          get: vi.fn(async () => ({ id: "ws-alice", metadata: { owner: "alice" } }) as never),
        },
        tempDir,
      );
      await server.ensureNotificationFiltersLoaded();

      const presentAlice = connectClient(
        server,
        {
          deviceType: "web",
          appVisible: true,
          focusedAgentId: null,
          lastActivityAt: new Date(),
        },
        { clientId: "client-alice" },
      );

      const broadcastPromise = asInternals<WebSocketServerInternals>(
        server,
      ).broadcastAgentAttention({
        agentId: "agent-alice",
        provider: "claude",
        reason: "finished",
        attentionTimestamp: new Date(40_000),
      });

      await server.getNotificationFilterStore().set("client-alice", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["alice"] }],
        includeMissing: false,
      });
      resolveAssistantMessage();
      await broadcastPromise;

      expect(readAttentionRequiredMessage(presentAlice).shouldNotify).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
