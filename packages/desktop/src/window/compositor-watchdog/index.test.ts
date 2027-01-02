import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setupDarwinCompositorWatchdog, shouldRecoverFromFrameStall } from ".";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeWatchdogWindow extends EventEmitter {
  destroyed = false;
  visible = true;
  minimized = false;
  readonly probes: Array<Deferred<unknown>> = [];

  webContents = {
    executeJavaScript: (): Promise<unknown> => {
      const deferred = createDeferred<unknown>();
      this.probes.push(deferred);
      return deferred.promise;
    },
  };

  isDestroyed(): boolean {
    return this.destroyed;
  }

  isVisible(): boolean {
    if (this.destroyed) {
      throw new Error("Object has been destroyed");
    }
    return this.visible;
  }

  isMinimized(): boolean {
    if (this.destroyed) {
      throw new Error("Object has been destroyed");
    }
    return this.minimized;
  }

  minimize(): void {
    this.minimized = true;
    this.emit("minimize");
  }

  restore(): void {
    this.minimized = false;
  }

  hide(): void {
    this.visible = false;
    this.emit("hide");
  }

  show(): void {
    this.visible = true;
  }

  close(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.emit("closed");
  }
}

const STALLED_VISIBLE = { producedFrame: false, visibilityState: "visible" };
const PRODUCED_VISIBLE = { producedFrame: true, visibilityState: "visible" };

function countActiveTimeouts(): number {
  return process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
}

interface WatchdogHarnessOptions {
  destroyed?: boolean;
  platform?: NodeJS.Platform;
}

interface ProcessKillCall {
  pid: number;
  signal: NodeJS.Signals;
}

const openWindows: FakeWatchdogWindow[] = [];

function createWatchdogHarness(options?: WatchdogHarnessOptions) {
  const win = new FakeWatchdogWindow();
  if (options?.destroyed) {
    win.destroyed = true;
  }
  openWindows.push(win);
  const powerMonitor = new EventEmitter();
  const kills: ProcessKillCall[] = [];

  setupDarwinCompositorWatchdog(win, {
    platform: options?.platform ?? "darwin",
    powerMonitor,
    getAppMetrics: () => [
      { type: "Browser", pid: 100 },
      { type: "GPU", pid: 4242 },
    ],
    killProcess: (pid, signal) => {
      kills.push({ pid, signal });
    },
  });

  function probeAt(index: number): Deferred<unknown> {
    const probe = win.probes[index];
    if (!probe) {
      throw new Error(`Expected probe at index ${index}, found ${win.probes.length}`);
    }
    return probe;
  }

  async function settleProbe(index: number, result: unknown): Promise<void> {
    probeAt(index).resolve(result);
    await vi.advanceTimersByTimeAsync(0);
  }

  async function failProbe(index: number, error: Error): Promise<void> {
    probeAt(index).reject(error);
    await vi.advanceTimersByTimeAsync(0);
  }

  async function runProbe(result: unknown): Promise<void> {
    const before = win.probes.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(win.probes).toHaveLength(before + 1);
    await settleProbe(before, result);
  }

  return { win, powerMonitor, kills, settleProbe, failProbe, runProbe };
}

