import { describe, expect, it, vi } from "vitest";
import { MAX_TIMER_DELAY_MS, scheduleLongTimeout } from "./long-timeout.js";

describe("scheduleLongTimeout", () => {
  it("fires at the exact 2^31 - 1 boundary in a single hop", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fired = vi.fn();
      scheduleLongTimeout(fired, MAX_TIMER_DELAY_MS);

      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS - 1);
      expect(fired).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(fired).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("chains multiple hops for delays beyond 2^31 - 1 ms without firing early", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const fired = vi.fn();
      const seventyFiveDaysMs = 75 * 24 * 60 * 60 * 1000;
      scheduleLongTimeout(fired, seventyFiveDaysMs);

      // Cross three full MAX_TIMER_DELAY_MS hops (~74.56 days).
      for (let hop = 0; hop < 3; hop += 1) {
        await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
        expect(fired).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(1);
      }

      const remaining = seventyFiveDaysMs - 3 * MAX_TIMER_DELAY_MS;
      await vi.advanceTimersByTimeAsync(remaining - 1);
      expect(fired).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(fired).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels cleanly before the first hop, mid-chain, and when called repeatedly", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const earlyCallback = vi.fn();
      const cancelEarly = scheduleLongTimeout(earlyCallback, MAX_TIMER_DELAY_MS + 5_000);
      expect(vi.getTimerCount()).toBe(1);
      cancelEarly();
      cancelEarly();
      expect(vi.getTimerCount()).toBe(0);

      const midChainCallback = vi.fn();
      const cancelMidChain = scheduleLongTimeout(midChainCallback, 30 * 24 * 60 * 60 * 1000);
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
      expect(midChainCallback).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      cancelMidChain();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60 * 1000);
      expect(earlyCallback).not.toHaveBeenCalled();
      expect(midChainCallback).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats Infinity as never firing and non-positive or NaN delays as immediate 0ms timers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const infiniteCallback = vi.fn();
      const cancelInfinite = scheduleLongTimeout(infiniteCallback, Number.POSITIVE_INFINITY);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(MAX_TIMER_DELAY_MS);
      expect(infiniteCallback).not.toHaveBeenCalled();
      cancelInfinite();

      for (const delay of [0, -10, Number.NaN, Number.NEGATIVE_INFINITY]) {
        const cb = vi.fn();
        scheduleLongTimeout(cb, delay);
        expect(vi.getTimerCount()).toBe(1);
        await vi.advanceTimersByTimeAsync(0);
        expect(cb).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("never passes a delay above MAX_TIMER_DELAY_MS to setTimeout across multi-hop waits", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const fired = vi.fn();
      const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
      scheduleLongTimeout(fired, thirtyDaysMs);

      await vi.advanceTimersByTimeAsync(thirtyDaysMs);
      expect(fired).toHaveBeenCalledTimes(1);

      const scheduledDelays = setTimeoutSpy.mock.calls.map(([, delay]) => delay);
      expect(scheduledDelays).toEqual([MAX_TIMER_DELAY_MS, thirtyDaysMs - MAX_TIMER_DELAY_MS]);
      for (const delay of scheduledDelays) {
        expect(delay).toBeGreaterThan(0);
        expect(delay).toBeLessThanOrEqual(MAX_TIMER_DELAY_MS);
      }
    } finally {
      setTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });
});
