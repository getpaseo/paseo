import { describe, expect, it, vi } from "vitest";
import { createHistoryStartSettleScheduler } from "./history-start-settle-scheduler";

function frameHarness() {
  const frames = new Map<number, () => void>();
  let nextFrameId = 1;
  return {
    frames,
    requestFrame(callback: () => void) {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, callback);
      return id;
    },
    cancelFrame(id: number) {
      frames.delete(id);
    },
    runNextFrame() {
      const next = frames.entries().next().value as [number, () => void] | undefined;
      if (!next) return false;
      frames.delete(next[0]);
      next[1]();
      return true;
    },
    runFrames(count: number) {
      for (let index = 0; index < count; index += 1) {
        if (!this.runNextFrame()) return;
      }
    },
  };
}

describe("history start settle scheduler", () => {
  it("does not restart its countdown when geometry keeps changing", () => {
    const harness = frameHarness();
    const onFrame = vi.fn();
    const onSettle = vi.fn();
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onFrame,
      onSettle,
    });

    scheduler.schedule();
    scheduler.schedule();
    expect(harness.runNextFrame()).toBe(true);
    scheduler.schedule();
    expect(harness.runNextFrame()).toBe(true);
    scheduler.schedule();
    expect(harness.runNextFrame()).toBe(true);

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(onFrame).toHaveBeenCalledTimes(3);
    expect(harness.frames.size).toBe(0);
  });

  it("keeps scheduling while settle cannot apply yet, then stops once it applies", () => {
    const harness = frameHarness();
    let settling = true;
    let applied = false;
    const onSettle = vi.fn(() => {
      if (!applied) return false;
      settling = false;
      return true;
    });
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => settling,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(3);
    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(harness.frames.size).toBe(1);

    harness.runFrames(3);
    expect(onSettle).toHaveBeenCalledTimes(2);
    expect(harness.frames.size).toBe(1);

    applied = true;
    harness.runFrames(3);
    expect(onSettle).toHaveBeenCalledTimes(3);
    expect(settling).toBe(false);
    expect(harness.frames.size).toBe(0);
  });

  it("stops retrying when settling clears even if settle reports not applied", () => {
    const harness = frameHarness();
    let settling = true;
    const onSettle = vi.fn(() => {
      settling = false;
      return false;
    });
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => settling,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(3);

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(harness.frames.size).toBe(0);
  });

  it("does not loop when settle reports that no retry is possible", () => {
    const harness = frameHarness();
    const onSettle = vi.fn(() => true);
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(3);

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(harness.frames.size).toBe(0);
  });

  it("cancels a pending retry", () => {
    const harness = frameHarness();
    const onSettle = vi.fn(() => false);
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(3);
    expect(harness.frames.size).toBe(1);
    scheduler.cancel();

    expect(harness.frames.size).toBe(0);
    expect(harness.runNextFrame()).toBe(false);
    expect(onSettle).toHaveBeenCalledTimes(1);
  });

  it("does not double-schedule when onSettle calls schedule", () => {
    const harness = frameHarness();
    let calls = 0;
    let scheduler!: ReturnType<typeof createHistoryStartSettleScheduler>;
    const onSettle = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        scheduler.schedule();
        return false;
      }
      return true;
    });
    scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(3);
    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(harness.frames.size).toBe(1);

    harness.runFrames(3);
    expect(onSettle).toHaveBeenCalledTimes(2);
    expect(harness.frames.size).toBe(0);
  });

  it("does not schedule a ghost retry when onSettle cancels", () => {
    const harness = frameHarness();
    let scheduler!: ReturnType<typeof createHistoryStartSettleScheduler>;
    const onSettle = vi.fn(() => {
      scheduler.cancel();
      return false;
    });
    scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(3);

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(harness.frames.size).toBe(0);
    expect(harness.runNextFrame()).toBe(false);
  });
});
