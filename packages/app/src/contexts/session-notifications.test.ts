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

  it("does not consume the dedupe when the notification cannot be resolved, so a later resolvable call delivers", () => {
    const recorder = createNotificationRecorder();
    const attentionNotified = new Map<string, number>();
    const preferences = DEFAULT_NOTIFICATION_PREFERENCES;
    const params = makeAgentAttentionParams("permission", 7);

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: { ...params, notification: undefined },
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);
    expect(attentionNotified.has(params.agentId)).toBe(false);

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params,
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);
    expect(recorder.sent.map((item) => item.title)).toEqual(["Agent permission"]);
  });

  it("rolls back the dedupe when sending fails, so a retry delivers", async () => {
    const sent: Array<{ title: string }> = [];
    let attempts = 0;
    let firstResult: Promise<boolean> | null = null;
    const sendNotification = (payload: { title: string }) => {
      attempts += 1;
      if (attempts === 1) {
        firstResult = Promise.resolve(false);
        return firstResult;
      }
      sent.push(payload);
      return Promise.resolve(true);
    };
    const attentionNotified = new Map<string, number>();
    const input = {
      serverId: "srv-1",
      params: makeAgentAttentionParams("error", 8),
      isActivelyVisible: false,
      session: undefined,
      attentionNotified,
      preferences: DEFAULT_NOTIFICATION_PREFERENCES,
      sendNotification,
    };

    expect(deliverAgentAttentionOsNotification(input)).toBe(true);
    await firstResult;
    expect(attentionNotified.has(input.params.agentId)).toBe(false);

    expect(deliverAgentAttentionOsNotification(input)).toBe(true);
    expect(attempts).toBe(2);
    expect(sent).toEqual([expect.objectContaining({ title: "Agent error" })]);
  });

  it("rolls back the dedupe when sending rejects, so a retry delivers", async () => {
    const sent: Array<{ title: string }> = [];
    let attempts = 0;
    let firstResult: Promise<boolean> | null = null;
    const sendNotification = (payload: { title: string }) => {
      attempts += 1;
      if (attempts === 1) {
        firstResult = Promise.reject(new Error("os notification failed"));
        return firstResult;
      }
      sent.push(payload);
      return Promise.resolve(true);
    };
    const attentionNotified = new Map<string, number>();
    const input = {
      serverId: "srv-1",
      params: makeAgentAttentionParams("permission", 9),
      isActivelyVisible: false,
      session: undefined,
      attentionNotified,
      preferences: DEFAULT_NOTIFICATION_PREFERENCES,
      sendNotification,
    };

    expect(deliverAgentAttentionOsNotification(input)).toBe(true);
    await expect(firstResult).rejects.toThrow("os notification failed");
    expect(attentionNotified.has(input.params.agentId)).toBe(false);

    expect(deliverAgentAttentionOsNotification(input)).toBe(true);
    expect(attempts).toBe(2);
    expect(sent).toEqual([expect.objectContaining({ title: "Agent permission" })]);
  });

  it("rolls back the dedupe and returns false when sending throws synchronously", () => {
    const sent: Array<{ title: string }> = [];
    let attempts = 0;
    const sendNotification = (payload: { title: string }) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("sync notification failure");
      }
      sent.push(payload);
      return Promise.resolve(true);
    };
    const attentionNotified = new Map<string, number>();
    const input = {
      serverId: "srv-1",
      params: makeAgentAttentionParams("error", 11),
      isActivelyVisible: false,
      session: undefined,
      attentionNotified,
      preferences: DEFAULT_NOTIFICATION_PREFERENCES,
      sendNotification,
    };

    expect(deliverAgentAttentionOsNotification(input)).toBe(false);
    expect(attentionNotified.has(input.params.agentId)).toBe(false);

    expect(deliverAgentAttentionOsNotification(input)).toBe(true);
    expect(attempts).toBe(2);
    expect(sent).toEqual([expect.objectContaining({ title: "Agent error" })]);
  });

  it("restores the prior dedupe timestamp when a newer send fails, keeping earlier events deduped", async () => {
    let attempts = 0;
    let secondResult: Promise<boolean> | null = null;
    const sendNotification = () => {
      attempts += 1;
      if (attempts === 2) {
        secondResult = Promise.resolve(false);
        return secondResult;
      }
      return Promise.resolve(true);
    };
    const attentionNotified = new Map<string, number>();
    const first = makeAgentAttentionParams("error", 12);
    const secondTimestamp = new Date(new Date(first.timestamp).getTime() + 1000).toISOString();
    const deliver = (timestamp: string) =>
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: { ...first, timestamp },
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences: DEFAULT_NOTIFICATION_PREFERENCES,
        sendNotification,
      });

    expect(deliver(first.timestamp)).toBe(true);
    expect(deliver(secondTimestamp)).toBe(true);
    await secondResult;

    // Prior delivered timestamp stays deduped; failed newer timestamp can retry.
    expect(attentionNotified.get(first.agentId)).toBe(new Date(first.timestamp).getTime());
    expect(deliver(first.timestamp)).toBe(false);
    expect(deliver(secondTimestamp)).toBe(true);
    expect(attempts).toBe(3);
  });

  it("dedupes a concurrent delivery while the first send is pending and never rolls back a newer entry", async () => {
    let resolveFirst: (delivered: boolean) => void = () => {};
    const firstSend = new Promise<boolean>((resolve) => {
      resolveFirst = resolve;
    });
    let attempts = 0;
    const sendNotification = () => {
      attempts += 1;
      return attempts === 1 ? firstSend : Promise.resolve(true);
    };
    const attentionNotified = new Map<string, number>();
    const base = makeAgentAttentionParams("error", 10);
    const laterTimestamp = new Date(new Date(base.timestamp).getTime() + 1000).toISOString();
    const deliver = (timestamp: string) =>
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: { ...base, timestamp },
        isActivelyVisible: false,
        session: undefined,
        attentionNotified,
        preferences: DEFAULT_NOTIFICATION_PREFERENCES,
        sendNotification,
      });

    // First delivery is in flight; the same timestamp is deduped without a second send.
    expect(deliver(base.timestamp)).toBe(true);
    expect(deliver(base.timestamp)).toBe(false);
    expect(attempts).toBe(1);

    // A newer timestamp supersedes the pending entry and delivers.
    expect(deliver(laterTimestamp)).toBe(true);
    expect(attempts).toBe(2);

    // The first send now reports failure: its rollback must not delete the newer entry.
    resolveFirst(false);
    await firstSend;
    expect(attentionNotified.get(base.agentId)).toBe(new Date(laterTimestamp).getTime());
    expect(deliver(laterTimestamp)).toBe(false);
    expect(attempts).toBe(2);
  });

  it("blocks all agent and terminal notifications when master enabled is false", () => {
    const recorder = createNotificationRecorder();
    const attentionNotified = new Map<string, number>();
    const preferences: NotificationPreferences = {
      enabled: false,
      hidePreviews: false,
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
      hidePreviews: false,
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
});
