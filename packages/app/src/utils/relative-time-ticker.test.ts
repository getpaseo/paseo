import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activeRelativeTimeTickerCount,
  subscribeToRelativeTimeTick,
  type TickResolution,
} from "./relative-time-ticker";

const MINUTE = 60_000;

describe("subscribeToRelativeTimeTick", () => {
  const cleanups: Array<() => void> = [];

  function subscribe(resolution: TickResolution, listener: () => void): () => void {
    const unsubscribe = subscribeToRelativeTimeTick(resolution, listener);
    cleanups.push(unsubscribe);
    return unsubscribe;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    // Align the clock so the first tick lands a whole period later, not part-way through one.
    vi.setSystemTime(new Date("2026-07-16T12:00:00.000Z"));
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    vi.useRealTimers();
  });

  it("runs no timer until something subscribes", () => {
    expect(activeRelativeTimeTickerCount()).toBe(0);
  });

  it("ticks a subscriber at its tier's period", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeToRelativeTimeTick("minute", listener);

    vi.advanceTimersByTime(MINUTE);
    expect(listener).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(MINUTE);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it("shares one timer across every subscriber at the same tier", () => {
    const first = vi.fn();
    const second = vi.fn();
    const unsubFirst = subscribeToRelativeTimeTick("minute", first);
    const unsubSecond = subscribeToRelativeTimeTick("minute", second);

    // Fifty rows must not mean fifty timers; the tier count is what proves it.
    expect(activeRelativeTimeTickerCount()).toBe(1);

    vi.advanceTimersByTime(MINUTE);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);

    unsubFirst();
    unsubSecond();
  });

  it("stops the timer when the last subscriber leaves", () => {
    const unsubFirst = subscribeToRelativeTimeTick("minute", vi.fn());
    const unsubSecond = subscribeToRelativeTimeTick("minute", vi.fn());

    unsubFirst();
    expect(activeRelativeTimeTickerCount()).toBe(1);

    unsubSecond();
    expect(activeRelativeTimeTickerCount()).toBe(0);
  });

  it("runs tiers independently", () => {
    const minute = vi.fn();
    const hour = vi.fn();
    const unsubMinute = subscribeToRelativeTimeTick("minute", minute);
    const unsubHour = subscribeToRelativeTimeTick("hour", hour);

    expect(activeRelativeTimeTickerCount()).toBe(2);

    vi.advanceTimersByTime(MINUTE);
    expect(minute).toHaveBeenCalledTimes(1);
    expect(hour).not.toHaveBeenCalled();

    vi.advanceTimersByTime(30 * MINUTE);
    expect(hour).toHaveBeenCalledTimes(1);

    unsubMinute();
    unsubHour();
    expect(activeRelativeTimeTickerCount()).toBe(0);
  });

  it("leaves no timer when the only listener unsubscribes on the first tick", () => {
    let unsubscribe = () => {};
    unsubscribe = subscribe("minute", () => unsubscribe());

    vi.advanceTimersByTime(MINUTE);

    expect(activeRelativeTimeTickerCount()).toBe(0);
  });

  it("does not leak a second timer when the last listener is replaced during the first tick", () => {
    const replacement = vi.fn();
    let unsubReplacement = () => {};
    let unsubFirst = () => {};
    unsubFirst = subscribe("minute", () => {
      unsubFirst();
      unsubReplacement = subscribe("minute", replacement);
    });

    vi.advanceTimersByTime(MINUTE);
    expect(activeRelativeTimeTickerCount()).toBe(1);

    replacement.mockClear();
    vi.advanceTimersByTime(MINUTE);
    expect(replacement).toHaveBeenCalledTimes(1);

    unsubReplacement();
    expect(activeRelativeTimeTickerCount()).toBe(0);
  });

  it("still schedules the interval when a listener throws on the first tick", () => {
    let shouldThrow = true;
    const thrower = vi.fn(() => {
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error("listener boom");
      }
    });
    const survivor = vi.fn();
    const unsubThrower = subscribe("minute", thrower);
    const unsubSurvivor = subscribe("minute", survivor);

    expect(() => vi.advanceTimersByTime(MINUTE)).toThrow("listener boom");
    expect(activeRelativeTimeTickerCount()).toBe(1);

    vi.advanceTimersByTime(MINUTE);
    expect(thrower).toHaveBeenCalledTimes(2);
    expect(survivor).toHaveBeenCalledTimes(1);

    unsubThrower();
    unsubSurvivor();
    expect(activeRelativeTimeTickerCount()).toBe(0);
  });

  it("keeps ticking for a resubscribed listener after a throwing tick", () => {
    const thrower = vi.fn(() => {
      throw new Error("listener boom");
    });
    const unsubscribe = subscribe("minute", thrower);

    expect(() => vi.advanceTimersByTime(MINUTE)).toThrow("listener boom");
    expect(activeRelativeTimeTickerCount()).toBe(1);

    unsubscribe();
    expect(activeRelativeTimeTickerCount()).toBe(0);

    const replacement = vi.fn();
    const unsubReplacement = subscribe("minute", replacement);
    vi.advanceTimersByTime(MINUTE);
    expect(replacement).toHaveBeenCalledTimes(1);
    expect(activeRelativeTimeTickerCount()).toBe(1);

    unsubReplacement();
    expect(activeRelativeTimeTickerCount()).toBe(0);
  });

  it("survives a listener unsubscribing during its own tick", () => {
    const survivor = vi.fn();
    let unsubSelf = () => {};
    const quitter = vi.fn(() => unsubSelf());

    unsubSelf = subscribeToRelativeTimeTick("minute", quitter);
    const unsubSurvivor = subscribeToRelativeTimeTick("minute", survivor);

    expect(() => vi.advanceTimersByTime(MINUTE)).not.toThrow();
    expect(survivor).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(MINUTE);
    expect(quitter).toHaveBeenCalledTimes(1);
    expect(survivor).toHaveBeenCalledTimes(2);

    unsubSurvivor();
  });
});
