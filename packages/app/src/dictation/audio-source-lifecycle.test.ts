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
    expect(volumes).toEqual([]);
    expect(pausedStates).toEqual([]);

    lifecycle.commitStart(attempt);
    expect(lifecycle.getPhase()).toBe("active");
    expect(lifecycle.canDrain()).toBe(true);

    lifecycle.reportVolume(0.4, attempt);
    lifecycle.reportVolume(0.4, attempt);
    lifecycle.reportPaused(true, attempt);
    lifecycle.reportPaused(true, attempt);
    expect(volumes).toEqual([0.4]);
    expect(pausedStates).toEqual([true]);

    const stopHandle = lifecycle.beginStop({ discard: false });
    expect(lifecycle.getPhase()).toBe("stopping");
    expect(volumes).toEqual([0.4, 0]);
    expect(pausedStates).toEqual([true, false]);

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
    expect(stopHandle.wasActive).toBe(true);
    expect(stopHandle.canDrain()).toBe(true);
    expect(lifecycle.canDrain()).toBe(true);
    expect(lifecycle.isActive(attempt)).toBe(false);

    lifecycle.reportVolume(0.9);
    lifecycle.reportPaused(true);
    expect(lifecycle.beginInterruption()).toBe(false);
    expect(lifecycle.getVolume()).toBe(0);
    expect(lifecycle.isPaused()).toBe(false);

    stopHandle.finish();
    expect(stopHandle.canDrain()).toBe(false);
    expect(lifecycle.canDrain()).toBe(false);
  });

  it("invalidates pending drain on discard or next start without clobbering the next capture", () => {
    const lifecycle = new CaptureLifecycle();
    const attemptA = lifecycle.beginStart();
    lifecycle.commitStart(attemptA);

    const stopA = lifecycle.beginStop({ discard: false });
    const discardStop = lifecycle.beginStop({ discard: true });
    expect(stopA.canDrain()).toBe(false);
    expect(lifecycle.canDrain()).toBe(false);
    discardStop.finish();
    expect(lifecycle.getPhase()).toBe("stopping");
    stopA.finish();
    expect(lifecycle.getPhase()).toBe("idle");

    const attemptB = lifecycle.beginStart();
    lifecycle.commitStart(attemptB);
    const stopB = lifecycle.beginStop({ discard: false });
    const attemptC = lifecycle.beginStart();
    expect(stopB.canDrain()).toBe(false);
    expect(lifecycle.canDrain()).toBe(false);
    lifecycle.commitStart(attemptC);

    stopB.finish();
    expect(lifecycle.getPhase()).toBe("active");
    expect(lifecycle.isActive(attemptC)).toBe(true);
  });

  it("cancels a pending start on both discard and non-discard stop", () => {
    for (const discard of [false, true]) {
      const lifecycle = new CaptureLifecycle();
      const attempt = lifecycle.beginStart();
      const stopHandle = lifecycle.beginStop({ discard });
      expect(stopHandle.cancelledPendingStart).toBe(true);
      expect(stopHandle.wasActive).toBe(false);
      expect(stopHandle.canDrain()).toBe(false);
      expect(() => lifecycle.assertStartCurrent(attempt)).toThrow(AttemptCancelledError);
      expect(() => lifecycle.commitStart(attempt)).toThrow(AttemptCancelledError);
      stopHandle.finish();
      expect(lifecycle.getPhase()).toBe("idle");
    }
  });

  it("handles interruption once while active and resets telemetry", () => {
    const lifecycle = new CaptureLifecycle();
    const attempt = lifecycle.beginStart();
    lifecycle.commitStart(attempt);
    lifecycle.reportVolume(0.7, attempt);
    lifecycle.reportPaused(true, attempt);

    expect(lifecycle.beginInterruption(attempt)).toBe(true);
    expect(lifecycle.getPhase()).toBe("idle");
    expect(lifecycle.getVolume()).toBe(0);
    expect(lifecycle.isPaused()).toBe(false);
    expect(lifecycle.canDrain()).toBe(false);
    expect(lifecycle.beginInterruption(attempt)).toBe(false);
  });
});
