import { describe, expect, test } from "vitest";
import { DaemonPasswordError, DaemonPasswordStore } from "./daemon-password-store.js";
import { PasswordAttemptLimiter } from "./password-attempt-limiter.js";
import { hashDaemonPassword } from "../auth.js";

describe("DaemonPasswordStore", () => {
  test("sets, changes, and removes password live and persists hash", async () => {
    const persisted: Array<string | null> = [];
    const store = new DaemonPasswordStore({
      persistHash: async (hash) => {
        persisted.push(hash);
      },
      limiter: new PasswordAttemptLimiter({ sleep: async () => undefined }),
    });

    expect(store.getPasswordHash()).toBeUndefined();
    expect(store.getStatus()).toEqual({ configured: false, managedByEnv: false });

    const setRes = await store.setPassword({
      password: "first-password",
      isLocalCredential: false,
    });
    expect(setRes).toEqual({
      passwordConfigured: true,
      previousConfigured: false,
      changed: true,
    });
    expect(store.getPasswordHash()).toBeTruthy();
    expect(persisted).toHaveLength(1);
    expect(await store.verify("first-password")).toEqual({ ok: true, throttled: false });
    expect(await store.verify("wrong-password")).toEqual({ ok: false, throttled: false });

    const changeRes = await store.setPassword({
      password: "second-password",
      currentPassword: "first-password",
      isLocalCredential: false,
    });
    expect(changeRes).toEqual({
      passwordConfigured: true,
      previousConfigured: true,
      changed: true,
    });
    expect(await store.verify("second-password")).toEqual({ ok: true, throttled: false });
    expect(await store.verify("first-password")).toEqual({ ok: false, throttled: false });

    const removeRes = await store.setPassword({
      password: null,
      currentPassword: "second-password",
      isLocalCredential: false,
    });
    expect(removeRes).toEqual({
      passwordConfigured: false,
      previousConfigured: true,
      changed: true,
    });
    expect(store.getPasswordHash()).toBeUndefined();
    expect(persisted.at(-1)).toBeNull();
  });

  test("validates empty and >72 UTF-8 byte passwords", async () => {
    const store = new DaemonPasswordStore();

    await expect(
      store.setPassword({ password: "", isLocalCredential: true }),
    ).rejects.toMatchObject({ code: "invalid_password" });

    // 72 ASCII bytes passes; 73 bytes fails.
    const exact72 = "a".repeat(72);
    await expect(
      store.setPassword({ password: exact72, isLocalCredential: true }),
    ).resolves.toMatchObject({ passwordConfigured: true });

    const bytes73 = "a".repeat(73);
    await expect(
      store.setPassword({ password: bytes73, isLocalCredential: true }),
    ).rejects.toMatchObject({ code: "invalid_password" });

    // 19 4-byte emoji = 76 UTF-8 bytes (< 72 JS UTF-16 length of 38, but > 72 UTF-8 bytes).
    const multiByteOver72 = "🔐".repeat(19);
    expect(multiByteOver72.length).toBeLessThan(72);
    await expect(
      store.setPassword({ password: multiByteOver72, isLocalCredential: true }),
    ).rejects.toMatchObject({ code: "invalid_password" });
  });

  test("rejects mutations with managed_by_env when PASEO_PASSWORD controls auth", async () => {
    const store = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("env-secret"),
      managedByEnv: true,
    });

    expect(store.getStatus()).toEqual({ configured: true, managedByEnv: true });
    await expect(
      store.setPassword({ password: "new-secret", isLocalCredential: true }),
    ).rejects.toThrow(DaemonPasswordError);
    await expect(
      store.setPassword({ password: "new-secret", isLocalCredential: true }),
    ).rejects.toMatchObject({ code: "managed_by_env" });
  });

  test("requires currentPassword on non-local sessions when configured, but allows local-credential recovery", async () => {
    const store = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("old-secret"),
      limiter: new PasswordAttemptLimiter({ sleep: async () => undefined }),
    });

    await expect(
      store.setPassword({ password: "new-secret", isLocalCredential: false }),
    ).rejects.toMatchObject({ code: "current_password_required" });

    await expect(
      store.setPassword({
        password: "new-secret",
        currentPassword: "wrong-secret",
        isLocalCredential: false,
      }),
    ).rejects.toMatchObject({ code: "incorrect_password" });

    // Local credential can recover without knowing current password.
    await expect(
      store.setPassword({ password: "recovered-secret", isLocalCredential: true }),
    ).resolves.toMatchObject({ passwordConfigured: true, previousConfigured: true, changed: true });

    expect(await store.verify("recovered-secret")).toEqual({ ok: true, throttled: false });

    // Local credential can also remove without knowing current password.
    await expect(
      store.setPassword({ password: null, isLocalCredential: true }),
    ).resolves.toMatchObject({
      passwordConfigured: false,
      previousConfigured: true,
      changed: true,
    });
  });

  test("applies persisted hash changes live on reloadFromPersisted unless managedByEnv", async () => {
    const events: Array<{ action: string; source: string }> = [];
    const store = new DaemonPasswordStore();
    store.onChange((event) => events.push({ action: event.action, source: event.source }));

    const hashA = hashDaemonPassword("from-disk-a");
    expect(store.reloadFromPersisted(hashA)).toEqual({
      changed: true,
      previousConfigured: false,
      configured: true,
    });
    expect(await store.verify("from-disk-a")).toEqual({ ok: true, throttled: false });
    expect(events).toEqual([{ action: "set", source: "reload" }]);

    // Identical hash is a no-op.
    expect(store.reloadFromPersisted(hashA)).toEqual({
      changed: false,
      previousConfigured: true,
      configured: true,
    });

    // Clearing hash removes live password.
    expect(store.reloadFromPersisted(undefined)).toEqual({
      changed: true,
      previousConfigured: true,
      configured: false,
    });
    expect(events).toEqual([
      { action: "set", source: "reload" },
      { action: "removed", source: "reload" },
    ]);

    // Env-managed store ignores disk reload.
    const envStore = new DaemonPasswordStore({
      initialHash: hashA,
      managedByEnv: true,
    });
    expect(envStore.reloadFromPersisted(undefined)).toEqual({
      changed: false,
      previousConfigured: true,
      configured: true,
    });
    expect(envStore.getPasswordHash()).toBe(hashA);
  });
});
