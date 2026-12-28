import { describe, expect, it } from "vitest";
import { AttemptCancelledError } from "@/utils/attempt-guard";
import { CaptureLifecycle } from "./audio-source-lifecycle";

describe("CaptureLifecycle", () => {
  it("tracks idle -> starting -> active -> stopping -> idle transitions and deduplicates telemetry", () => {
    const volumes: number[] = [];
    const pausedStates: boolean[] = [];
    const lifecycle = new CaptureLifecycle({
      onVolumeChange: (level) => volumes.push(level),
      onPausedChange: (paused) => pausedStates.push(paused),
    });

    expect(lifecycle.getPhase()).toBe("idle");
    const attempt = lifecycle.beginStart();
    expect(lifecycle.getPhase()).toBe("starting");
    expect(lifecycle.canDrain()).toBe(false);

    lifecycle.reportVolume(0.5, attempt);
    lifecycle.reportPaused(true, attempt);
    expect([volumes, pausedStates]).toEqual([[], []]);

    lifecycle.commitStart(attempt);
    expect(lifecycle.getPhase()).toBe("active");
    expect(lifecycle.canDrain()).toBe(true);

    lifecycle.reportVolume(0.4, attempt);
    lifecycle.reportVolume(0.4, attempt);
    lifecycle.reportPaused(true, attempt);
    lifecycle.reportPaused(true, attempt);
    expect([volumes, pausedStates]).toEqual([[0.4], [true]]);

    const stopHandle = lifecycle.beginStop({ discard: false });
    expect(lifecycle.getPhase()).toBe("stopping");
    expect([volumes, pausedStates]).toEqual([
      [0.4, 0],
      [true, false],
    ]);

    stopHandle.finish();
    expect(lifecycle.getPhase()).toBe("idle");
    expect(lifecycle.canDrain()).toBe(false);
  });

  it("separates activeGeneration from drainGeneration during non-discard stop", () => {
    const lifecycle = new CaptureLifecycle();
    const attempt = lifecycle.beginStart();
    lifecycle.commitStart(attempt);
    lifecycle.reportVolume(0.6, attempt);
    lifecycle.reportPaused(true, attempt);

    const stopHandle = lifecycle.beginStop({ discard: false });
    expect([stopHandle.wasActive, stopHandle.canDrain(), lifecycle.canDrain()]).toEqual([
      true,
      true,
      true,
    ]);
    expect(lifecycle.isActive(attempt)).toBe(false);

    lifecycle.reportVolume(0.9);
    lifecycle.reportPaused(true);
    expect(lifecycle.beginInterruption()).toBeNull();
    expect([lifecycle.getVolume(), lifecycle.isPaused()]).toEqual([0, false]);

    stopHandle.finish();
    expect([stopHandle.canDrain(), lifecycle.canDrain()]).toEqual([false, false]);
  });

  it("invalidates pending drain on discard or next start without clobbering the next capture", () => {
    const lifecycle = new CaptureLifecycle();
    lifecycle.commitStart(lifecycle.beginStart());

    const stopA = lifecycle.beginStop({ discard: false });
    expect(stopA.shouldCancelDrain).toBe(false);
    const discardStop = lifecycle.beginStop({ discard: true });
    expect(discardStop.shouldCancelDrain).toBe(true);
    expect([stopA.canDrain(), lifecycle.canDrain()]).toEqual([false, false]);
    discardStop.finish();
    expect(lifecycle.getPhase()).toBe("stopping");
    stopA.finish();
    expect(lifecycle.getPhase()).toBe("idle");

    const idleDiscard = lifecycle.beginStop({ discard: true });
    expect(idleDiscard.shouldCancelDrain).toBe(false);
    idleDiscard.finish();

    lifecycle.commitStart(lifecycle.beginStart());
    const stopB = lifecycle.beginStop({ discard: false });
    const attemptC = lifecycle.beginStart();
    expect([stopB.canDrain(), lifecycle.canDrain()]).toEqual([false, false]);
    lifecycle.commitStart(attemptC);
    stopB.finish();
    expect(lifecycle.getPhase()).toBe("active");
    expect(lifecycle.isActive(attemptC)).toBe(true);
  });

  it("cancels a pending start on both discard and non-discard stop and handles interruption once", () => {
    for (const discard of [false, true]) {
      const lifecycle = new CaptureLifecycle();
      const attempt = lifecycle.beginStart();
      const stopHandle = lifecycle.beginStop({ discard });
      expect([
        stopHandle.cancelledPendingStart,
        stopHandle.wasActive,
        stopHandle.canDrain(),
      ]).toEqual([true, false, false]);
      expect(() => lifecycle.assertStartCurrent(attempt)).toThrow(AttemptCancelledError);
      expect(() => lifecycle.commitStart(attempt)).toThrow(AttemptCancelledError);
      stopHandle.finish();
      expect(lifecycle.getPhase()).toBe("idle");
    }

    const lifecycle = new CaptureLifecycle();
    const attempt = lifecycle.beginStart();
    lifecycle.commitStart(attempt);
    lifecycle.reportVolume(0.7, attempt);
    lifecycle.reportPaused(true, attempt);

    const interruption = lifecycle.beginInterruption(attempt);
    expect(interruption).not.toBeNull();
    expect([
      lifecycle.getPhase(),
      lifecycle.getVolume(),
      lifecycle.isPaused(),
      lifecycle.canDrain(),
    ]).toEqual(["idle", 0, false, false]);
    expect(lifecycle.beginInterruption(attempt)).toBeNull();
  });

  it("invokes onCaptureLive once per active capture and awaits async cleanup on stop, interruption, and re-entrant start", async () => {
    const events: string[] = [];
    let releaseDeferred!: () => void;
    const lifecycle = new CaptureLifecycle({
      onCaptureLive: () => {
        events.push("live");
        return () => {
          events.push("cleanup:start");
          return new Promise<void>((resolve) => {
            releaseDeferred = () => {
              events.push("cleanup:done");
              resolve();
            };
          });
        };
      },
    });

    // Ignored before commitStart.
    const attempt1 = lifecycle.beginStart();
    lifecycle.reportCaptureLive(attempt1);
    expect(events).toEqual([]);

    lifecycle.commitStart(attempt1);
    lifecycle.reportCaptureLive(attempt1);
    lifecycle.reportCaptureLive(attempt1);
    expect(events).toEqual(["live"]);

    const stopHandle = lifecycle.beginStop({ discard: false });
    expect(stopHandle.releaseLive).not.toBeNull();
    // Live report during stopping is ignored.
    lifecycle.reportCaptureLive(attempt1);
    expect(events).toEqual(["live"]);

    stopHandle.detachIntake();
    expect([stopHandle.canDrain(), lifecycle.canDrain()]).toEqual([false, false]);

    const cleanupPromise = stopHandle.releaseLive!();
    expect(events).toEqual(["live", "cleanup:start"]);
    // Idempotent second call reuses the same settlement promise.
    expect(stopHandle.releaseLive!()).toBe(cleanupPromise);
    releaseDeferred();
    await cleanupPromise;
    expect(events).toEqual(["live", "cleanup:start", "cleanup:done"]);
    stopHandle.finish();

    // Re-entrant start while active exposes prior live cleanup.
    const attempt2 = lifecycle.beginStart();
    lifecycle.commitStart(attempt2);
    lifecycle.reportCaptureLive(attempt2);
    const attempt3 = lifecycle.beginStart();
    expect(attempt3.releasePriorLive).not.toBeNull();
    const priorRelease = attempt3.releasePriorLive!();
    expect(events).toEqual(["live", "cleanup:start", "cleanup:done", "live", "cleanup:start"]);
    releaseDeferred();
    await priorRelease;
    expect(events).toEqual([
      "live",
      "cleanup:start",
      "cleanup:done",
      "live",
      "cleanup:start",
      "cleanup:done",
    ]);
  });
});
