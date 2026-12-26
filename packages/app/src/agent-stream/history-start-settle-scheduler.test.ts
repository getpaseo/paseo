import { describe, expect, it, vi } from "vitest";
import {
  createHistoryStartSettleScheduler,
  type HistoryStartSettleOutcome,
} from "./history-start-settle-scheduler";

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
    const onSettle = vi.fn((): HistoryStartSettleOutcome => "done");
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

  it("does not retry by default when settle requests another pass", () => {
    const harness = frameHarness();
    const onSettle = vi.fn((): HistoryStartSettleOutcome => "retry");
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(20);

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(harness.frames.size).toBe(0);
  });

  it("clamps maxPasses below one to a single pass", () => {
    const harness = frameHarness();
    const onSettle = vi.fn((): HistoryStartSettleOutcome => "retry");
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 0,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(20);

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(harness.frames.size).toBe(0);
  });

  it("keeps scheduling while settle requests retry, then stops once it applies", () => {
    const harness = frameHarness();
    let settling = true;
    let applied = false;
    const onSettle = vi.fn((): HistoryStartSettleOutcome => {
      if (!applied) return "retry";
      settling = false;
      return "done";
    });
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 3,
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

  it("limits settle passes to maxPasses and stops", () => {
    const harness = frameHarness();
    const onSettle = vi.fn((): HistoryStartSettleOutcome => "retry");
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 3,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(100);

    expect(onSettle).toHaveBeenCalledTimes(3);
    expect(harness.frames.size).toBe(0);
  });

  it("resets the pass budget when scheduled externally after the cap", () => {
    const harness = frameHarness();
    const onSettle = vi.fn((): HistoryStartSettleOutcome => "retry");
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 2,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(100);
    expect(onSettle).toHaveBeenCalledTimes(2);
    expect(harness.frames.size).toBe(0);

    scheduler.schedule();
    harness.runFrames(100);

    expect(onSettle).toHaveBeenCalledTimes(4);
    expect(harness.frames.size).toBe(0);
  });

  it("resets the pass budget on schedule even when a frame is already pending", () => {
    const harness = frameHarness();
    const onSettle = vi.fn((): HistoryStartSettleOutcome => "retry");
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 2,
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

    scheduler.schedule();
    expect(harness.frames.size).toBe(1);
    harness.runFrames(100);

    expect(onSettle).toHaveBeenCalledTimes(3);
    expect(harness.frames.size).toBe(0);
  });

  it("stops retrying when settling clears even if settle requests a retry", () => {
    const harness = frameHarness();
    let settling = true;
    const onSettle = vi.fn((): HistoryStartSettleOutcome => {
      settling = false;
      return "retry";
    });
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 3,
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

  it("does not loop when settle reports done", () => {
    const harness = frameHarness();
    const onSettle = vi.fn((): HistoryStartSettleOutcome => "done");
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 3,
      requestFrame: harness.requestFrame,
      cancelFrame: harness.cancelFrame,
      isSettling: () => true,
      isLoading: () => false,
      onSettle,
    });

    scheduler.schedule();
    harness.runFrames(100);

    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(harness.frames.size).toBe(0);
  });

  it("cancels a pending retry", () => {
    const harness = frameHarness();
    const onSettle = vi.fn((): HistoryStartSettleOutcome => "retry");
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 3,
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
    const onSettle = vi.fn((): HistoryStartSettleOutcome => {
      calls += 1;
      if (calls === 1) {
        scheduler.schedule();
        return "retry";
      }
      return "done";
    });
    scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 3,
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
    const onSettle = vi.fn((): HistoryStartSettleOutcome => {
      scheduler.cancel();
      return "retry";
    });
    scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      maxPasses: 3,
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
