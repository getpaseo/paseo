import { describe, expect, it } from "vitest";
import { scheduleCompactDrawerWarmup } from "./idle-warmup";

function createFakeIdleScheduler() {
  let nextHandle = 1;
  const pending = new Map<number, () => void>();
  const cancelled: number[] = [];

  return {
    cancelled,
    requestIdle(callback: () => void): number {
      const handle = nextHandle++;
      pending.set(handle, callback);
      return handle;
    },
    cancelIdle(handle: number): void {
      cancelled.push(handle);
      pending.delete(handle);
    },
    flushAll(): void {
      for (const [handle, callback] of pending) {
        pending.delete(handle);
        callback();
      }
    },
    pendingCount(): number {
      return pending.size;
    },
  };
}

describe("scheduleCompactDrawerWarmup", () => {
  it("invokes onReady once when the scheduled idle callback fires", () => {
    const scheduler = createFakeIdleScheduler();
    let readyCount = 0;

    scheduleCompactDrawerWarmup({
      requestIdle: scheduler.requestIdle,
      cancelIdle: scheduler.cancelIdle,
      onReady: () => {
        readyCount += 1;
      },
    });

    expect(readyCount).toBe(0);
    expect(scheduler.pendingCount()).toBe(1);

    scheduler.flushAll();

    expect(readyCount).toBe(1);
    expect(scheduler.cancelled).toEqual([]);
  });

  it("cancels the pending idle handle when disposed before firing and ignores stale callbacks", () => {
    let capturedCallback: (() => void) | null = null;
    const cancelled: number[] = [];
    let readyCount = 0;

    const dispose = scheduleCompactDrawerWarmup({
      requestIdle: (callback) => {
        capturedCallback = callback;
        return 42;
      },
      cancelIdle: (handle) => {
        cancelled.push(handle);
      },
      onReady: () => {
        readyCount += 1;
      },
    });

    dispose();
    expect(cancelled).toEqual([42]);

    // Even if a host invokes an already-queued callback after cancel, onReady must not run.
    capturedCallback!();
    expect(readyCount).toBe(0);

    // Repeating dispose after cancellation does not cancel twice.
    dispose();
    expect(cancelled).toEqual([42]);
  });
});
