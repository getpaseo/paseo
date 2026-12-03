import { QueryClient } from "@tanstack/react-query";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
import { describe, expect, it } from "vitest";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import {
  deliverAgentAttentionOsNotification,
  deliverPluginOsNotification,
  deliverTerminalAttentionOsNotification,
  getCurrentNotificationPreferences,
} from "./session-notifications";

function createNotificationRecorder() {
  const sent: Array<{ title: string; body?: string; data?: Record<string, unknown> }> = [];
  return {
    sent,
    sendNotification: async (payload: {
      title: string;
      body?: string;
      data?: Record<string, unknown>;
    }) => {
      sent.push(payload);
      return true;
    },
  };
}

function makeAgentAttentionParams(reason: "permission" | "error" | "finished", index = 1) {
  return {
    agentId: `agent-${reason}-${index}`,
    reason,
    timestamp: new Date(1_700_000_000_000 + index * 1000).toISOString(),
    notification: {
      title: `Agent ${reason}`,
      body: `Body for ${reason}`,
      data: {
        serverId: "srv-1",
        workspaceId: "ws-1",
        agentId: `agent-${reason}-${index}`,
        reason,
      },
    },
  };
}

describe("session OS notification filtering", () => {
  it("normalizes notification preferences from query cache or falls back to defaults", () => {
    const emptyClient = new QueryClient();
    expect(getCurrentNotificationPreferences(emptyClient)).toEqual(
      DEFAULT_NOTIFICATION_PREFERENCES,
    );

    const populatedClient = new QueryClient();
    const custom: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: true,
      },
    };
    populatedClient.setQueryData(APP_SETTINGS_QUERY_KEY, {
      ...DEFAULT_CLIENT_SETTINGS,
      notifications: custom,
    });
    expect(getCurrentNotificationPreferences(populatedClient)).toEqual(custom);
  });

  it("with default preferences, notifies on permission, error, and terminalNeedsInput, and skips finished and terminalFinished", () => {
    const recorder = createNotificationRecorder();
    const attentionNotified = new Map<string, number>();
    const preferences = DEFAULT_NOTIFICATION_PREFERENCES;

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: makeAgentAttentionParams("permission", 1),
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: makeAgentAttentionParams("error", 2),
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: makeAgentAttentionParams("finished", 3),
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    expect(
      deliverTerminalAttentionOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          terminalId: "term-1",
          cwd: "/repo",
          workspaceId: "ws-1",
          reason: "needs_input",
          title: "Terminal waiting for input",
          body: "zsh",
          shouldNotify: true,
        },
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    expect(
      deliverTerminalAttentionOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          terminalId: "term-1",
          cwd: "/repo",
          workspaceId: "ws-1",
          reason: "finished",
          title: "Command finished",
          body: "zsh",
          shouldNotify: true,
        },
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    expect(recorder.sent.map((item) => item.title)).toEqual([
      "Agent permission",
      "Agent error",
      "Terminal waiting for input",
    ]);
  });

  it("delivers finished notifications when agentFinished and terminalFinished are enabled", () => {
    const recorder = createNotificationRecorder();
    const attentionNotified = new Map<string, number>();
    const preferences: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: true,
        terminalFinished: true,
      },
    };

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: makeAgentAttentionParams("finished", 1),
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    expect(
      deliverTerminalAttentionOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          terminalId: "term-1",
          cwd: "/repo",
          workspaceId: "ws-1",
          reason: "finished",
          title: "Command finished",
          body: "zsh",
          shouldNotify: true,
        },
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    expect(recorder.sent.map((item) => item.title)).toEqual(["Agent finished", "Command finished"]);
  });

  it("blocks all agent and terminal notifications when master enabled is false", () => {
    const recorder = createNotificationRecorder();
    const attentionNotified = new Map<string, number>();
    const preferences: NotificationPreferences = {
      enabled: false,
      events: {
        agentPermission: true,
        agentError: true,
        agentFinished: true,
        terminalNeedsInput: true,
        terminalFinished: true,
      },
      plugins: {
        enabled: true,
        muted: [],
      },
      workspaces: DEFAULT_NOTIFICATION_PREFERENCES.workspaces,
    };

    for (const reason of ["permission", "error", "finished"] as const) {
      expect(
        deliverAgentAttentionOsNotification({
          serverId: "srv-1",
          params: makeAgentAttentionParams(reason),
          isActivelyVisible: false,
          session: undefined,
          attentionNotified,
          preferences,
          sendNotification: recorder.sendNotification,
        }),
      ).toBe(false);
    }

    for (const reason of ["needs_input", "finished"] as const) {
      expect(
        deliverTerminalAttentionOsNotification({
          serverId: "srv-1",
          payload: {
            serverId: "srv-1",
            terminalId: "term-1",
            cwd: "/repo",
            workspaceId: "ws-1",
            reason,
            title: `Terminal ${reason}`,
            body: "zsh",
            shouldNotify: true,
          },
          preferences,
          sendNotification: recorder.sendNotification,
        }),
      ).toBe(false);
    }

    expect(recorder.sent).toEqual([]);
  });

  it("filters plugin.notification OS notifications across master, plugin switch, per-plugin mute, and all-builtins-off combinations", () => {
    const recorder = createNotificationRecorder();
    const basePayload = {
      serverId: "srv-1",
      pluginId: "ci-alerts",
      notificationId: "notif-1",
      title: "Build failed",
      body: "Check logs",
      open: { type: "screen" as const, screenId: "report", params: { buildId: "42" } },
      data: { buildId: 42 },
      shouldNotify: true,
    };

    // shouldNotify: false -> not delivered
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: { ...basePayload, shouldNotify: false },
        preferences: DEFAULT_NOTIFICATION_PREFERENCES,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    // Master off -> blocks plugin notification
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: basePayload,
        preferences: { ...DEFAULT_NOTIFICATION_PREFERENCES, enabled: false },
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    // Plugins switch off -> blocks plugin notification
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: basePayload,
        preferences: {
          ...DEFAULT_NOTIFICATION_PREFERENCES,
          plugins: { enabled: false, muted: [] },
        },
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    // Per-plugin mute -> blocks muted plugin while allowing unmuted plugin
    const mutedPreferences: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      plugins: {
        enabled: true,
        muted: ["ci-alerts"],
      },
    };
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: basePayload,
        preferences: mutedPreferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: { ...basePayload, pluginId: "deploy-watch", notificationId: "notif-2" },
        preferences: mutedPreferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    // All built-in events off + plugins on -> delivers plugin notification
    const onlyPluginsPreferences: NotificationPreferences = {
      enabled: true,
      events: {
        agentPermission: false,
        agentError: false,
        agentFinished: false,
        terminalNeedsInput: false,
        terminalFinished: false,
      },
      plugins: {
        enabled: true,
        muted: [],
      },
      workspaces: DEFAULT_NOTIFICATION_PREFERENCES.workspaces,
    };
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: basePayload,
        preferences: onlyPluginsPreferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    expect(recorder.sent).toEqual([
      {
        title: "Build failed",
        body: "Check logs",
        data: {
          kind: "plugin",
          serverId: "srv-1",
          pluginId: "deploy-watch",
          notificationId: "notif-2",
          open: { type: "screen", screenId: "report", params: { buildId: "42" } },
          data: { buildId: 42 },
        },
      },
      {
        title: "Build failed",
        body: "Check logs",
        data: {
          kind: "plugin",
          serverId: "srv-1",
          pluginId: "ci-alerts",
          notificationId: "notif-1",
          open: { type: "screen", screenId: "report", params: { buildId: "42" } },
          data: { buildId: 42 },
        },
      },
    ]);
  });

  it("filters agent, terminal, and plugin OS notifications by workspace allowlist and mute preferences", () => {
    const recorder = createNotificationRecorder();
    const attentionNotified = new Map<string, number>();

    const onlyOrchPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      workspaces: {
        mode: "only",
        allowed: [{ serverId: "srv-1", workspaceId: "ws-orch" }],
        muted: [],
      },
    };

    // Agent attention: ws-orch allowed, ws-worker blocked, foreign srv-2 ws-orch blocked
    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: {
          agentId: "agent-orch",
          reason: "permission",
          timestamp: new Date(1_700_000_001_000).toISOString(),
          notification: {
            title: "Orch permission",
            body: "Approve",
            data: {
              serverId: "srv-1",
              workspaceId: "ws-orch",
              agentId: "agent-orch",
              reason: "permission",
            },
          },
        },
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: {
          agentId: "agent-worker",
          reason: "permission",
          timestamp: new Date(1_700_000_002_000).toISOString(),
          notification: {
            title: "Worker permission",
            body: "Approve",
            data: {
              serverId: "srv-1",
              workspaceId: "ws-worker",
              agentId: "agent-worker",
              reason: "permission",
            },
          },
        },
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-2",
        params: {
          agentId: "agent-foreign",
          reason: "permission",
          timestamp: new Date(1_700_000_003_000).toISOString(),
          notification: {
            title: "Foreign permission",
            body: "Approve",
            data: {
              serverId: "srv-2",
              workspaceId: "ws-orch",
              agentId: "agent-foreign",
              reason: "permission",
            },
          },
        },
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    // Terminal attention: ws-orch allowed, ws-worker blocked
    expect(
      deliverTerminalAttentionOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          terminalId: "term-orch",
          cwd: "/repo",
          workspaceId: "ws-orch",
          reason: "needs_input",
          title: "Orch terminal",
          body: "zsh",
          shouldNotify: true,
        },
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);
    expect(
      deliverTerminalAttentionOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          terminalId: "term-worker",
          cwd: "/repo",
          workspaceId: "ws-worker",
          reason: "needs_input",
          title: "Worker terminal",
          body: "zsh",
          shouldNotify: true,
        },
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    // Plugin notification:
    // 1) payload.workspaceId directly (for background/unhydrated agents)
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          workspaceId: "ws-orch",
          pluginId: "ci-alerts",
          notificationId: "p-1",
          title: "Plugin payload workspace",
          body: "ok",
          open: { type: "agent", agentId: "bg-agent" },
          shouldNotify: true,
        },
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    // 2) open.type === "workspace" fallback against older daemons without payload.workspaceId
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          pluginId: "ci-alerts",
          notificationId: "p-2",
          title: "Plugin open workspace blocked",
          body: "no",
          open: { type: "workspace", workspaceId: "ws-worker" },
          shouldNotify: true,
        },
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    // 3) open.type === "agent" fallback via session.agents / session.agentDetails
    const fakeSession = {
      agents: new Map([["agent-orch", { workspaceId: "ws-orch" }]]),
      agentDetails: new Map([["agent-detail-worker", { workspaceId: "ws-worker" }]]),
    } as Parameters<typeof deliverPluginOsNotification>[0]["session"];

    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          pluginId: "ci-alerts",
          notificationId: "p-3",
          title: "Plugin agent in session.agents",
          body: "ok",
          open: { type: "agent", agentId: "agent-orch" },
          shouldNotify: true,
        },
        session: fakeSession,
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);

    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: {
          serverId: "srv-1",
          pluginId: "ci-alerts",
          notificationId: "p-4",
          title: "Plugin agent in session.agentDetails",
          body: "no",
          open: { type: "agent", agentId: "agent-detail-worker" },
          shouldNotify: true,
        },
        session: fakeSession,
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    // 4) screen-level plugin notification: blocked in "only", allowed in "except"
    const screenPayload = {
      serverId: "srv-1",
      pluginId: "ci-alerts",
      notificationId: "p-5",
      title: "Screen alert",
      body: "global",
      open: { type: "screen" as const, screenId: "overview" },
      shouldNotify: true,
    };
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: screenPayload,
        preferences: onlyOrchPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    const exceptWorkerPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      workspaces: {
        mode: "except",
        allowed: [],
        muted: [{ serverId: "srv-1", workspaceId: "ws-worker" }],
      },
    };
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: screenPayload,
        preferences: exceptWorkerPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);
    expect(
      deliverPluginOsNotification({
        serverId: "srv-1",
        payload: {
          ...screenPayload,
          notificationId: "p-6",
          workspaceId: "ws-worker",
        },
        preferences: exceptWorkerPrefs,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    expect(recorder.sent.map((item) => item.title)).toEqual([
      "Orch permission",
      "Orch terminal",
      "Plugin payload workspace",
      "Plugin agent in session.agents",
      "Screen alert",
    ]);
  });
});
