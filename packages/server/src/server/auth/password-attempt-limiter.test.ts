import { describe, expect, test } from "vitest";
import { gate } from "../test-utils/gate.js";
import { PasswordAttemptLimiter } from "./password-attempt-limiter.js";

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
    const runAttempt = (_: unknown, index: number) =>
      limiter.run(
        async () => {
          active += 1;
          maxObservedActive = Math.max(maxObservedActive, active);
          await waitOnGate();
          active -= 1;
          return true;
        },
        { sourceKey: `ip:198.51.100.${index + 1}` },
      );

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

  test("sleeps outside concurrency slots so one source backing off never blocks another source", async () => {
    let nowMs = 10_000;
    const sleepGate = gate();
    let sleepCalls = 0;
    const limiter = new PasswordAttemptLimiter({
      maxConcurrent: 1,
      maxQueued: 0,
      freeFailures: 1,
      baseBackoffMs: 500,
      now: () => nowMs,
      sleep: async (ms) => {
        sleepCalls += 1;
        await sleepGate.pass();
        nowMs += ms;
      },
    });

    await limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });
    await limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });

    // Source A's next attempt sleeps outside the single concurrency slot.
    const sleepingA = limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });
    await sleepGate.entered;
    expect(sleepCalls).toBe(1);

    // Source B runs immediately and succeeds without waiting for source A's sleep.
    expect(await limiter.run(async () => true, { sourceKey: "ip:198.51.100.2" })).toEqual({
      ok: true,
      throttled: false,
    });

    sleepGate.release();
    expect(await sleepingA).toEqual({ ok: false, throttled: false });
  });

  test("isolates failure streaks across sources and fails fast on concurrent retries while cooling", async () => {
    let nowMs = 10_000;
    const delays: number[] = [];
    let activeSleepGate: ReturnType<typeof gate> | null = null;
    const limiter = new PasswordAttemptLimiter({
      freeFailures: 1,
      baseBackoffMs: 500,
      maxBackoffMs: 2_000,
      now: () => nowMs,
      sleep: async (ms) => {
        delays.push(ms);
        if (activeSleepGate) await activeSleepGate.pass();
        nowMs += ms;
      },
    });

    await limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });
    await limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });

    activeSleepGate = gate();
    const waiterA = limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" });
    await activeSleepGate.entered;

    const failAttempt = async () => false;
    const concurrentA = await Promise.all(
      Array.from({ length: 3 }, () => limiter.run(failAttempt, { sourceKey: "ip:198.51.100.1" })),
    );
    expect(concurrentA).toEqual([
      { ok: false, throttled: true },
      { ok: false, throttled: true },
      { ok: false, throttled: true },
    ]);

    // Source B succeeding must NOT clear source A's backoff.
    expect(await limiter.run(async () => true, { sourceKey: "ip:198.51.100.2" })).toEqual({
      ok: true,
      throttled: false,
    });

    activeSleepGate.release();
    expect(await waiterA).toEqual({ ok: false, throttled: false });

    // Sequential retry on source A sees the next backoff step (1000ms), not stacked delays.
    activeSleepGate = null;
    expect(await limiter.run(async () => false, { sourceKey: "ip:198.51.100.1" })).toEqual({
      ok: false,
      throttled: false,
    });
    expect(delays).toEqual([500, 1_000]);
  });

  test("caps pending comparisons per source so one source cannot fill the queue before another source's first login", async () => {
    const slot1 = gate();
    const slot2 = gate();
    const limiter = new PasswordAttemptLimiter({
      maxConcurrent: 2,
      maxQueued: 16,
      sleep: async () => undefined,
    });

    // Source A sends 20 distinct wrong candidates before any comparison finishes.
    const holder1 = limiter.run(
      async () => {
        await slot1.pass();
        return false;
      },
      { sourceKey: "ip:attacker", coalesceKey: "wrong-0" },
    );
    const holder2 = limiter.run(
      async () => {
        await slot2.pass();
        return false;
      },
      { sourceKey: "ip:attacker", coalesceKey: "wrong-1" },
    );
    await Promise.all([slot1.entered, slot2.entered]);

    const fail = async () => false;
    const extraFromAttacker = await Promise.all(
      Array.from({ length: 18 }, (_, i) =>
        limiter.run(fail, {
          sourceKey: "ip:attacker",
          coalesceKey: `wrong-${i + 2}`,
        }),
      ),
    );
    expect(extraFromAttacker.every((r) => !r.ok && r.throttled)).toBe(true);

    // Another source's first valid login queues cleanly and succeeds once a slot frees up.
    const validFromOtherIp = limiter.run(async () => true, {
      sourceKey: "ip:legit",
      coalesceKey: "right",
    });
    slot1.release();
    slot2.release();

    expect(await holder1).toEqual({ ok: false, throttled: false });
    expect(await holder2).toEqual({ ok: false, throttled: false });
    expect(await validFromOtherIp).toEqual({ ok: true, throttled: false });
  });

  test("evicts least-recently-used source buckets when maxBuckets is exceeded", async () => {
    const clock = createFakeClock(10_000);
    const limiter = new PasswordAttemptLimiter({
      maxBuckets: 2,
      freeFailures: 0,
      baseBackoffMs: 500,
      now: clock.now,
      sleep: clock.sleep,
    });

    await limiter.run(async () => false, { sourceKey: "ip:1" });
    await limiter.run(async () => false, { sourceKey: "ip:2" });
    await limiter.run(async () => false, { sourceKey: "ip:1" });
    expect(clock.delays).toEqual([500]);

    // Insert C -> evicts B, keeps A and C.
    await limiter.run(async () => false, { sourceKey: "ip:3" });

    clock.delays.length = 0;
    await limiter.run(async () => false, { sourceKey: "ip:1" });
    expect(clock.delays).toEqual([1_000]);

    // Fail B twice: a fresh evicted bucket starts backoff at 500ms, whereas a retained bucket would advance to 1000ms.
    clock.delays.length = 0;
    await limiter.run(async () => false, { sourceKey: "ip:2" });
    await limiter.run(async () => false, { sourceKey: "ip:2" });
    expect(clock.delays).toEqual([500]);
  });

  test("aborts stale callers waking from backoff sleep after reset() without clobbering fresh coalescing", async () => {
    let nowMs = 10_000;
    const sleepGate = gate();
    const verifyGate = gate();
    let verifyCalls = 0;
    const limiter = new PasswordAttemptLimiter({
      maxConcurrent: 1,
      maxQueued: 0,
      freeFailures: 0,
      baseBackoffMs: 500,
      now: () => nowMs,
      sleep: async (ms) => {
        await sleepGate.pass();
        nowMs += ms;
      },
    });

    await limiter.run(async () => false, { sourceKey: "ip:a" });
    const staleAttempt = limiter.run(
      async () => {
        verifyCalls += 1;
        return true;
      },
      { sourceKey: "ip:a", coalesceKey: "same-key" },
    );
    await sleepGate.entered;
    limiter.reset();

    const fresh1 = limiter.run(
      async () => {
        verifyCalls += 1;
        await verifyGate.pass();
        return true;
      },
      { sourceKey: "ip:b", coalesceKey: "same-key" },
    );
    await verifyGate.entered;

    sleepGate.release();
    expect(await staleAttempt).toEqual({ ok: false, throttled: false });

    const fresh2 = limiter.run(
      async () => {
        verifyCalls += 1;
        return true;
      },
      { sourceKey: "ip:c", coalesceKey: "same-key" },
    );
    // Observably confirm fresh2 registered before releasing verifyGate (unrelated probe overflows maxQueued=0).
    expect(
      await limiter.run(async () => true, { sourceKey: "ip:probe", coalesceKey: "other-key" }),
    ).toEqual({ ok: false, throttled: true });

    verifyGate.release();
    expect(await Promise.all([fresh1, fresh2])).toEqual([
      { ok: true, throttled: false },
      { ok: true, throttled: false },
    ]);
    expect(verifyCalls).toBe(1);
  });

  test("re-checks follower backoff at slot acquisition while preserving queue position for eligible waiters", async () => {
    const clock = createFakeClock(10_000);
    const slotGate = gate();
    const order: string[] = [];
    const limiter = new PasswordAttemptLimiter({
      maxConcurrent: 1,
      maxQueued: 2,
      freeFailures: 0,
      baseBackoffMs: 500,
      now: clock.now,
      sleep: clock.sleep,
    });

    const holder = limiter.run(
      async () => {
        order.push("holder");
        await slotGate.pass();
        return false;
      },
      { sourceKey: "ip:a", coalesceKey: "wrong-a" },
    );
    await slotGate.entered;

    let targetCompares = 0;
    const reqA = limiter.run(
      async () => {
        targetCompares += 1;
        order.push("target");
        return true;
      },
      { sourceKey: "ip:a", coalesceKey: "target" },
    );
    const reqB = limiter.run(
      async () => {
        targetCompares += 1;
        order.push("target-b");
        return true;
      },
      { sourceKey: "ip:b", coalesceKey: "target" },
    );
    const reqC = limiter.run(
      async () => {
        order.push("other-c");
        return true;
      },
      { sourceKey: "ip:c", coalesceKey: "other" },
    );
    // Observably confirm both queued entries ("target" and "other") filled maxQueued=2 before releasing slot.
    expect(
      await limiter.run(async () => true, { sourceKey: "ip:probe", coalesceKey: "probe" }),
    ).toEqual({ ok: false, throttled: true });

    slotGate.release();
    expect(await holder).toEqual({ ok: false, throttled: false });
    expect(await reqA).toEqual({ ok: false, throttled: true });
    expect(await reqB).toEqual({ ok: true, throttled: false });
    expect(await reqC).toEqual({ ok: true, throttled: false });
    expect(targetCompares).toBe(1);
    expect(order).toEqual(["holder", "target", "other-c"]);

    // Reverse order: IP B creates queued work first, IP A joins as follower and enters backoff.
    const reverseLimiter = new PasswordAttemptLimiter({
      maxConcurrent: 1,
      maxQueued: 1,
      freeFailures: 0,
      baseBackoffMs: 500,
      now: clock.now,
      sleep: clock.sleep,
    });
    const slotGate2 = gate();
    const holder2 = reverseLimiter.run(
      async () => {
        await slotGate2.pass();
        return false;
      },
      { sourceKey: "ip:a", coalesceKey: "wrong-a2" },
    );
    await slotGate2.entered;
    const firstB = reverseLimiter.run(async () => false, {
      sourceKey: "ip:b",
      coalesceKey: "target-2",
    });
    const followerA = reverseLimiter.run(async () => false, {
      sourceKey: "ip:a",
      coalesceKey: "target-2",
    });
    expect(
      await reverseLimiter.run(async () => true, { sourceKey: "ip:probe", coalesceKey: "probe" }),
    ).toEqual({ ok: false, throttled: true });

    slotGate2.release();
    expect(await Promise.all([holder2, firstB, followerA])).toEqual([
      { ok: false, throttled: false },
      { ok: false, throttled: false },
      { ok: false, throttled: true },
    ]);
  });

  test("skips verify() when all queued waiters enter backoff and propagates thrown errors cleanly", async () => {
    const clock = createFakeClock(10_000);
    const slotGate = gate();
    const limiter = new PasswordAttemptLimiter({
      maxConcurrent: 1,
      maxQueued: 1,
      freeFailures: 0,
      baseBackoffMs: 500,
      now: clock.now,
      sleep: clock.sleep,
    });

    const holder = limiter.run(
      async () => {
        await slotGate.pass();
        return false;
      },
      { sourceKey: "ip:a", coalesceKey: "wrong-1" },
    );
    await slotGate.entered;

    let skippedCalls = 0;
    const queuedA = limiter.run(
      async () => {
        skippedCalls += 1;
        return false;
      },
      { sourceKey: "ip:a", coalesceKey: "wrong-2" },
    );
    expect(
      await limiter.run(async () => true, { sourceKey: "ip:probe", coalesceKey: "probe" }),
    ).toEqual({ ok: false, throttled: true });

    slotGate.release();
    expect(await Promise.all([holder, queuedA])).toEqual([
      { ok: false, throttled: false },
      { ok: false, throttled: true },
    ]);
    expect(skippedCalls).toBe(0);

    // Thrown errors reject every coalesced waiter and release both the slot and coalesce entry.
    const errorLimiter = new PasswordAttemptLimiter({
      maxConcurrent: 1,
      maxQueued: 0,
      sleep: async () => undefined,
    });
    const boomGate = gate();
    const first = errorLimiter.run(
      async () => {
        await boomGate.pass();
        throw new Error("compare exploded");
      },
      { sourceKey: "ip:a", coalesceKey: "boom" },
    );
    await boomGate.entered;
    const follower = errorLimiter.run(async () => true, {
      sourceKey: "ip:b",
      coalesceKey: "boom",
    });
    expect(
      await errorLimiter.run(async () => true, { sourceKey: "ip:probe", coalesceKey: "other" }),
    ).toEqual({ ok: false, throttled: true });

    boomGate.release();
    await expect(first).rejects.toThrow("compare exploded");
    await expect(follower).rejects.toThrow("compare exploded");
    expect(
      await errorLimiter.run(async () => true, { sourceKey: "ip:c", coalesceKey: "boom" }),
    ).toEqual({ ok: true, throttled: false });
  });
});
