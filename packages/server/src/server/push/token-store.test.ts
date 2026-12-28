import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type pino from "pino";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
} from "@getpaseo/protocol/notification-preferences";

import { OWNER_PUSH_AUTH } from "../test-utils/recording-push-notifications.js";
import { PRIVATE_FILE_MODE } from "../private-files.js";
import {
  createPushNotifications,
  PushChangeNotSavedError,
  type PushSubscriptionAuth,
} from "./index.js";
import { PushTokenStore } from "./token-store.js";

const MODE_MASK = 0o777;
const PERMISSIVE_FILE_MODE = 0o644;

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

function modeOf(filePath: string): number {
  return statSync(filePath).mode & MODE_MASK;
}

describe.skipIf(process.platform === "win32")("PushTokenStore file permissions", () => {
  test("persists push tokens with private permissions", () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-tokens-"));
    const tokenPath = path.join(home, "push-tokens.json");
    try {
      const pushNotifications = createPushNotifications({
        logger: createLogger(),
        filePath: tokenPath,
      });

      pushNotifications.renew({ token: "ExponentPushToken[test]", auth: OWNER_PUSH_AUTH });

      expect(modeOf(tokenPath)).toBe(PRIVATE_FILE_MODE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("repairs existing push token file permissions when loading", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-tokens-"));
    const tokenPath = path.join(home, "push-tokens.json");
    try {
      writeFileSync(tokenPath, JSON.stringify({ tokens: ["ExponentPushToken[test]"] }));
      chmodSync(tokenPath, PERMISSIVE_FILE_MODE);

      const deliveries: string[][] = [];
      const pushNotifications = createPushNotifications({
        logger: createLogger(),
        filePath: tokenPath,
        deliver: async (tokens) => deliveries.push(tokens),
      });
      await pushNotifications.send(pushNotifications.registrations(), {
        title: "Agent finished",
        body: "Done",
      });

      expect(deliveries).toEqual([["ExponentPushToken[test]"]]);
      expect(modeOf(tokenPath)).toBe(PRIVATE_FILE_MODE);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("PushTokenStore persistence", () => {
  test("does not apply a revocation until the updated subscriptions are durable", () => {
    let rejectWrites = false;
    let persisted = "";
    const store = new PushTokenStore(
      createLogger(),
      path.join(tmpdir(), `missing-push-token-store-${process.pid}`, "push-tokens.json"),
      () => Date.parse("2026-08-10T00:00:00.000Z"),
      48 * 60 * 60 * 1000,
      (_filePath, payload) => {
        if (rejectWrites) throw new Error("disk full");
        persisted = String(payload);
      },
    );

    store.renewToken({ token: "ExponentPushToken[test]", auth: OWNER_PUSH_AUTH });
    rejectWrites = true;

    expect(() => store.revokeToken("ExponentPushToken[test]")).toThrow("disk full");
    expect(store.getActiveTokens()).toEqual(["ExponentPushToken[test]"]);
    expect(JSON.parse(persisted)).toEqual({
      subscriptions: [
        {
          token: "ExponentPushToken[test]",
          expiresAt: "2026-08-12T00:00:00.000Z",
          auth: OWNER_PUSH_AUTH,
        },
      ],
    });

    rejectWrites = false;
    store.revokeToken("ExponentPushToken[test]");
    expect(store.getActiveTokens()).toEqual([]);
    expect(JSON.parse(persisted)).toEqual({ subscriptions: [] });
  });

  test("persists preference updates immediately even within the half-lease throttle window and reloads them from disk", () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-push-token-prefs-"));
    const tokenPath = path.join(home, "push-tokens.json");
    let now = Date.parse("2026-08-10T00:00:00.000Z");
    const leaseMs = 48 * 60 * 60 * 1000;
    let writeCount = 0;

    try {
      const store = new PushTokenStore(
        createLogger(),
        tokenPath,
        () => now,
        leaseMs,
        (filePath, payload) => {
          writeCount += 1;
          writeFileSync(filePath, payload);
        },
      );

      const initialPrefs: NotificationPreferences = {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        events: {
          ...DEFAULT_NOTIFICATION_PREFERENCES.events,
          agentFinished: false,
        },
      };
      store.renewToken({
        token: "ExponentPushToken[device-1]",
        auth: OWNER_PUSH_AUTH,
        preferences: initialPrefs,
      });
      expect(writeCount).toBe(1);

      // Same preferences within the half-lease window are throttled.
      now += 1_000;
      store.renewToken({
        token: "ExponentPushToken[device-1]",
        auth: OWNER_PUSH_AUTH,
        preferences: initialPrefs,
      });
      expect(writeCount).toBe(1);

      // Heartbeat renewal without preferences preserves existing preferences and is throttled.
      now += 1_000;
      store.renewToken({ token: "ExponentPushToken[device-1]", auth: OWNER_PUSH_AUTH });
      expect(writeCount).toBe(1);

      // Changing preferences within the half-lease window persists immediately.
      const updatedPrefs: NotificationPreferences = {
        ...DEFAULT_NOTIFICATION_PREFERENCES,
        events: {
          ...DEFAULT_NOTIFICATION_PREFERENCES.events,
          agentFinished: true,
        },
        plugins: {
          enabled: true,
          muted: ["alpha-plugin", "noisy-plugin"],
        },
      };
      now += 1_000;
      store.renewToken({
        token: "ExponentPushToken[device-1]",
        auth: OWNER_PUSH_AUTH,
        preferences: updatedPrefs,
      });
      expect(writeCount).toBe(2);

      // Reordered muted plugin IDs normalize to the same canonical order and do not rewrite disk.
      now += 1_000;
      store.renewToken({
        token: "ExponentPushToken[device-1]",
        auth: OWNER_PUSH_AUTH,
        preferences: {
          ...updatedPrefs,
          plugins: {
            enabled: true,
            muted: ["noisy-plugin", "alpha-plugin"],
          },
        },
      });
      expect(writeCount).toBe(2);

      // Toggling hidePreviews alone within the half-lease window persists immediately.
      const hiddenPreviewsPrefs: NotificationPreferences = {
        ...updatedPrefs,
        hidePreviews: true,
      };
      now += 1_000;
      const hiddenPersistedNow = now;
      store.renewToken({
        token: "ExponentPushToken[device-1]",
        auth: OWNER_PUSH_AUTH,
        preferences: hiddenPreviewsPrefs,
      });
      expect(writeCount).toBe(3);

      // Reload from disk and verify preferences survived.
      const reloaded = new PushTokenStore(createLogger(), tokenPath, () => now, leaseMs);
      expect(reloaded.getActiveSubscriptions()).toEqual([
        {
          token: "ExponentPushToken[device-1]",
          expiresAt: hiddenPersistedNow + leaseMs,
          auth: OWNER_PUSH_AUTH,
          revision: expect.any(Number),
          preferences: hiddenPreviewsPrefs,
        },
      ]);

      // Renewing with older-app preferences that omit hidePreviews preserves stored hidePreviews: true.
      now += 1_000;
      const legacyRenewPrefs = {
        enabled: true,
        events: updatedPrefs.events,
        plugins: updatedPrefs.plugins,
      };
      reloaded.renewToken({
        token: "ExponentPushToken[device-1]",
        auth: OWNER_PUSH_AUTH,
        preferences: legacyRenewPrefs,
      });
      expect(reloaded.getActiveSubscriptions()[0]?.preferences?.hidePreviews).toBe(true);

      // Explicit hidePreviews: false overrides it back to false.
      now += 1_000;
      reloaded.renewToken({
        token: "ExponentPushToken[device-1]",
        auth: OWNER_PUSH_AUTH,
        preferences: {
          ...legacyRenewPrefs,
          hidePreviews: false,
        },
      });
      expect(reloaded.getActiveSubscriptions()[0]?.preferences?.hidePreviews).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("PushTokenStore ownership", () => {
  const LEASE_MS = 48 * 60 * 60 * 1000;
  const TOKEN = "ExponentPushToken[phone]";
  const BOB: PushSubscriptionAuth = {
    version: 1,
    accountId: "bob",
    sessionId: "bob-session",
    parentSessionId: null,
    credentialId: "bob-device",
    authMethod: "device_key",
    route: "relay",
    transport: "relay",
    permissionCeiling: ["workspace.read"],
    scope: { pathPrefixes: ["/work/b"] },
    sessionExpiresAt: "2026-08-11T00:00:00.000Z",
    sessionMetadata: { team: "blue" },
    passwordEpoch: null,
  };
  let home: string;
  let tokenPath: string;
  let now: number;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "paseo-push-token-auth-"));
    tokenPath = path.join(home, "push-tokens.json");
    now = Date.parse("2026-08-10T00:00:00.000Z");
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const openStore = (write?: (filePath: string, payload: string | Buffer) => void) =>
    new PushTokenStore(createLogger(), tokenPath, () => now, LEASE_MS, write);
  const writeSubscriptions = (...subscriptions: unknown[]) =>
    writeFileSync(tokenPath, JSON.stringify({ subscriptions }));

  test("remembers who registered a token across restarts", () => {
    openStore().renewToken({ token: TOKEN, auth: BOB });

    expect(openStore().getActiveSubscriptions()).toEqual([
      { token: TOKEN, auth: BOB, revision: expect.any(Number), expiresAt: now + LEASE_MS },
    ]);
  });

  test("stores a new login at once, though the lease was just extended", () => {
    const store = openStore();
    store.renewToken({ token: TOKEN, auth: OWNER_PUSH_AUTH });
    now += 1_000;
    store.renewToken({ token: TOKEN, auth: BOB });

    expect(openStore().getActiveSubscriptions()[0]?.auth).toEqual(BOB);
  });

  test("a token changing hands belongs to nobody when the change cannot be stored", () => {
    let diskFull = false;
    const store = openStore((filePath, payload) => {
      if (diskFull) throw new Error("disk full");
      writeFileSync(filePath, payload);
    });
    store.renewToken({ token: TOKEN, auth: OWNER_PUSH_AUTH });
    diskFull = true;

    expect(() => store.renewToken({ token: TOKEN, auth: BOB })).toThrow("disk full");
    expect(store.getActiveTokens()).toEqual([]);
  });

  test("a removed or narrowed login holds and is stored later when the file cannot be written", () => {
    let diskFull = false;
    const store = openStore((filePath, payload) => {
      if (diskFull) throw new Error("disk full");
      writeFileSync(filePath, payload);
    });
    store.renewToken({ token: "owner", auth: OWNER_PUSH_AUTH });
    store.renewToken({ token: "bob", auth: BOB });
    const narrowed = { ...BOB, scope: { workspaceIds: [] } };
    const isOwner = (auth: PushSubscriptionAuth | null) => auth?.accountId === "owner";
    const narrowBob = (auth: PushSubscriptionAuth) => (auth.accountId === "bob" ? narrowed : auth);
    const isNobody = () => false;
    diskFull = true;

    expect(() => store.revokeWhere(isOwner)).toThrow(PushChangeNotSavedError);
    expect(() => store.updateAuth(narrowBob)).toThrow(PushChangeNotSavedError);
    expect(store.getActiveSubscriptions()).toMatchObject([{ token: "bob", auth: narrowed }]);
    // Trying again does not succeed quietly, though there is nothing left to change.
    expect(() => store.revokeWhere(isNobody)).toThrow(PushChangeNotSavedError);

    diskFull = false;
    store.getActiveSubscriptions();
    expect(openStore().getActiveSubscriptions()).toMatchObject([{ token: "bob", auth: narrowed }]);
  });

  test("an older daemon can read the file, and what it writes back belongs to nobody", () => {
    openStore().renewToken({ token: TOKEN, auth: BOB });

    // Up to v0.22.4 a daemon read `token` and `expiresAt` and stored only the fields it knew.
    const { subscriptions } = JSON.parse(readFileSync(tokenPath, "utf8"));
    const { token, expiresAt } = subscriptions[0];
    expect({ token, expiresAt }).toEqual({ token: TOKEN, expiresAt: "2026-08-12T00:00:00.000Z" });
    writeSubscriptions({ token, expiresAt });

    expect(openStore().getActiveSubscriptions()).toEqual([
      { token: TOKEN, auth: null, revision: expect.any(Number), expiresAt: now + LEASE_MS },
    ]);
  });

  test("a subscription whose login is unreadable is dropped, and a field it does not know is ignored", () => {
    const expiresAt = "2026-08-12T00:00:00.000Z";
    writeSubscriptions(
      { token: "newer-version", expiresAt, auth: { ...BOB, version: 2 } },
      { token: "unknown-limit", expiresAt, auth: { ...BOB, scope: { hours: "9-17" } } },
      { token: "incomplete", expiresAt, auth: { version: 1, accountId: "bob" } },
      { token: "null", expiresAt, auth: null },
      { token: "extra-field", expiresAt, auth: { ...BOB, deviceName: "Pixel" } },
    );

    expect(openStore().getActiveSubscriptions()).toEqual([
      { token: "extra-field", auth: BOB, revision: expect.any(Number), expiresAt: now + LEASE_MS },
    ]);
  });
});
