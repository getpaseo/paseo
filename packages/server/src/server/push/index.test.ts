import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type pino from "pino";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";

import { OWNER_PUSH_AUTH } from "../test-utils/recording-push-notifications.js";
import type { PushPayload, PushRegistration, PushSubscriptionAuth } from "./index.js";
import { createPushNotifications } from "./index.js";

function createLogger(): pino.Logger {
  const logger = {
    child: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return logger as unknown as pino.Logger;
}

describe("push notifications", () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an offline device stops receiving notifications after 48 hours", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const filePath = path.join(home, "push-tokens.json");
    let now = Date.parse("2026-08-10T00:00:00.000Z");
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath,
      now: () => now,
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew({ token: "ExponentPushToken[offline-device]", auth: OWNER_PUSH_AUTH });
    now += 48 * 60 * 60 * 1000;
    await pushNotifications.send(pushNotifications.registrations(), {
      title: "Agent finished",
      body: "Done",
    });

    expect(deliveries).toEqual([]);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({ subscriptions: [] });
  });

  test("online revocation stops notifications immediately", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew({ token: "ExponentPushToken[online-device]", auth: OWNER_PUSH_AUTH });
    pushNotifications.revoke("ExponentPushToken[online-device]");
    await pushNotifications.send(pushNotifications.registrations(), {
      title: "Agent finished",
      body: "Done",
    });

    expect(deliveries).toEqual([]);
  });

  test("a push reaches a phone only while the registration it was meant for lasts", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const token = "ExponentPushToken[phone]";
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      deliver: async (tokens) => deliveries.push(tokens),
    });
    const sendTo = async (recipients: readonly PushRegistration[]) => {
      deliveries.length = 0;
      await pushNotifications.send(recipients, { title: "Agent finished", body: "Done" });
      return deliveries;
    };

    pushNotifications.renew({ token, auth: OWNER_PUSH_AUTH });
    const first = structuredClone(pushNotifications.registrations());
    // Renewing with the same login, or with other preferences, is still the same registration.
    pushNotifications.renew({
      token,
      auth: structuredClone(OWNER_PUSH_AUTH),
      preferences: DEFAULT_NOTIFICATION_PREFERENCES,
    });
    expect(await sendTo(first)).toEqual([[token]]);

    pushNotifications.updateAuth((auth) => ({ ...auth, scope: { workspaceIds: ["w-1"] } }));
    expect(await sendTo(first)).toEqual([]);
    const second = pushNotifications.registrations();
    expect(await sendTo(second)).toEqual([[token]]);

    pushNotifications.revoke(token);
    pushNotifications.renew({ token, auth: second[0].auth! });
    expect(await sendTo(second)).toEqual([]);
    expect(await sendTo(pushNotifications.registrations())).toEqual([[token]]);
  });

  test("tokens registered without preferences retain legacy push filtering while explicit defaults apply new defaults", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    pushNotifications.renew({ token: "ExponentPushToken[legacy-device]", auth: OWNER_PUSH_AUTH });
    pushNotifications.renew({
      token: "ExponentPushToken[modern-device]",
      auth: OWNER_PUSH_AUTH,
      preferences: DEFAULT_NOTIFICATION_PREFERENCES,
    });

    // Legacy tokens keep finished pushes and skip error pushes; modern defaults flip that.
    await pushNotifications.send(
      pushNotifications.registrations(),
      { title: "Agent finished", body: "Done" },
      { kind: "agent", reason: "finished" },
    );
    expect(deliveries).toEqual([["ExponentPushToken[legacy-device]"]]);

    await pushNotifications.send(
      pushNotifications.registrations(),
      { title: "Agent needs attention", body: "Encountered an error." },
      { kind: "agent", reason: "error" },
    );
    expect(deliveries).toEqual([
      ["ExponentPushToken[legacy-device]"],
      ["ExponentPushToken[modern-device]"],
    ]);
  });

  test("per-token filtering delivers to eligible tokens and skips ineligible ones in the same send call", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens) => deliveries.push(tokens),
    });

    const phoneAPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: true,
      },
      plugins: {
        enabled: true,
        muted: ["muted-on-a"],
      },
    };
    const phoneBPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: false,
      },
      plugins: {
        enabled: true,
        muted: [],
      },
    };
    const phoneCPrefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      enabled: false,
      events: {
        agentPermission: true,
        agentError: true,
        agentFinished: true,
        terminalNeedsInput: true,
        terminalFinished: true,
      },
    };

    pushNotifications.renew({
      token: "ExponentPushToken[phone-a]",
      auth: OWNER_PUSH_AUTH,
      preferences: phoneAPrefs,
    });
    pushNotifications.renew({
      token: "ExponentPushToken[phone-b]",
      auth: OWNER_PUSH_AUTH,
      preferences: phoneBPrefs,
    });
    pushNotifications.renew({
      token: "ExponentPushToken[phone-c]",
      auth: OWNER_PUSH_AUTH,
      preferences: phoneCPrefs,
    });

    await pushNotifications.send(
      pushNotifications.registrations(),
      { title: "Agent finished", body: "Done" },
      { kind: "agent", reason: "finished" },
    );
    expect(deliveries).toEqual([["ExponentPushToken[phone-a]"]]);

    await pushNotifications.send(
      pushNotifications.registrations(),
      { title: "Plugin alert", body: "Check failed" },
      { kind: "plugin", pluginId: "muted-on-a" },
    );
    expect(deliveries).toEqual([["ExponentPushToken[phone-a]"], ["ExponentPushToken[phone-b]"]]);
  });

  test("delivers full and redacted payloads to mixed devices concurrently in one send", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: Array<{ tokens: string[]; payload: PushPayload }> = [];
    let releaseDeliveries!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseDeliveries = resolve;
    });
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (tokens, payload) => {
        deliveries.push({ tokens, payload });
        await gate;
      },
    });
    pushNotifications.renew({ token: "ExponentPushToken[legacy]", auth: OWNER_PUSH_AUTH });
    pushNotifications.renew({
      token: "ExponentPushToken[full]",
      auth: OWNER_PUSH_AUTH,
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        hidePreviews: false,
      },
    });
    pushNotifications.renew({
      token: "ExponentPushToken[private]",
      auth: OWNER_PUSH_AUTH,
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        hidePreviews: true,
      },
    });
    const payload: PushPayload = {
      title: "Agent needs permission",
      body: "cat ~/.ssh/id_rsa",
      data: { serverId: "host-a", workspaceId: "workspace-b", agentId: "agent-c" },
    };

    const pendingSend = pushNotifications.send(pushNotifications.registrations(), payload, {
      kind: "agent",
      reason: "permission",
    });

    // Both deliveries must start while the gate is closed, so neither waits on the other.
    await vi.waitFor(() => expect(deliveries).toHaveLength(2));
    expect(deliveries).toContainEqual({
      tokens: ["ExponentPushToken[legacy]", "ExponentPushToken[full]"],
      payload: {
        title: "Agent needs permission",
        body: "cat ~/.ssh/id_rsa",
        data: { serverId: "host-a", workspaceId: "workspace-b", agentId: "agent-c" },
      },
    });
    expect(deliveries).toContainEqual({
      tokens: ["ExponentPushToken[private]"],
      payload: {
        title: "Agent needs permission",
        body: "Open Paseo to view.",
        data: { serverId: "host-a", agentId: "agent-c" },
      },
    });
    releaseDeliveries();
    await pendingSend;
  });

  test.each([
    {
      name: "agent",
      kind: { kind: "agent", reason: "finished" } as const,
      data: { serverId: "host-a", workspaceId: "ws-secret", agentId: "agent-1" },
      expected: {
        title: "Agent finished",
        data: { serverId: "host-a", agentId: "agent-1" },
      },
    },
    {
      name: "terminal",
      kind: { kind: "terminal", reason: "needs_input" } as const,
      data: { serverId: "host-a", workspaceId: "ws-1", terminalId: "t-1", cwd: "/secret/cwd" },
      expected: {
        title: "Terminal needs input",
        data: { serverId: "host-a", workspaceId: "ws-1", terminalId: "t-1" },
      },
    },
    {
      name: "plugin",
      kind: { kind: "plugin", pluginId: "ci" } as const,
      data: {
        kind: "plugin",
        serverId: "host-a",
        pluginId: "ci",
        notificationId: "n-1",
        open: { type: "screen", screenId: "report", params: { repo: "secret/repo" } },
        data: { token: "secret-data" },
      },
      expected: {
        title: "Plugin notification",
        data: {
          kind: "plugin",
          serverId: "host-a",
          pluginId: "ci",
          notificationId: "n-1",
          open: { type: "screen", screenId: "report" },
        },
      },
    },
    {
      name: "untyped",
      kind: undefined,
      data: { serverId: "host-a", extra: "secret-extra" },
      expected: { title: "New notification", data: { serverId: "host-a" } },
    },
  ])("redacts $name payloads without leaking previews", async ({ kind, data, expected }) => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const delivered: PushPayload[] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      now: () => Date.parse("2026-08-10T00:00:00.000Z"),
      deliver: async (_tokens, payload) => {
        delivered.push(payload);
      },
    });
    pushNotifications.renew({
      token: "ExponentPushToken[private]",
      auth: OWNER_PUSH_AUTH,
      preferences: {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        hidePreviews: true,
        events: { ...DEFAULT_NOTIFICATION_PREFERENCES.events, agentFinished: true },
      },
    });

    await pushNotifications.send(
      pushNotifications.registrations(),
      { title: "secret-title", body: "secret-body", data },
      kind,
    );

    expect(delivered).toEqual([{ ...expected, body: "Open Paseo to view." }]);
  });

  test("delivers only to the named recipients, and only while their login is unchanged", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-notifications-"));
    homes.push(home);
    const deliveries: string[][] = [];
    const pushNotifications = createPushNotifications({
      logger: createLogger(),
      filePath: path.join(home, "push-tokens.json"),
      deliver: async (tokens) => deliveries.push(tokens),
    });
    const bob: PushSubscriptionAuth = { ...OWNER_PUSH_AUTH, accountId: "bob" };
    for (const token of ["kept", "skipped", "revoked", "narrowed", "taken-over"]) {
      pushNotifications.renew({ token, auth: OWNER_PUSH_AUTH });
    }
    const recipients = pushNotifications.registrations().filter(({ token }) => token !== "skipped");

    pushNotifications.renew({ token: "kept", auth: { ...OWNER_PUSH_AUTH } });
    pushNotifications.revoke("revoked");
    pushNotifications.renew({
      token: "narrowed",
      auth: { ...OWNER_PUSH_AUTH, scope: { workspaceIds: ["workspace-1"] } },
    });
    pushNotifications.renew({ token: "taken-over", auth: bob });
    await pushNotifications.send(recipients, { title: "Agent finished", body: "Done" });

    expect(deliveries).toEqual([["kept"]]);
  });
});
