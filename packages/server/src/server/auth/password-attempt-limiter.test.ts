import { describe, expect, test } from "vitest";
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
});
