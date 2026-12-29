import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSyncedLoaderStepTicker } from "./step-ticker";

interface PublishedStep {
  step: number;
  atMs: number;
}

function startRecordingTicker() {
  const published: PublishedStep[] = [];
  const ticker = createSyncedLoaderStepTicker((step) => {
    published.push({ step, atMs: Date.now() });
  });
  return { ticker, published };
}

describe("synced loader step ticker", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("wakes once per step, six times a cycle", () => {
    const { ticker, published } = startRecordingTicker();

    const stop = ticker.run();
    vi.advanceTimersByTime(949);
    stop();

    expect(published).toEqual([
      { step: 0, atMs: 0 },
      { step: 1, atMs: 159 },
      { step: 2, atMs: 317 },
      { step: 3, atMs: 475 },
      { step: 4, atMs: 634 },
      { step: 5, atMs: 792 },
    ]);
  });

  test("holds its step while no loader runs and continues from it", () => {
    const { ticker, published } = startRecordingTicker();

    const stop = ticker.run();
    vi.advanceTimersByTime(400);
    stop();
    vi.advanceTimersByTime(10_000);
    const stopAgain = ticker.run();
    vi.advanceTimersByTime(80);
    stopAgain();

    // Stopped 83 ms into step 2, so step 3 comes 75 ms after the loader runs again.
    expect(published).toEqual([
      { step: 0, atMs: 0 },
      { step: 1, atMs: 159 },
      { step: 2, atMs: 317 },
      { step: 2, atMs: 10_400 },
      { step: 3, atMs: 10_475 },
    ]);
  });

  test("catches up after a late wake-up instead of drifting", () => {
    const { ticker, published } = startRecordingTicker();

    const stop = ticker.run();
    // The thread is busy for 400 ms, so the wake-up due at 159 ms happens at 559 ms.
    vi.setSystemTime(400);
    vi.advanceTimersByTime(159);
    vi.advanceTimersByTime(75);
    stop();

    expect(published).toEqual([
      { step: 0, atMs: 0 },
      { step: 3, atMs: 559 },
      { step: 4, atMs: 634 },
    ]);
  });

  test("keeps one timer for every loader and stops with the last one", () => {
    const { ticker, published } = startRecordingTicker();

    const stopFirst = ticker.run();
    const stopSecond = ticker.run();
    vi.advanceTimersByTime(160);
    expect(published.map((entry) => entry.step)).toEqual([0, 1]);
    expect(vi.getTimerCount()).toBe(1);

    stopFirst();
    vi.advanceTimersByTime(158);
    expect(published.map((entry) => entry.step)).toEqual([0, 1, 2]);

    stopSecond();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(950);
    expect(published.map((entry) => entry.step)).toEqual([0, 1, 2]);
  });
});
