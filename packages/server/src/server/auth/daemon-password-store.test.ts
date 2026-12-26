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

  test("rejects stale verify results when the password rotates during comparison without poisoning fast path", async () => {
    let releaseCompare!: () => void;
    let compareStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      compareStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseCompare = resolve;
    });

    const initialHash = hashDaemonPassword("old-secret");
    const newHash = hashDaemonPassword("new-secret");
    const store = new DaemonPasswordStore({
      initialHash,
      limiter: new PasswordAttemptLimiter({ sleep: async () => undefined }),
      comparePassword: async (candidate, hash) => {
        if (candidate === "old-secret" && hash === initialHash) {
          compareStarted();
          await gate;
          return true;
        }
        return candidate === "new-secret" && hash === newHash;
      },
    });

    const verifyPromise = store.verify("old-secret");
    await started;
    store.reloadFromPersisted(newHash);
    releaseCompare();

    expect(await verifyPromise).toEqual({ ok: false, throttled: false });
    // Stale comparison must not cache the old password; the rotated password must verify cleanly.
    expect(await store.verify("old-secret")).toEqual({ ok: false, throttled: false });
    expect(await store.verify("new-secret")).toEqual({ ok: true, throttled: false });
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

  test("warm verified-password fast path bypasses limiter and does not reset attacker backoff", async () => {
    const delays: number[] = [];
    let currentMs = 10_000;
    let comparisons = 0;
    const hash = hashDaemonPassword("correct-secret");
    const store = new DaemonPasswordStore({
      initialHash: hash,
      limiter: new PasswordAttemptLimiter({
        now: () => currentMs,
        sleep: async (ms) => {
          delays.push(ms);
          currentMs += ms;
        },
      }),
      comparePassword: async (candidate) => {
        comparisons += 1;
        return candidate === "correct-secret";
      },
    });

    // First valid verify runs comparePassword once and warms the RAM-only digest.
    expect(await store.verify("correct-secret")).toEqual({ ok: true, throttled: false });
    expect(comparisons).toBe(1);

    // Build backoff on an attacker source.
    for (let i = 0; i < 5; i++) {
      expect(await store.verify("wrong-secret", { sourceKey: "ip:198.51.100.5" })).toEqual({
        ok: false,
        throttled: false,
      });
    }
    expect(delays).toEqual([500]);

    // Subsequent valid verify from the SAME source hits the fast path: 0 comparePassword calls,
    // 0 limiter sleep, and does NOT reset the attacker's backoff streak.
    const comparisonsBefore = comparisons;
    delays.length = 0;
    expect(await store.verify("correct-secret", { sourceKey: "ip:198.51.100.5" })).toEqual({
      ok: true,
      throttled: false,
    });
    expect(comparisons).toBe(comparisonsBefore);
    expect(delays).toEqual([]);

    // Next wrong guess from the attacker still sees 1000ms backoff (not reset to 0).
    expect(await store.verify("wrong-secret", { sourceKey: "ip:198.51.100.5" })).toEqual({
      ok: false,
      throttled: false,
    });
    expect(delays).toEqual([1000]);
  });

  test("warms fast path from fromEnvironmentPassword and invalidates on setPassword, reloadFromPersisted, and removal", async () => {
    let comparisons = 0;
    const envStore = DaemonPasswordStore.fromEnvironmentPassword("env-secret", {
      comparePassword: async (candidate) => {
        comparisons += 1;
        return candidate === "env-secret";
      },
    });

    // Boot-warmed store verifies immediately with zero bcrypt comparisons.
    expect(envStore.getStatus()).toEqual({ configured: true, managedByEnv: true });
    expect(await envStore.verify("env-secret")).toEqual({ ok: true, throttled: false });
    expect(comparisons).toBe(0);

    // Mutable store invalidates digest on change, reload, and removal.
    let mutableComparisons = 0;
    const store = new DaemonPasswordStore({
      limiter: new PasswordAttemptLimiter({ sleep: async () => undefined }),
      comparePassword: async () => {
        mutableComparisons += 1;
        return false;
      },
    });

    await store.setPassword({ password: "password-one", isLocalCredential: true });
    expect(await store.verify("password-one")).toEqual({ ok: true, throttled: false });
    expect(mutableComparisons).toBe(0);

    await store.setPassword({ password: "password-two", isLocalCredential: true });
    expect(await store.verify("password-one")).toEqual({ ok: false, throttled: false });
    expect(mutableComparisons).toBe(1);
    expect(await store.verify("password-two")).toEqual({ ok: true, throttled: false });
    expect(mutableComparisons).toBe(1);

    // Reloading a new hash from disk clears the old cached digest.
    store.reloadFromPersisted(hashDaemonPassword("password-three"));
    expect(await store.verify("password-two")).toEqual({ ok: false, throttled: false });
    expect(mutableComparisons).toBe(2);

    // Removing the password clears the digest as well.
    await store.setPassword({
      password: null,
      isLocalCredential: true,
      ensureSignInWithoutPassword: () => true,
    });
    expect(await store.verify("anything")).toEqual({ ok: true, throttled: false });
  });

  test("falls through to comparePassword for candidates longer than 72 UTF-8 bytes", async () => {
    const exact72 = "a".repeat(72);
    const long73 = `${exact72}X`;
    let comparisons = 0;
    const store = DaemonPasswordStore.fromEnvironmentPassword(exact72, {
      comparePassword: async (candidate) => {
        comparisons += 1;
        return candidate.startsWith(exact72);
      },
    });

    // Exact 72-byte password uses fast path.
    expect(await store.verify(exact72)).toEqual({ ok: true, throttled: false });
    expect(comparisons).toBe(0);

    // 73-byte candidate must fall through to comparePassword to preserve bcrypt truncation semantics.
    expect(await store.verify(long73)).toEqual({ ok: true, throttled: false });
    expect(comparisons).toBe(1);
  });

  test("coalesces simultaneous cold-start verifications of the same password so a 30-device burst succeeds", async () => {
    let releaseCompare!: () => void;
    let compareStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      compareStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseCompare = resolve;
    });

    let comparisons = 0;
    const store = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("burst-secret"),
      comparePassword: async (candidate) => {
        comparisons += 1;
        compareStarted();
        await gate;
        return candidate === "burst-secret";
      },
    });

    const attempts = Array.from({ length: 30 }, (_, index) =>
      store.verify("burst-secret", { sourceKey: `ip:198.51.100.${index + 1}` }),
    );
    await started;
    releaseCompare();

    const results = await Promise.all(attempts);
    expect(comparisons).toBe(1);
    expect(results).toEqual(Array.from({ length: 30 }, () => ({ ok: true, throttled: false })));
  });

  test("reports too_many_attempts instead of incorrect_password when setPassword verification is throttled", async () => {
    let compareStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      compareStarted = resolve;
    });
    let releaseCompare!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCompare = resolve;
    });

    const store = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("secret"),
      limiter: new PasswordAttemptLimiter({ maxConcurrent: 1, maxQueued: 0 }),
      comparePassword: async () => {
        compareStarted();
        await gate;
        return false;
      },
    });

    // Explicitly wait until the single concurrency slot is held before calling setPassword.
    const holder = store.verify("wrong", { sourceKey: "other" });
    await started;

    try {
      await expect(
        store.setPassword({
          password: "next-secret",
          currentPassword: "secret",
          isLocalCredential: false,
          sourceKey: "session:sess-1",
        }),
      ).rejects.toMatchObject({ code: "too_many_attempts" });
    } finally {
      releaseCompare();
      await holder;
    }
  });

  test("one session's backoff sleep during setPassword does not block another owner's password change", async () => {
    let currentMs = 10_000;
    let releaseSleep!: () => void;
    let sleepStarted!: () => void;
    const sleepEntered = new Promise<void>((resolve) => {
      sleepStarted = resolve;
    });
    const sleepGate = new Promise<void>((resolve) => {
      releaseSleep = resolve;
    });

    const store = new DaemonPasswordStore({
      limiter: new PasswordAttemptLimiter({
        now: () => currentMs,
        sleep: async (ms) => {
          sleepStarted();
          await sleepGate;
          currentMs += ms;
        },
      }),
    });

    // Warm the store by setting an initial password.
    await store.setPassword({ password: "initial-password", isLocalCredential: true });

    // Session A triggers backoff with 4 wrong current-password attempts.
    for (let i = 0; i < 4; i++) {
      await expect(
        store.setPassword({
          password: "hijack",
          currentPassword: "wrong",
          isLocalCredential: false,
          sourceKey: "session:a",
        }),
      ).rejects.toMatchObject({ code: "incorrect_password" });
    }

    // Attempt 5 from Session A enters backoff sleep outside mutationQueue.
    const sleepingA = store.setPassword({
      password: "hijack",
      currentPassword: "wrong",
      isLocalCredential: false,
      sourceKey: "session:a",
    });
    await sleepEntered;

    // A concurrent retry from Session A fails fast instead of queuing behind its own sleep.
    await expect(
      store.setPassword({
        password: "hijack",
        currentPassword: "wrong",
        isLocalCredential: false,
        sourceKey: "session:a",
      }),
    ).rejects.toMatchObject({ code: "too_many_attempts" });

    // Meanwhile Session B with the right password changes the password immediately.
    await expect(
      store.setPassword({
        password: "rotated-password",
        currentPassword: "initial-password",
        isLocalCredential: false,
        sourceKey: "session:b",
      }),
    ).resolves.toEqual({ changed: true, passwordConfigured: true, action: "changed" });

    releaseSleep();
    await expect(sleepingA).rejects.toMatchObject({ code: "incorrect_password" });
    expect(await store.verify("rotated-password")).toEqual({ ok: true, throttled: false });
  });
});
