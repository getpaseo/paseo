import { resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ACTIVE_WORKSPACE_POLICY_DEFAULTS } from "./active-workspace-policy.js";
import { createWorkspaceDemandTracker } from "./workspace-demand-tracker.js";

describe("createWorkspaceDemandTracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("grants a timed demand lease and expires it at the exact demandLeaseMs boundary", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(startMs);

    let expiredCallbacks = 0;
    const tracker = createWorkspaceDemandTracker({
      onLeaseExpired: () => {
        expiredCallbacks += 1;
      },
    });

    try {
      tracker.touchWorkspace("ws-1");
      expect([...tracker.getDemandedWorkspaceIds()]).toEqual(["ws-1"]);

      vi.advanceTimersByTime(ACTIVE_WORKSPACE_POLICY_DEFAULTS.demandLeaseMs - 1);
      expect([...tracker.getDemandedWorkspaceIds()]).toEqual(["ws-1"]);
      expect(expiredCallbacks).toBe(0);

      vi.advanceTimersByTime(1);
      expect([...tracker.getDemandedWorkspaceIds()]).toEqual([]);
      expect(expiredCallbacks).toBe(1);
    } finally {
      tracker.dispose();
    }
  });

  test("tracks cwd demand leases and subscriptions independently and releases them cleanly", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(startMs);

    const cwdA = resolve("/repo/ws-a");
    const cwdB = resolve("/repo/ws-b");
    let expiredCallbacks = 0;
    const tracker = createWorkspaceDemandTracker({
      demandLeaseMs: 10_000,
      onLeaseExpired: () => {
        expiredCallbacks += 1;
      },
    });

    try {
      tracker.touchCwd(cwdA);
      const releaseB = tracker.retainCwdSubscription("diff:1", cwdB);
      expect(tracker.getDemandedCwds()).toEqual(new Set([cwdA, cwdB]));

      vi.advanceTimersByTime(10_000);
      expect([...tracker.getDemandedCwds()]).toEqual([cwdB]);
      expect(expiredCallbacks).toBe(1);

      // Re-retaining the same key replaces the entry; calling the stale release must not drop the new one.
      const releaseB2 = tracker.retainCwdSubscription("diff:1", cwdB);
      releaseB();
      expect([...tracker.getDemandedCwds()]).toEqual([cwdB]);

      releaseB2();
      expect([...tracker.getDemandedCwds()]).toEqual([]);
    } finally {
      tracker.dispose();
    }
  });

  test("extends leases without shortening and schedules a single next-expiry timer across multiple leases", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(startMs);

    let expiredCallbacks = 0;
    const tracker = createWorkspaceDemandTracker({
      demandLeaseMs: 5_000,
      onLeaseExpired: () => {
        expiredCallbacks += 1;
      },
    });

    try {
      tracker.touchWorkspace("ws-1");
      vi.advanceTimersByTime(2_000);
      tracker.touchWorkspace("ws-2");

      // Advance 3s: ws-1 expires at t+5000, ws-2 remains until t+7000
      vi.advanceTimersByTime(3_000);
      expect([...tracker.getDemandedWorkspaceIds()]).toEqual(["ws-2"]);
      expect(expiredCallbacks).toBe(1);

      // Extending ws-2 at t+5000 pushes its expiry to t+10000
      tracker.touchWorkspace("ws-2");
      vi.advanceTimersByTime(2_000);
      expect([...tracker.getDemandedWorkspaceIds()]).toEqual(["ws-2"]);
      expect(expiredCallbacks).toBe(1);

      vi.advanceTimersByTime(3_000);
      expect([...tracker.getDemandedWorkspaceIds()]).toEqual([]);
      expect(expiredCallbacks).toBe(2);
    } finally {
      tracker.dispose();
    }
  });

  test("isolates independent tracker instances with identical workspace IDs", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(startMs);

    const trackerA = createWorkspaceDemandTracker({ demandLeaseMs: 5_000 });
    const trackerB = createWorkspaceDemandTracker({ demandLeaseMs: 20_000 });

    try {
      trackerA.touchWorkspace("ws-shared");
      trackerB.touchWorkspace("ws-shared");

      vi.advanceTimersByTime(5_000);
      expect([...trackerA.getDemandedWorkspaceIds()]).toEqual([]);
      expect([...trackerB.getDemandedWorkspaceIds()]).toEqual(["ws-shared"]);

      trackerA.dispose();
      expect([...trackerB.getDemandedWorkspaceIds()]).toEqual(["ws-shared"]);
    } finally {
      trackerA.dispose();
      trackerB.dispose();
    }
  });

  test("dispose cancels pending timers so no callbacks fire after cleanup", () => {
    vi.useFakeTimers();
    const startMs = Date.parse("2026-12-07T12:00:00.000Z");
    vi.setSystemTime(startMs);

    let expiredCallbacks = 0;
    const tracker = createWorkspaceDemandTracker({
      demandLeaseMs: 5_000,
      onLeaseExpired: () => {
        expiredCallbacks += 1;
      },
    });

    tracker.touchWorkspace("ws-1");
    tracker.dispose();

    vi.advanceTimersByTime(10_000);
    expect(expiredCallbacks).toBe(0);
    expect([...tracker.getDemandedWorkspaceIds()]).toEqual([]);
  });
});
