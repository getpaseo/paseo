import { describe, expect, test, vi } from "vitest";
import { SuspendGapDetector } from "./suspend-gap-detector.js";

describe("SuspendGapDetector", () => {
  test("ignores normal timer jitter below suspendThresholdMs", () => {
    vi.useFakeTimers();
    let now = 1_000;
    const detector = new SuspendGapDetector({
      intervalMs: 2_000,
      suspendThresholdMs: 10_000,
      now: () => now,
    });

    try {
      detector.start();
      now += 2_400;
      vi.advanceTimersByTime(2_000);
      now += 2_100;
      vi.advanceTimersByTime(2_000);

      expect(detector.measureOverlap(1_000, now)).toEqual({
        spannedSuspend: false,
        suspendGapMs: 0,
      });
    } finally {
      detector.stop();
      vi.useRealTimers();
    }
  });

  test("records suspend gaps across timer jumps and measures span overlap accurately", () => {
    vi.useFakeTimers();
    let now = 10_000;
    const gaps: Array<{ startMs: number; endMs: number; gapMs: number }> = [];
    const detector = new SuspendGapDetector({
      intervalMs: 2_000,
      suspendThresholdMs: 10_000,
      now: () => now,
      onGap: (gap) => gaps.push(gap),
    });

    try {
      detector.start();
      now = 12_000;
      vi.advanceTimersByTime(2_000);

      // Simulate a 60s OS suspend between t=12_000 and t=74_000.
      now = 74_000;
      vi.advanceTimersByTime(2_000);

      expect(gaps).toEqual([{ startMs: 14_000, endMs: 74_000, gapMs: 60_000 }]);

      // Request spanning the suspend window includes the full 60s gap.
      expect(detector.measureOverlap(13_000, 74_500)).toEqual({
        spannedSuspend: true,
        suspendGapMs: 60_000,
      });

      // Request starting and ending after wake has zero suspend overlap.
      expect(detector.measureOverlap(74_100, 75_000)).toEqual({
        spannedSuspend: false,
        suspendGapMs: 0,
      });
    } finally {
      detector.stop();
      vi.useRealTimers();
    }
  });

  test("detects an un-ticked suspend gap on wake before the next interval callback fires", () => {
    vi.useFakeTimers();
    let now = 10_000;
    const detector = new SuspendGapDetector({
      intervalMs: 2_000,
      suspendThresholdMs: 10_000,
      now: () => now,
    });

    try {
      detector.start();
      const requestStart = 11_000;

      // OS resumes at t=71_500 and resolves the request before the interval callback fires.
      now = 71_500;
      expect(detector.measureOverlap(requestStart, now)).toEqual({
        spannedSuspend: true,
        suspendGapMs: 59_500,
      });

      // Subsequent interval tick must not double-count the same suspend gap.
      now = 71_505;
      vi.advanceTimersByTime(2_000);
      expect(detector.measureOverlap(requestStart, now)).toEqual({
        spannedSuspend: true,
        suspendGapMs: 59_500,
      });
    } finally {
      detector.stop();
      vi.useRealTimers();
    }
  });
});
