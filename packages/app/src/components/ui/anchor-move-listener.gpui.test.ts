import { describe, expect, it, vi } from "vitest";
import { hasAnchorMoved, startAnchorMoveWatcher } from "./anchor-move-listener.gpui";

describe("anchor-move-listener (GPUI)", () => {
  it("treats jitter within 1px as stationary and movement over 1px as moved", () => {
    const base = { x: 100, y: 200, width: 120, height: 32 };
    expect(hasAnchorMoved(base, { x: 101, y: 199, width: 120, height: 32 })).toBe(false);
    expect(hasAnchorMoved(base, { x: 102, y: 200, width: 120, height: 32 })).toBe(true);
    expect(hasAnchorMoved(base, { x: 100, y: 198, width: 120, height: 32 })).toBe(true);
  });

  it("ignores initial zero-sized frames, then dismisses once on anchor move and stops scheduling", () => {
    const callbacks = new Map<number, () => void>();
    let nextId = 1;
    const cancelled: number[] = [];
    const onDismiss = vi.fn();
    let currentRect = { x: 0, y: 0, width: 0, height: 0 };

    const stop = startAnchorMoveWatcher({
      measure: (cb) => cb(currentRect),
      onDismiss,
      scheduleFrame: (cb) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
      cancelFrame: (id) => {
        cancelled.push(id);
        callbacks.delete(id);
      },
    });

    const flushFrame = () => {
      const entries = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of entries) cb();
    };

    // Frame 1: pre-layout zero rect must not become baseline or dismiss.
    flushFrame();
    expect(onDismiss).not.toHaveBeenCalled();

    // Frame 2: real rect becomes baseline.
    currentRect = { x: 40, y: 120, width: 200, height: 32 };
    flushFrame();
    expect(onDismiss).not.toHaveBeenCalled();

    // Frame 3: tiny 1px jitter does not dismiss.
    currentRect = { x: 41, y: 120, width: 200, height: 32 };
    flushFrame();
    expect(onDismiss).not.toHaveBeenCalled();

    // Frame 4: vertical scroll moves anchor past 1px -> dismisses once and stops scheduling.
    currentRect = { x: 41, y: 112, width: 200, height: 32 };
    flushFrame();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(callbacks.size).toBe(0);

    stop();
    expect(cancelled).toEqual([]);
  });

  it("does not overlap async measure calls and cancels cleanly on stop", () => {
    const callbacks: Array<() => void> = [];
    const pending: {
      cb: ((rect: { x: number; y: number; width: number; height: number }) => void) | null;
    } = { cb: null };
    let measureCalls = 0;
    const cancelFrame = vi.fn();
    const onDismiss = vi.fn();

    const stop = startAnchorMoveWatcher({
      measure: (cb) => {
        measureCalls += 1;
        pending.cb = cb;
      },
      onDismiss,
      scheduleFrame: (cb) => {
        callbacks.push(cb);
        return callbacks.length;
      },
      cancelFrame,
    });

    callbacks.shift()!();
    callbacks.shift()!();
    expect(measureCalls).toBe(1);

    stop();
    expect(cancelFrame).toHaveBeenCalledTimes(1);
    pending.cb?.({ x: 0, y: 0, width: 100, height: 30 });
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
