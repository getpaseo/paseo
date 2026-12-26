import { describe, expect, test } from "vitest";
import { hashDaemonPassword } from "../auth.js";
import { gate } from "../test-utils/gate.js";
import { DaemonPasswordError, DaemonPasswordStore } from "./daemon-password-store.js";
import { PasswordAttemptLimiter } from "./password-attempt-limiter.js";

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
    const compareGate = gate(1);
    const initialHash = hashDaemonPassword("old-secret");
    const newHash = hashDaemonPassword("new-secret");
    const store = new DaemonPasswordStore({
      initialHash,
      limiter: new PasswordAttemptLimiter({ sleep: async () => undefined }),
      comparePassword: async (candidate, hash) => {
        if (candidate === "old-secret" && hash === initialHash) {
          await compareGate.pass();
          return true;
        }
        return candidate === "new-secret" && hash === newHash;
      },
    });

    const verifyPromise = store.verify("old-secret");
    try {
      await compareGate.entered;
      store.reloadFromPersisted(newHash);
    } finally {
      compareGate.release();
    }

    expect(await verifyPromise).toEqual({ ok: false, throttled: false });
    // Stale comparison must not cache the old password; the rotated password must verify cleanly.
    expect(await store.verify("old-secret")).toEqual({ ok: false, throttled: false });
    expect(await store.verify("new-secret")).toEqual({ ok: true, throttled: false });
  });

  test("rejects an in-flight setPassword mutation if reloadFromPersisted rotates the password first", async () => {
    const hashGate = gate(1);
    const persisted: Array<string | null> = [];
    const initialHash = hashDaemonPassword("old-secret");
    const recoveryHash = hashDaemonPassword("recovery-secret");
    const store = new DaemonPasswordStore({
      initialHash,
      persistHash: async (hash) => {
        persisted.push(hash);
      },
      hashPassword: async (password) => {
        await hashGate.pass();
        return hashDaemonPassword(password);
      },
    });

    const mutationPromise = store.setPassword({
      password: "stale-remote-password",
      currentPassword: "old-secret",
      isLocalCredential: false,
    });
    try {
      await hashGate.entered;
      // Local recovery reloads a new password from disk before the remote mutation finishes hashing.
      store.reloadFromPersisted(recoveryHash);
    } finally {
      hashGate.release();
    }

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

  test("coalesces simultaneous cold-start verifications of the same password even while both slots are busy", async () => {
    const busySlots = gate(2);
    const validGate = gate(1);
    let validComparisons = 0;
    const store = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("burst-secret"),
      comparePassword: async (candidate) => {
        if (candidate !== "burst-secret") {
          await busySlots.pass();
          return false;
        }
        validComparisons += 1;
        await validGate.pass();
        return true;
      },
    });

    // Occupy both bcrypt concurrency slots with two distinct wrong passwords from IP A.
    const wrongA1 = store.verify("wrong-1", { sourceKey: "ip:198.51.100.1" });
    const wrongA2 = store.verify("wrong-2", { sourceKey: "ip:198.51.100.1" });
    let burst!: Promise<Array<{ ok: boolean; throttled: boolean }>>;
    try {
      await busySlots.entered;

      // Submit 30 identical valid logins from IP B while both slots are held.
      burst = Promise.all(
        Array.from({ length: 30 }, () =>
          store.verify("burst-secret", { sourceKey: "ip:198.51.100.2" }),
        ),
      );

      busySlots.release();
      await validGate.entered;
      validGate.release();

      const results = await burst;
      expect(validComparisons).toBe(1);
      expect(results).toEqual(Array.from({ length: 30 }, () => ({ ok: true, throttled: false })));
    } finally {
      busySlots.release();
      validGate.release();
      await Promise.allSettled([wrongA1, wrongA2, burst]);
    }
  });

  test("does not propagate one IP's dropped queued verification to another IP waiting on the same cold password", async () => {
    const busySlots = gate(2);
    const store = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("shared-secret"),
      comparePassword: async (candidate) => {
        if (candidate === "wrong-1" || candidate === "wrong-2") {
          await busySlots.pass();
          return false;
        }
        return candidate === "shared-secret";
      },
    });

    // IP A submits 5 wrong passwords + the valid password before either active slot finishes.
    const wrongA = Array.from({ length: 5 }, (_, i) =>
      store.verify(`wrong-${i + 1}`, { sourceKey: "ip:198.51.100.1" }),
    );
    const validA = store.verify("shared-secret", { sourceKey: "ip:198.51.100.1" });
    let validB!: Promise<{ ok: boolean; throttled: boolean }>;

    try {
      await busySlots.entered;
      // IP B submits the same valid password while IP A's queued valid request is the leader.
      validB = store.verify("shared-secret", { sourceKey: "ip:198.51.100.2" });
    } finally {
      busySlots.release();
    }

    await Promise.all(wrongA);
    // IP A entered backoff after 4 failures so its queued valid request is dropped,
    // while IP B proceeds under its own source and succeeds.
    expect(await validA).toEqual({ ok: false, throttled: true });
    expect(await validB).toEqual({ ok: true, throttled: false });
  });

  test("reports too_many_attempts instead of incorrect_password when setPassword verification is throttled", async () => {
    const slotGate = gate(1);
    const store = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("secret"),
      limiter: new PasswordAttemptLimiter({ maxConcurrent: 1, maxQueued: 0 }),
      comparePassword: async () => {
        await slotGate.pass();
        return false;
      },
    });

    // Explicitly wait until the single concurrency slot is held before calling setPassword.
    const holder = store.verify("wrong", { sourceKey: "other" });
    try {
      await slotGate.entered;
      await expect(
        store.setPassword({
          password: "next-secret",
          currentPassword: "secret",
          isLocalCredential: false,
          sourceKey: "session:sess-1",
        }),
      ).rejects.toMatchObject({ code: "too_many_attempts" });
    } finally {
      slotGate.release();
      await holder;
    }
  });

  test("one session's backoff sleep during setPassword does not block another owner's password change", async () => {
    let currentMs = 10_000;
    const sleepGate = gate(1);
    const store = new DaemonPasswordStore({
      limiter: new PasswordAttemptLimiter({
        now: () => currentMs,
        sleep: async (ms) => {
          await sleepGate.pass();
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
    try {
      await sleepGate.entered;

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
    } finally {
      sleepGate.release();
    }

    await expect(sleepingA).rejects.toMatchObject({ code: "incorrect_password" });
    expect(await store.verify("rotated-password")).toEqual({ ok: true, throttled: false });
  });
});
