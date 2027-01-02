import { QueryClient } from "@tanstack/react-query";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";
import { describe, expect, it } from "vitest";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { createDeferred } from "@/test-utils/deferred";
import {
  createAgentAttentionDedupe,
  deliverAgentAttentionOsNotification,
  deliverPluginOsNotification,
  deliverTerminalAttentionOsNotification,
  getCurrentNotificationPreferences,
  type OsNotificationSender,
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

function createAttentionDeliveryHarness(
  reason: "permission" | "error" | "finished",
  index: number,
  sendNotification: OsNotificationSender,
) {
  const attentionDedupe = createAgentAttentionDedupe();
  const base = makeAgentAttentionParams(reason, index);
  const baseMs = new Date(base.timestamp).getTime();
  return {
    base,
    timestampAt: (offsetMs: number) => new Date(baseMs + offsetMs).toISOString(),
    deliver: (timestamp: string) =>
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: { ...base, timestamp },
        isActivelyVisible: false,
        session: undefined,
        attentionDedupe,
        preferences: DEFAULT_NOTIFICATION_PREFERENCES,
        sendNotification,
      }),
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
    const attentionDedupe = createAgentAttentionDedupe();
    const preferences = DEFAULT_NOTIFICATION_PREFERENCES;

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: makeAgentAttentionParams("permission", 1),
        isActivelyVisible: false,
        session: undefined,
        attentionDedupe,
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
        attentionDedupe,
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
        attentionDedupe,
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
    const attentionDedupe = createAgentAttentionDedupe();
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
        attentionDedupe,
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
    const attentionDedupe = createAgentAttentionDedupe();
    const preferences = DEFAULT_NOTIFICATION_PREFERENCES;
    const params = makeAgentAttentionParams("permission", 7);

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params: { ...params, notification: undefined },
        isActivelyVisible: false,
        session: undefined,
        attentionDedupe,
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(false);

    expect(
      deliverAgentAttentionOsNotification({
        serverId: "srv-1",
        params,
        isActivelyVisible: false,
        session: undefined,
        attentionDedupe,
        preferences,
        sendNotification: recorder.sendNotification,
      }),
    ).toBe(true);
    expect(recorder.sent.map((item) => item.title)).toEqual(["Agent permission"]);
  });

  it.each([
    {
      name: "returns false",
      reason: "error" as const,
      index: 8,
      firstOutcome: () => Promise.resolve(false),
      expectedFirstReturn: true,
      expectedTitle: "Agent error",
    },
    {
      name: "rejects",
      reason: "permission" as const,
      index: 9,
      firstOutcome: () => Promise.reject(new Error("os notification failed")),
      expectedFirstReturn: true,
      expectedTitle: "Agent permission",
    },
    {
      name: "throws synchronously",
      reason: "error" as const,
      index: 11,
      firstOutcome: () => {
        throw new Error("sync notification failure");
      },
      expectedFirstReturn: false,
      expectedTitle: "Agent error",
    },
  ])(
    "rolls back the dedupe when sending $name, so a retry delivers",
    async ({ reason, index, firstOutcome, expectedFirstReturn, expectedTitle }) => {
      const recorder = createNotificationRecorder();
      let attempts = 0;
      const firstAttemptResults: Promise<boolean>[] = [];
      const harness = createAttentionDeliveryHarness(reason, index, (payload) => {
        attempts += 1;
        if (attempts === 1) {
          const result = firstOutcome();
          firstAttemptResults.push(result);
          return result;
        }
        return recorder.sendNotification(payload);
      });

      expect(harness.deliver(harness.base.timestamp)).toBe(expectedFirstReturn);
      await Promise.allSettled(firstAttemptResults);

      expect(harness.deliver(harness.base.timestamp)).toBe(true);
      expect(attempts).toBe(2);
      expect(recorder.sent).toEqual([expect.objectContaining({ title: expectedTitle })]);
    },
  );

  it("restores the prior dedupe timestamp when a newer send fails, keeping earlier events deduped", async () => {
    let attempts = 0;
    const secondSend = createDeferred<boolean>();
    const harness = createAttentionDeliveryHarness("error", 12, () => {
      attempts += 1;
      return attempts === 2 ? secondSend.promise : Promise.resolve(true);
    });
    const tFirst = harness.timestampAt(0);
    const tSecond = harness.timestampAt(1000);

    expect(harness.deliver(tFirst)).toBe(true);
    expect(harness.deliver(tSecond)).toBe(true);
    secondSend.resolve(false);
    await secondSend.promise;

    // Prior delivered timestamp stays deduped; failed newer timestamp can retry.
    expect(harness.deliver(tFirst)).toBe(false);
    expect(harness.deliver(tSecond)).toBe(true);
    expect(attempts).toBe(3);
  });

  it("keeps only the prior confirmed timestamp when two overlapping sends fail in order", async () => {
    const firstFailure = createDeferred<boolean>();
    const secondFailure = createDeferred<boolean>();
    let attempts = 0;
    const harness = createAttentionDeliveryHarness("error", 13, () => {
      attempts += 1;
      if (attempts === 2) return firstFailure.promise;
      if (attempts === 3) return secondFailure.promise;
      return Promise.resolve(true);
    });
    const tConfirmed = harness.timestampAt(0);
    const tFirstFailure = harness.timestampAt(1000);
    const tSecondFailure = harness.timestampAt(2000);

    // Initial delivery succeeds; two later sends overlap and both fail in FIFO order.
    expect(harness.deliver(tConfirmed)).toBe(true);
    expect(harness.deliver(tFirstFailure)).toBe(true);
    expect(harness.deliver(tSecondFailure)).toBe(true);

    firstFailure.resolve(false);
    await firstFailure.promise;
    secondFailure.resolve(false);
    await secondFailure.promise;

    expect(harness.deliver(tConfirmed)).toBe(false);
    expect(harness.deliver(tFirstFailure)).toBe(true);
    expect(attempts).toBe(4);
  });

  it("dedupes a concurrent delivery while the first send is pending and never rolls back a newer entry", async () => {
    const firstSend = createDeferred<boolean>();
    let attempts = 0;
    const harness = createAttentionDeliveryHarness("error", 10, () => {
      attempts += 1;
      return attempts === 1 ? firstSend.promise : Promise.resolve(true);
    });
    const tFirst = harness.timestampAt(0);
    const tLater = harness.timestampAt(1000);

    // First delivery is in flight; the same timestamp is deduped without a second send.
    expect(harness.deliver(tFirst)).toBe(true);
    expect(harness.deliver(tFirst)).toBe(false);
    expect(attempts).toBe(1);

    // A newer timestamp supersedes the pending entry and delivers.
    expect(harness.deliver(tLater)).toBe(true);
    expect(attempts).toBe(2);

    // The first send now reports failure: its rollback must not delete the newer entry.
    firstSend.resolve(false);
    await firstSend.promise;
    expect(harness.deliver(tLater)).toBe(false);
    expect(attempts).toBe(2);
  });

  it("blocks all agent and terminal notifications when master enabled is false", () => {
    const recorder = createNotificationRecorder();
    const attentionDedupe = createAgentAttentionDedupe();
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
          attentionDedupe,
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
