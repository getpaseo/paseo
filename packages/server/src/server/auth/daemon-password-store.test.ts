import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { compare } from "bcryptjs";
import { describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { hashDaemonPassword } from "../auth.js";
import { loadConfig } from "../config.js";
import { gate as createGate } from "../test-utils/gate.js";
import {
  createEnvironmentPasswordSeed,
  DaemonPasswordError,
  DaemonPasswordStore,
  resolveDaemonPasswordStore,
} from "./daemon-password-store.js";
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

  test("bypasses limiter on warm verified password without resetting wrong-password backoff and invalidates on change", async () => {
    let nowMs = 10_000;
    const delays: number[] = [];
    let compares = 0;
    const hash = hashDaemonPassword("correct-secret");
    const store = new DaemonPasswordStore({
      initialHash: hash,
      limiter: new PasswordAttemptLimiter({
        maxConcurrent: 1,
        maxQueued: 0,
        freeFailures: 1,
        baseBackoffMs: 500,
        now: () => nowMs,
        sleep: async (ms) => {
          delays.push(ms);
          nowMs += ms;
        },
      }),
      comparePassword: async (candidate, storedHash) => {
        compares += 1;
        return compare(candidate, storedHash);
      },
    });

    // Cold login warms the verified digest.
    expect(await store.verify("correct-secret", { sourceKey: "ip:1" })).toEqual({
      ok: true,
      throttled: false,
    });
    expect(compares).toBe(1);

    // Trigger backoff on ip:attacker.
    expect(await store.verify("wrong-1", { sourceKey: "ip:attacker" })).toEqual({
      ok: false,
      throttled: false,
    });
    expect(await store.verify("wrong-2", { sourceKey: "ip:attacker" })).toEqual({
      ok: false,
      throttled: false,
    });

    // Warm valid password even from the exact same sourceKey bypasses limiter and comparePassword,
    // and does NOT reset wrong-password backoff.
    expect(await store.verify("correct-secret", { sourceKey: "ip:attacker" })).toEqual({
      ok: true,
      throttled: false,
    });
    expect(compares).toBe(3);

    expect(await store.verify("wrong-3", { sourceKey: "ip:attacker" })).toEqual({
      ok: false,
      throttled: false,
    });
    expect(delays).toEqual([500]);

    // Changing password invalidates old digest and warms the new one immediately.
    await store.setPassword({
      password: "next-secret",
      currentPassword: "correct-secret",
      isLocalCredential: false,
    });
    const comparesAfterSet = compares;
    expect(await store.verify("next-secret", { sourceKey: "ip:1" })).toEqual({
      ok: true,
      throttled: false,
    });
    expect(compares).toBe(comparesAfterSet);
    expect(await store.verify("correct-secret", { sourceKey: "ip:1" })).toEqual({
      ok: false,
      throttled: false,
    });
    expect(compares).toBe(comparesAfterSet + 1);
  });

  test("preserves 72-byte bcrypt prefix behavior without overwriting verifiedDigest", async () => {
    const exact72 = "x".repeat(72);
    let compares = 0;
    const store = new DaemonPasswordStore({
      limiter: new PasswordAttemptLimiter({ sleep: async () => undefined }),
      comparePassword: async (candidate, storedHash) => {
        compares += 1;
        return compare(candidate, storedHash);
      },
    });

    await store.setPassword({ password: exact72, isLocalCredential: true });

    // Exact 72-byte password hits the warm fast path.
    expect(await store.verify(exact72)).toEqual({ ok: true, throttled: false });
    expect(compares).toBe(0);

    // 73-byte candidate sharing the 72-byte prefix misses verifiedDigest, falls through to bcrypt,
    // succeeds per bcrypt 72-byte truncation, and does not replace verifiedDigest.
    expect(await store.verify(`${exact72}A`)).toEqual({ ok: true, throttled: false });
    expect(compares).toBe(1);
    expect(await store.verify(`${exact72}B`)).toEqual({ ok: true, throttled: false });
    expect(compares).toBe(2);
    expect(await store.verify(exact72)).toEqual({ ok: true, throttled: false });
    expect(compares).toBe(2);
  });

  test("warms, fast-paths, and coalesces 128-byte PASEO_PASSWORD secrets", async () => {
    const longSecret = "a".repeat(128);
    const seed = createEnvironmentPasswordSeed(longSecret);
    expect(Object.keys(seed)).toEqual(["hash"]);

    // Boot-warmed env store runs 0 slow comparisons across a 30-request burst.
    let warmedCompares = 0;
    const warmStore = new DaemonPasswordStore({
      envSeed: seed,
      comparePassword: async (candidate, storedHash) => {
        warmedCompares += 1;
        return compare(candidate, storedHash);
      },
    });
    expect(warmStore.getStatus()).toEqual({ configured: true, managedByEnv: true });
    const warmBurst = await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        warmStore.verify(longSecret, { sourceKey: `ip:198.51.100.${i + 1}` }),
      ),
    );
    expect(warmBurst.every((r) => r.ok && !r.throttled)).toBe(true);
    expect(warmedCompares).toBe(0);

    // Cold store with the same 128-byte hash coalesces a 30-request burst into 1 compare and warms cache.
    let coldCompares = 0;
    const compareGate = createGate();
    const coldStore = new DaemonPasswordStore({
      initialHash: seed.hash,
      comparePassword: async (candidate, storedHash) => {
        coldCompares += 1;
        await compareGate.pass();
        return compare(candidate, storedHash);
      },
    });
    const coldBurstPromise = Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        coldStore.verify(longSecret, { sourceKey: `ip:203.0.113.${i + 1}` }),
      ),
    );
    await compareGate.entered;
    compareGate.release();
    const coldBurst = await coldBurstPromise;
    expect(coldBurst.every((r) => r.ok && !r.throttled)).toBe(true);
    expect(coldCompares).toBe(1);

    // Subsequent verification hits fast path.
    expect(await coldStore.verify(longSecret)).toEqual({ ok: true, throttled: false });
    expect(coldCompares).toBe(1);
  });

  test.each([
    { label: "1 shared IP", sourceKeyFor: () => "ip:198.51.100.2" },
    { label: "30 distinct source keys", sourceKeyFor: (i: number) => `ip:198.51.100.${i + 1}` },
  ])(
    "coalesces a 30-request cold burst while both bcrypt slots are held ($label)",
    async ({ sourceKeyFor }) => {
      const slot1 = createGate();
      const slot2 = createGate();
      let validCompares = 0;
      const hash = hashDaemonPassword("cold-burst-secret");
      const store = new DaemonPasswordStore({
        initialHash: hash,
        limiter: new PasswordAttemptLimiter({
          maxConcurrent: 2,
          maxQueued: 1,
          sleep: async () => undefined,
        }),
        comparePassword: async (candidate, storedHash) => {
          if (candidate === "wrong-holder-1") {
            await slot1.pass();
            return false;
          }
          if (candidate === "wrong-holder-2") {
            await slot2.pass();
            return false;
          }
          validCompares += 1;
          return compare(candidate, storedHash);
        },
      });

      const holder1 = store.verify("wrong-holder-1", { sourceKey: "ip:10.0.0.1" });
      const holder2 = store.verify("wrong-holder-2", { sourceKey: "ip:10.0.0.2" });
      await Promise.all([slot1.entered, slot2.entered]);

      // Queue 30 valid cold logins behind the 2 held slots (fills maxQueued=1 cleanly via coalescing).
      const burstPromise = Promise.all(
        Array.from({ length: 30 }, (_, i) =>
          store.verify("cold-burst-secret", { sourceKey: sourceKeyFor(i) }),
        ),
      );
      // Observably confirm the coalesced burst occupies the single queue slot before releasing holders.
      expect(await store.verify("probe-overflow", { sourceKey: "ip:10.0.0.99" })).toEqual({
        ok: false,
        throttled: true,
      });

      slot1.release();
      slot2.release();
      expect(await holder1).toEqual({ ok: false, throttled: false });
      expect(await holder2).toEqual({ ok: false, throttled: false });

      const burst = await burstPromise;
      expect(burst.every((r) => r.ok && !r.throttled)).toBe(true);
      expect(validCompares).toBe(1);
    },
  );

  test("reports too_many_attempts when setPassword verification is throttled and verifies outside mutationQueue", async () => {
    let nowMs = 10_000;
    const sleepGate = createGate();
    const store = new DaemonPasswordStore({
      initialHash: hashDaemonPassword("initial-secret"),
      limiter: new PasswordAttemptLimiter({
        freeFailures: 0,
        baseBackoffMs: 500,
        now: () => nowMs,
        sleep: async (ms) => {
          await sleepGate.pass();
          nowMs += ms;
        },
      }),
    });

    // Put session:a into backoff.
    await expect(
      store.setPassword({
        password: "new-a",
        currentPassword: "wrong",
        isLocalCredential: false,
        sourceKey: "session:a",
      }),
    ).rejects.toMatchObject({ code: "incorrect_password" });

    // Start sleeping backoff on session:a.
    const sleepingA = store.setPassword({
      password: "new-a",
      currentPassword: "wrong",
      isLocalCredential: false,
      sourceKey: "session:a",
    });
    await sleepGate.entered;

    // Concurrent retry on session:a fails fast with too_many_attempts.
    await expect(
      store.setPassword({
        password: "new-a",
        currentPassword: "wrong",
        isLocalCredential: false,
        sourceKey: "session:a",
      }),
    ).rejects.toMatchObject({
      code: "too_many_attempts",
      message: "Too many password attempts",
    });

    // Meanwhile session:b completes a password change immediately without being stalled behind session:a's sleep.
    await expect(
      store.setPassword({
        password: "changed-by-b",
        currentPassword: "initial-secret",
        isLocalCredential: false,
        sourceKey: "session:b",
      }),
    ).resolves.toEqual({ changed: true, passwordConfigured: true, action: "changed" });

    sleepGate.release();
    await expect(sleepingA).rejects.toMatchObject({ code: "incorrect_password" });
    expect(await store.verify("changed-by-b")).toEqual({ ok: true, throttled: false });
  });

  test("restarts verification outside mutationQueue when a remote setPassword was queued on an empty store", async () => {
    const hashGate = createGate();
    const compareGate = createGate();
    const store = new DaemonPasswordStore({
      hashPassword: async (password) => {
        if (password === "first-secret") {
          await hashGate.pass();
        }
        return hashDaemonPassword(password);
      },
      comparePassword: async (candidate, storedHash) => {
        if (candidate === "wrong-password") {
          await compareGate.pass();
          return false;
        }
        return compare(candidate, storedHash);
      },
    });

    const first = store.setPassword({ password: "first-secret", isLocalCredential: false });
    await hashGate.entered;

    // Second remote change arrives while store is empty; once first commits, it must verify outside mutationQueue.
    const second = store.setPassword({
      password: "second-secret",
      currentPassword: "wrong-password",
      isLocalCredential: false,
      sourceKey: "session:second",
    });
    hashGate.release();

    await expect(first).resolves.toEqual({
      changed: true,
      passwordConfigured: true,
      action: "set",
    });
    await compareGate.entered;

    // While second's slow compare is held, a third Owner's valid change finishes immediately without waiting for second.
    await expect(
      store.setPassword({
        password: "third-secret",
        currentPassword: "first-secret",
        isLocalCredential: false,
        sourceKey: "session:third",
      }),
    ).resolves.toEqual({ changed: true, passwordConfigured: true, action: "changed" });

    compareGate.release();
    await expect(second).rejects.toMatchObject({ code: "incorrect_password" });
    expect(await store.verify("third-secret")).toEqual({ ok: true, throttled: false });

    // A queued remote change carrying the matching password being set commits via the out-of-queue retry.
    const commitHashGate = createGate();
    const retryStore = new DaemonPasswordStore({
      hashPassword: async (password) => {
        if (password === "first-secret") {
          await commitHashGate.pass();
        }
        return hashDaemonPassword(password);
      },
    });
    const initialSet = retryStore.setPassword({
      password: "first-secret",
      isLocalCredential: false,
    });
    await commitHashGate.entered;
    const overlappingChange = retryStore.setPassword({
      password: "second-secret",
      currentPassword: "first-secret",
      isLocalCredential: false,
      sourceKey: "session:retry",
    });
    commitHashGate.release();

    await expect(initialSet).resolves.toEqual({
      changed: true,
      passwordConfigured: true,
      action: "set",
    });
    await expect(overlappingChange).resolves.toEqual({
      changed: true,
      passwordConfigured: true,
      action: "changed",
    });
    expect(await retryStore.verify("second-secret")).toEqual({ ok: true, throttled: false });
    expect(await retryStore.verify("first-secret")).toEqual({ ok: false, throttled: false });
  });

  test("keeps loadConfig() pure data so two DaemonPasswordStore instances from one config stay isolated", async () => {
    const root = await createTempDir("paseo-env-seed-", { cleanup: "manual" });
    try {
      const paseoHome = path.join(root, ".paseo");
      await mkdir(paseoHome, { recursive: true });
      await writeFile(path.join(paseoHome, "config.json"), JSON.stringify({ version: 1 }));

      const config = loadConfig(paseoHome, { env: { PASEO_PASSWORD: "env-shared-secret" } });
      expect(config.auth?.passwordStore).toBeUndefined();
      expect(config.auth?.envSeed).toBeDefined();
      expect(Object.keys(config.auth!.envSeed!)).toEqual(["hash"]);
      expect(config.auth?.managedByEnv).toBe(true);

      const gateA = createGate();
      let nowMs = 10_000;
      let comparesA = 0;
      let comparesB = 0;
      const storeA = new DaemonPasswordStore({
        envSeed: config.auth?.envSeed,
        limiter: new PasswordAttemptLimiter({
          freeFailures: 0,
          baseBackoffMs: 500,
          now: () => nowMs,
          sleep: async (ms) => {
            await gateA.pass();
            nowMs += ms;
          },
        }),
        comparePassword: async (c, h) => {
          comparesA += 1;
          return compare(c, h);
        },
      });
      const storeB = new DaemonPasswordStore({
        envSeed: config.auth?.envSeed,
        limiter: new PasswordAttemptLimiter({
          freeFailures: 0,
          baseBackoffMs: 500,
          now: () => nowMs,
        }),
        comparePassword: async (c, h) => {
          comparesB += 1;
          return compare(c, h);
        },
      });

      // Both instances are boot-warmed without running comparePassword.
      expect(await storeA.verify("env-shared-secret")).toEqual({ ok: true, throttled: false });
      expect(await storeB.verify("env-shared-secret")).toEqual({ ok: true, throttled: false });
      expect(comparesA).toBe(0);
      expect(comparesB).toBe(0);

      // Backing off a source on storeA does not affect storeB.
      await storeA.verify("wrong", { sourceKey: "ip:1" });
      const sleepingA = storeA.verify("wrong", { sourceKey: "ip:1" });
      await gateA.entered;

      expect(await storeB.verify("wrong", { sourceKey: "ip:1" })).toEqual({
        ok: false,
        throttled: false,
      });

      gateA.release();
      await sleepingA;

      // A shallow-copied seed through the shared factory still enforces the bcrypt hash and managedByEnv.
      const copiedStore = resolveDaemonPasswordStore(
        { envSeed: { ...config.auth!.envSeed! } },
        async () => undefined,
      );
      expect(copiedStore.getStatus()).toEqual({ configured: true, managedByEnv: true });
      expect(await copiedStore.verify("wrong")).toEqual({ ok: false, throttled: false });
      expect(await copiedStore.verify("env-shared-secret")).toEqual({ ok: true, throttled: false });
    } finally {
      await removeTempDir(root);
    }
  });
});
