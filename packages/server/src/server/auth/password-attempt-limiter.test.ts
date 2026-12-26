import { describe, expect, test } from "vitest";
import {
  normalizePasswordSourceIp,
  PasswordAttemptLimiter,
  passwordSourceKeyForIp,
} from "./password-attempt-limiter.js";

function createFakeClock(initialMs = 1_000) {
  let currentMs = initialMs;
  const delays: number[] = [];
  return {
    now: () => currentMs,
    advance: (ms: number) => {
      currentMs += ms;
    },
    delays,
    sleep: async (ms: number) => {
      delays.push(ms);
      currentMs += ms;
    },
  };
}

describe("PasswordAttemptLimiter", () => {
  test("bounds concurrency to maxConcurrent=2 and fails fast when queue exceeds maxQueued=16", async () => {
    const limiter = new PasswordAttemptLimiter({
      maxConcurrent: 2,
      maxQueued: 16,
      sleep: async () => undefined,
    });

    let active = 0;
    let maxObservedActive = 0;
    const resolvers: Array<() => void> = [];
    const waitOnGate = () =>
      new Promise<void>((resolve) => {
        resolvers.push(resolve);
      });
    const runAttempt = () =>
      limiter.run(async () => {
        active += 1;
        maxObservedActive = Math.max(maxObservedActive, active);
        await waitOnGate();
        active -= 1;
        return true;
      });

    const promises = Array.from({ length: 20 }, runAttempt);

    // Let first batch enter.
    await Promise.resolve();
    expect(maxObservedActive).toBe(2);

    // Drain all queued resolvers until everything settles.
    while (resolvers.length > 0) {
      const resolve = resolvers.shift()!;
      resolve();
      await Promise.resolve();
      await Promise.resolve();
    }

    const results = await Promise.all(promises);
    expect(maxObservedActive).toBe(2);
    const throttled = results.filter((r) => r.throttled);
    const succeeded = results.filter((r) => r.ok && !r.throttled);
    expect(throttled).toHaveLength(2);
    expect(succeeded).toHaveLength(18);
  });

  test("adds 0ms delay for failures 1-3, then applies incremental backoff capped at 5000ms", async () => {
    const clock = createFakeClock(10_000);
    const limiter = new PasswordAttemptLimiter({
      now: clock.now,
      sleep: clock.sleep,
    });

    // Failures 1, 2, 3, 4 run with 0ms wait before them; failure 4 schedules 500ms before attempt 5.
    for (let i = 0; i < 4; i++) {
      const res = await limiter.run(async () => false);
      expect(res).toEqual({ ok: false, throttled: false });
    }
    expect(clock.delays).toEqual([]);

    // Attempts 5, 6, 7, 8, 9, 10 see 500, 1000, 2000, 4000, 5000, 5000ms waits.
    for (let i = 0; i < 6; i++) {
      const res = await limiter.run(async () => false);
      expect(res).toEqual({ ok: false, throttled: false });
    }
    expect(clock.delays).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
  });

  test("resets failure streak immediately on a valid password", async () => {
    const clock = createFakeClock(10_000);
    const limiter = new PasswordAttemptLimiter({
      now: clock.now,
      sleep: clock.sleep,
    });

    for (let i = 0; i < 5; i++) {
      await limiter.run(async () => false);
    }
    expect(clock.delays).toEqual([500]);

    // Valid password waits for the pending slot, succeeds, and resets streak.
    const valid = await limiter.run(async () => true);
    expect(valid).toEqual({ ok: true, throttled: false });
    expect(clock.delays).toEqual([500, 1000]);

    // Subsequent 4 attempts have 0ms delay again.
    clock.delays.length = 0;
    for (let i = 0; i < 4; i++) {
      await limiter.run(async () => false);
    }
    expect(clock.delays).toEqual([]);
  });

  test("resets failure streak after resetWindowMs with no failures", async () => {
    const clock = createFakeClock(10_000);
    const limiter = new PasswordAttemptLimiter({
      now: clock.now,
      sleep: clock.sleep,
      resetWindowMs: 60_000,
    });

    for (let i = 0; i < 5; i++) {
      await limiter.run(async () => false);
    }
    clock.delays.length = 0;

    clock.advance(60_000);
    await limiter.run(async () => false);
    expect(clock.delays).toEqual([]);
  });

  test("does not hold bcrypt concurrency slots while sleeping for backoff", async () => {
    const clock = createFakeClock(10_000);
    let releaseSleep!: () => void;
    let sleepStarted!: () => void;
    const sleepEntered = new Promise<void>((resolve) => {
      sleepStarted = resolve;
    });
    const sleepGate = new Promise<void>((resolve) => {
      releaseSleep = resolve;
    });

    const limiter = new PasswordAttemptLimiter({
      maxConcurrent: 2,
      maxQueued: 0,
      now: clock.now,
      sleep: async (ms) => {
        clock.delays.push(ms);
        sleepStarted();
        await sleepGate;
        clock.advance(ms);
      },
    });

    // Source A accumulates 4 failures so attempt 5 enters 500ms backoff sleep.
    for (let i = 0; i < 4; i++) {
      await limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });
    }

    const sleepingA = limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });
    await sleepEntered;

    // While source A is sleeping, both concurrency slots must remain free for other sources.
    let active = 0;
    let maxActive = 0;
    let releaseVerify!: () => void;
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    let entered = 0;
    let bothEntered!: () => void;
    const allEntered = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });

    const runOther = (sourceKey: string) =>
      limiter.run(
        async () => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          entered += 1;
          if (entered === 2) bothEntered();
          await verifyGate;
          active -= 1;
          return true;
        },
        { sourceKey },
      );

    const b = runOther("ip:198.51.100.2");
    const c = runOther("ip:198.51.100.3");
    await allEntered;
    expect(maxActive).toBe(2);

    releaseVerify();
    expect(await Promise.all([b, c])).toEqual([
      { ok: true, throttled: false },
      { ok: true, throttled: false },
    ]);

    releaseSleep();
    expect(await sleepingA).toEqual({ ok: false, throttled: false });
  });

  test("isolates failure backoff per sourceKey and does not reset another source's streak", async () => {
    const clock = createFakeClock(10_000);
    const limiter = new PasswordAttemptLimiter({
      now: clock.now,
      sleep: clock.sleep,
    });

    for (let i = 0; i < 5; i++) {
      await limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });
    }
    expect(clock.delays).toEqual([500]);

    // Source B succeeds immediately with 0 delay and must NOT clear Source A's backoff.
    clock.delays.length = 0;
    expect(await limiter.run(async () => true, { sourceKey: "ip:198.51.100.2" })).toEqual({
      ok: true,
      throttled: false,
    });
    expect(clock.delays).toEqual([]);

    // Source A's next attempt still faces 1000ms backoff.
    expect(await limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" })).toEqual({
      ok: false,
      throttled: false,
    });
    expect(clock.delays).toEqual([1000]);
  });

  test("allows one sequential waiter per cooling bucket and fails fast on concurrent retries without stacking backoff", async () => {
    const clock = createFakeClock(10_000);
    let releaseSleep!: () => void;
    let sleepStarted!: () => void;
    const sleepEntered = new Promise<void>((resolve) => {
      sleepStarted = resolve;
    });
    const sleepGate = new Promise<void>((resolve) => {
      releaseSleep = resolve;
    });

    const limiter = new PasswordAttemptLimiter({
      now: clock.now,
      sleep: async (ms) => {
        clock.delays.push(ms);
        sleepStarted();
        await sleepGate;
        clock.advance(ms);
      },
    });

    for (let i = 0; i < 4; i++) {
      await limiter.run(async () => false, { sourceKey: "ip:198.51.100.9" });
    }

    const firstWaiter = limiter.run(async () => false, { sourceKey: "ip:198.51.100.9" });
    await sleepEntered;

    // Concurrent retries against the same cooling bucket fail fast without advancing backoff.
    let verifyCalls = 0;
    const failVerify = async () => {
      verifyCalls += 1;
      return false;
    };
    const concurrentRetries = await Promise.all(
      Array.from({ length: 5 }, () => limiter.run(failVerify, { sourceKey: "ip:198.51.100.9" })),
    );
    expect(verifyCalls).toBe(0);
    expect(concurrentRetries).toEqual(
      Array.from({ length: 5 }, () => ({ ok: false, throttled: true })),
    );

    releaseSleep();
    expect(await firstWaiter).toEqual({ ok: false, throttled: false });

    // Next sequential retry sees 1000ms (not stacked by the 5 rejected concurrent retries).
    clock.delays.length = 0;
    let releaseSecondSleep!: () => void;
    const secondWait = new Promise<void>((resolve) => {
      sleepStarted = resolve;
    });
    const secondGate = new Promise<void>((resolve) => {
      releaseSecondSleep = resolve;
    });
    const limiter2 = new PasswordAttemptLimiter({
      now: clock.now,
      sleep: async (ms) => {
        clock.delays.push(ms);
        sleepStarted();
        await secondGate;
        clock.advance(ms);
      },
    });
    for (let i = 0; i < 4; i++) {
      await limiter2.run(async () => false, { sourceKey: "ip:198.51.100.9" });
    }
    clock.delays.length = 0;
    const secondWaiter = limiter2.run(async () => false, { sourceKey: "ip:198.51.100.9" });
    await secondWait;
    expect(clock.delays).toEqual([500]);
    releaseSecondSleep();
    expect(await secondWaiter).toEqual({ ok: false, throttled: false });
  });

  test("fails fast queued burst retries from one source once that source enters backoff", async () => {
    const clock = createFakeClock(10_000);
    const limiter = new PasswordAttemptLimiter({
      maxConcurrent: 2,
      maxQueued: 16,
      freeFailures: 3,
      now: clock.now,
      sleep: clock.sleep,
    });

    const gates: Array<() => void> = [];
    let verifyCalls = 0;
    const gatedFail = async () => {
      verifyCalls += 1;
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      return false;
    };
    const attempts = Array.from({ length: 10 }, () =>
      limiter.run(gatedFail, { sourceKey: "ip:198.51.100.42" }),
    );

    await Promise.resolve();
    while (gates.length > 0) {
      const release = gates.shift()!;
      release();
      await Promise.resolve();
      await Promise.resolve();
    }

    const results = await Promise.all(attempts);
    // With maxConcurrent=2 and freeFailures=3, attempt 5 enters slot 2 before attempt 4 fails and
    // activates backoff; once backoff is active, the remaining 5 queued siblings fail fast.
    expect(verifyCalls).toBe(5);
    expect(results.filter((r) => !r.ok && !r.throttled)).toHaveLength(5);
    expect(results.filter((r) => r.throttled)).toHaveLength(5);
  });

  test("evicts least-recently-used source buckets when maxBuckets is exceeded", async () => {
    const clock = createFakeClock(10_000);
    const limiter = new PasswordAttemptLimiter({
      maxBuckets: 2,
      now: clock.now,
      sleep: clock.sleep,
    });

    // Build backoff on source A, then source B.
    for (let i = 0; i < 4; i++) {
      await limiter.run(async () => false, { sourceKey: "source-a" });
    }
    for (let i = 0; i < 4; i++) {
      await limiter.run(async () => false, { sourceKey: "source-b" });
    }
    // Touch source A so source B becomes the least-recently-used bucket.
    await limiter.run(async () => false, { sourceKey: "source-a" });
    expect(clock.delays).toEqual([500]);

    // Adding source C evicts source B (LRU) while retaining source A.
    for (let i = 0; i < 4; i++) {
      await limiter.run(async () => false, { sourceKey: "source-c" });
    }

    clock.delays.length = 0;
    // Source A is still tracked (1000ms backoff).
    await limiter.run(async () => false, { sourceKey: "source-a" });
    expect(clock.delays).toEqual([1000]);

    // Source B was evicted, so it starts fresh with 0ms delay.
    clock.delays.length = 0;
    await limiter.run(async () => false, { sourceKey: "source-b" });
    expect(clock.delays).toEqual([]);
  });

  test("normalizes IPv4-mapped IPv6 addresses to a consistent source key", () => {
    expect(normalizePasswordSourceIp("::ffff:127.0.0.1")).toBe("127.0.0.1");
    expect(normalizePasswordSourceIp("::FFFF:192.168.1.5")).toBe("192.168.1.5");
    expect(normalizePasswordSourceIp("  ::1  ")).toBe("::1");
    expect(normalizePasswordSourceIp("")).toBeUndefined();
    expect(passwordSourceKeyForIp("::ffff:127.0.0.1", "direct")).toBe("ip:127.0.0.1");
    expect(passwordSourceKeyForIp(undefined, "direct")).toBe("direct");
  });
});