describe("compositor-watchdog", () => {
  afterEach(() => {
    for (const win of openWindows.splice(0)) {
      win.close();
    }
    vi.useRealTimers();
  });

  describe("shouldRecoverFromFrameStall", () => {
    const recoverable = {
      stalledChecks: 3,
      recovering: false,
      msSinceLastRecovery: 120_000,
      consecutiveRecoveries: 0,
    };

    it("recovers once the stall threshold is reached", () => {
      expect(shouldRecoverFromFrameStall(recoverable)).toBe(true);
    });

    it("waits until the stall threshold is reached", () => {
      expect(shouldRecoverFromFrameStall({ ...recoverable, stalledChecks: 2 })).toBe(false);
    });

    it("does not recover while a recovery is already in progress", () => {
      expect(shouldRecoverFromFrameStall({ ...recoverable, recovering: true })).toBe(false);
    });

    it("respects the cooldown between recoveries", () => {
      expect(shouldRecoverFromFrameStall({ ...recoverable, msSinceLastRecovery: 30_000 })).toBe(
        false,
      );
    });

    it("stops recovering after the consecutive-recovery cap", () => {
      expect(shouldRecoverFromFrameStall({ ...recoverable, consecutiveRecoveries: 3 })).toBe(false);
    });
  });

  describe("setupDarwinCompositorWatchdog", () => {
    it("does not overlap probes or double-count stalls when executeJavaScript outlives the interval", async () => {
      vi.useFakeTimers();
      const { win, kills, settleProbe, runProbe } = createWatchdogHarness();

      // First interval fires and leaves probe #1 pending.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(win.probes).toHaveLength(1);

      // Two more intervals pass while probe #1 is still in flight.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(win.probes).toHaveLength(1);

      // Resolving the single slow probe counts as only one stalled check, not three.
      await settleProbe(0, STALLED_VISIBLE);
      expect(kills).toEqual([]);

      // Two more completed stalled probes are still required to reach the threshold of 3.
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([]);

      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([{ pid: 4242, signal: "SIGKILL" }]);
    });

    it("releases the in-flight probe guard if executeJavaScript rejects", async () => {
      vi.useFakeTimers();
      const { win, failProbe, runProbe } = createWatchdogHarness();

      await vi.advanceTimersByTimeAsync(2_000);
      expect(win.probes).toHaveLength(1);
      await failProbe(0, new Error("navigation interrupted"));

      await runProbe(PRODUCED_VISIBLE);
      expect(win.probes).toHaveLength(2);
    });

    it("does not kill the GPU process if the window closes while a probe is in flight", async () => {
      vi.useFakeTimers();
      const { win, kills, settleProbe, runProbe } = createWatchdogHarness();

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);

      // Third probe starts, then the window closes before executeJavaScript resolves.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(win.probes).toHaveLength(3);
      win.close();

      await settleProbe(2, STALLED_VISIBLE);
      expect(kills).toEqual([]);
    });

    it("does not kill the GPU process if the window minimizes while a probe is in flight", async () => {
      vi.useFakeTimers();
      const { win, kills, settleProbe, runProbe } = createWatchdogHarness();

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);

      await vi.advanceTimersByTimeAsync(2_000);
      win.minimize();
      await settleProbe(2, STALLED_VISIBLE);
      expect(kills).toEqual([]);

      // Restoring the window starts from a fresh stall count.
      win.restore();
      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([]);
    });

    it("invalidates an in-flight probe and resets stalls across minimize and restore before settlement", async () => {
      vi.useFakeTimers();
      const { win, kills, settleProbe, runProbe } = createWatchdogHarness();

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);

      // Start probe #3, minimize across an interval tick, and restore before probe #3 resolves.
      await vi.advanceTimersByTimeAsync(2_000);
      win.minimize();
      await vi.advanceTimersByTimeAsync(2_000);
      win.restore();

      await settleProbe(2, STALLED_VISIBLE);
      expect(kills).toEqual([]);

      // Three fresh stalled probes are required after restoration.
      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([]);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([{ pid: 4242, signal: "SIGKILL" }]);
    });

    it("invalidates an in-flight probe when minimized without emitting an event before restore", async () => {
      vi.useFakeTimers();
      const { win, kills, settleProbe, runProbe } = createWatchdogHarness();

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);

      await vi.advanceTimersByTimeAsync(2_000);
      win.minimized = true;
      await vi.advanceTimersByTimeAsync(2_000);
      win.minimized = false;

      await settleProbe(2, STALLED_VISIBLE);
      expect(kills).toEqual([]);

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([]);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([{ pid: 4242, signal: "SIGKILL" }]);
    });

    it("invalidates an in-flight probe and resets stalls across hide and show before settlement", async () => {
      vi.useFakeTimers();
      const { win, kills, settleProbe, runProbe } = createWatchdogHarness();

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);

      await vi.advanceTimersByTimeAsync(2_000);
      win.hide();
      win.show();

      await settleProbe(2, STALLED_VISIBLE);
      expect(kills).toEqual([]);

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([]);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([{ pid: 4242, signal: "SIGKILL" }]);
    });

    it("does not kill the GPU process if the window hides while a probe is in flight", async () => {
      vi.useFakeTimers();
      const { win, kills, settleProbe, runProbe } = createWatchdogHarness();

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);

      await vi.advanceTimersByTimeAsync(2_000);
      win.hide();
      await settleProbe(2, STALLED_VISIBLE);
      expect(kills).toEqual([]);
    });

    it("does not kill the GPU process if the screen locks while a probe is in flight", async () => {
      vi.useFakeTimers();
      const { powerMonitor, kills, settleProbe, runProbe } = createWatchdogHarness();

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);

      await vi.advanceTimersByTimeAsync(2_000);
      powerMonitor.emit("lock-screen");
      await settleProbe(2, STALLED_VISIBLE);
      expect(kills).toEqual([]);

      // Unlocking and seeing two more stalls should not hit 3 from the stale locked probe.
      powerMonitor.emit("unlock-screen");
      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([]);
    });

    it("ignores a stale probe that spanned a screen lock and unlock", async () => {
      vi.useFakeTimers();
      const { powerMonitor, kills, settleProbe, runProbe } = createWatchdogHarness();

      await vi.advanceTimersByTimeAsync(2_000);
      powerMonitor.emit("lock-screen");
      powerMonitor.emit("unlock-screen");
      await settleProbe(0, STALLED_VISIBLE);

      // Two post-unlock stalls should not combine with the stale pre-lock probe to reach 3.
      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([]);
    });

    it("clears the GPU relaunch grace timer and listeners when the window closes during recovery", async () => {
      vi.useFakeTimers();
      const { win, powerMonitor, kills, runProbe } = createWatchdogHarness();

      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);
      await runProbe(STALLED_VISIBLE);
      expect(kills).toEqual([{ pid: 4242, signal: "SIGKILL" }]);

      // Both probe interval and GPU relaunch grace timer are active while recovering.
      expect(vi.getTimerCount()).toBe(2);
      // Probing is paused during the grace period.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(win.probes).toHaveLength(3);

      win.close();
      expect(vi.getTimerCount()).toBe(0);
      expect(powerMonitor.listenerCount("lock-screen")).toBe(0);
      expect(powerMonitor.listenerCount("unlock-screen")).toBe(0);
      expect(win.listenerCount("hide")).toBe(0);
      expect(win.listenerCount("minimize")).toBe(0);
    });

    it("skips setup when the window is already destroyed or not running on macOS", () => {
      vi.useFakeTimers();
      const destroyedHarness = createWatchdogHarness({ destroyed: true });
      expect(vi.getTimerCount()).toBe(0);
      expect(destroyedHarness.powerMonitor.listenerCount("lock-screen")).toBe(0);

      const linuxHarness = createWatchdogHarness({ platform: "linux" });
      expect(vi.getTimerCount()).toBe(0);
      expect(linuxHarness.powerMonitor.listenerCount("lock-screen")).toBe(0);
    });

    it("unrefs the probe interval so it does not keep the process alive", () => {
      const beforeTimeouts = countActiveTimeouts();
      const { win, powerMonitor } = createWatchdogHarness();

      expect(countActiveTimeouts()).toBe(beforeTimeouts);
      expect(powerMonitor.listenerCount("lock-screen")).toBe(1);
      expect(powerMonitor.listenerCount("unlock-screen")).toBe(1);
      expect(win.listenerCount("hide")).toBe(1);
      expect(win.listenerCount("minimize")).toBe(1);

      win.close();
      expect(powerMonitor.listenerCount("lock-screen")).toBe(0);
      expect(powerMonitor.listenerCount("unlock-screen")).toBe(0);
      expect(win.listenerCount("hide")).toBe(0);
      expect(win.listenerCount("minimize")).toBe(0);
    });
  });
});
