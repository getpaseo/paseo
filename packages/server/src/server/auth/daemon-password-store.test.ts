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
    expect(setRes).toEqual({ changed: true, passwordConfigured: true, action: "set" });
    expect(store.getPasswordHash()).toBeTruthy();
    expect(persisted).toHaveLength(1);
    expect(await store.verify("first-password")).toEqual({ ok: true, throttled: false });
    expect(await store.verify("wrong-password")).toEqual({ ok: false, throttled: false });

    const changeRes = await store.setPassword({
      password: "second-password",
      currentPassword: "first-password",
      isLocalCredential: false,
    });
    expect(changeRes).toEqual({ changed: true, passwordConfigured: true, action: "changed" });
    expect(await store.verify("second-password")).toEqual({ ok: true, throttled: false });
    expect(await store.verify("first-password")).toEqual({ ok: false, throttled: false });

    const removeRes = await store.setPassword({
      password: null,
      currentPassword: "second-password",
      isLocalCredential: false,
      ensureSignInWithoutPassword: () => true,
    });
    expect(removeRes).toEqual({ changed: true, passwordConfigured: false, action: "removed" });
    expect(store.getPasswordHash()).toBeUndefined();
    expect(persisted.at(-1)).toBeNull();
  });

  test("signs nobody in when the password changes while a removal is waiting", async () => {
    // A config reload takes no turn, so it can land right after the current password is checked.
    class ReloadedAfterCheck extends DaemonPasswordStore {
      override async verify(candidate: string) {
        const result = await super.verify(candidate);
        this.reloadFromPersisted(hashDaemonPassword("next-password"));
        return result;
      }
    }
    const store = new ReloadedAfterCheck({ initialHash: hashDaemonPassword("first-password") });
    let askedToSignIn = false;

    const removal = store.setPassword({
      password: null,
      currentPassword: "first-password",
      isLocalCredential: false,
      ensureSignInWithoutPassword: () => {
        askedToSignIn = true;
        return true;
      },
    });

    await expect(removal).rejects.toMatchObject({ code: "incorrect_password" });
    expect(askedToSignIn).toBe(false);
    expect(store.getStatus().configured).toBe(true);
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
    ).resolves.toEqual({ changed: true, passwordConfigured: true, action: "changed" });

    expect(await store.verify("recovered-secret")).toEqual({ ok: true, throttled: false });

    // Local credential can also remove without knowing current password.
    await expect(
      store.setPassword({
        password: null,
        isLocalCredential: true,
        ensureSignInWithoutPassword: () => true,
      }),
    ).resolves.toEqual({ changed: true, passwordConfigured: false, action: "removed" });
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

  test("rejects stale verify results when the password rotates during comparison", async () => {
    let releaseCompare!: () => void;
    let compareStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      compareStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseCompare = resolve;
    });

    const initialHash = hashDaemonPassword("old-secret");
    const store = new DaemonPasswordStore({
      initialHash,
      comparePassword: async (candidate, hash) => {
        if (candidate === "old-secret" && hash === initialHash) {
          compareStarted();
          await gate;
          return true;
        }
        return false;
      },
    });

    const verifyPromise = store.verify("old-secret");
    await started;
    store.reloadFromPersisted(hashDaemonPassword("new-secret"));
    releaseCompare();

    expect(await verifyPromise).toEqual({ ok: false, throttled: false });
  });

  test("rejects an in-flight setPassword mutation if reloadFromPersisted rotates the password first", async () => {
    let releaseHash!: () => void;
    let hashStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      hashStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseHash = resolve;
    });

    const persisted: Array<string | null> = [];
    const initialHash = hashDaemonPassword("old-secret");
    const recoveryHash = hashDaemonPassword("recovery-secret");
    const store = new DaemonPasswordStore({
      initialHash,
      persistHash: async (hash) => {
        persisted.push(hash);
      },
      hashPassword: async (password) => {
        hashStarted();
        await gate;
        return hashDaemonPassword(password);
      },
    });

    const mutationPromise = store.setPassword({
      password: "stale-remote-password",
      currentPassword: "old-secret",
      isLocalCredential: false,
    });
    await started;

    // Local recovery reloads a new password from disk before the remote mutation finishes hashing.
    store.reloadFromPersisted(recoveryHash);
    releaseHash();

    await expect(mutationPromise).rejects.toMatchObject({ code: "incorrect_password" });
    expect(persisted).toEqual([]);
    expect(store.getPasswordHash()).toBe(recoveryHash);
  });
});
