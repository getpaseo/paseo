import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDesiredStateReconciler,
  type DesiredStateReconcilerOptions,
} from "./desired-state-reconciler";

type ArchiveState = "active" | "archived";

class TransientError extends Error {
  constructor(message = "Transport timeout") {
    super(message);
    this.name = "TransientError";
  }
}

function createHarness(
  overrides: Partial<DesiredStateReconcilerOptions<ArchiveState, { tag?: string }>> = {},
) {
  const observed = new Map<string, ArchiveState>();
  const rpcLog: Array<{
    kind: "single" | "batch";
    entries: Array<{ key: string; target: ArchiveState }>;
  }> = [];
  const errors: Array<{
    key: string;
    desired: ArchiveState;
    error: unknown;
    meta?: { tag?: string };
  }> = [];
  const converged: Array<{ key: string; state: ArchiveState; meta?: { tag?: string } }> = [];

  const reconciler = createDesiredStateReconciler<ArchiveState, { tag?: string }>({
    getObserved: (key) => observed.get(key),
    getDispatchDelayMs: (_key, desired) => (desired === "archived" ? 250 : 0),
    shouldHoldOnError: (error) => error instanceof TransientError,
    apply: async (key, target) => {
      rpcLog.push({ kind: "single", entries: [{ key, target }] });
      observed.set(key, target);
    },
    onError: (key, desired, error, meta) => {
      errors.push({ key, desired, error, meta });
    },
    onConverged: (key, state, meta) => {
      converged.push({ key, state, meta });
    },
    ...overrides,
  });

  return { observed, rpcLog, errors, converged, reconciler };
}

describe("DesiredStateReconciler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("collapses a toggle back to observed within the grace window with 0 RPCs", () => {
    const { observed, rpcLog, converged, reconciler } = createHarness();
    observed.set("a1", "active");

    const notifications: number[] = [];
    const unsubscribe = reconciler.subscribe(() => {
      notifications.push(reconciler.getSnapshot().size);
    });

    reconciler.setDesired("a1", "archived");
    expect(reconciler.getEntry("a1")).toMatchObject({
      desired: "archived",
      phase: "scheduled",
      inFlightTarget: null,
    });

    vi.advanceTimersByTime(150);
    reconciler.setDesired("a1", "active");

    expect(reconciler.getEntry("a1")).toBeUndefined();
    expect(reconciler.getSnapshot().size).toBe(0);
    expect(converged).toEqual([{ key: "a1", state: "active", meta: undefined }]);
    expect(notifications).toEqual([1, 0]);

    vi.advanceTimersByTime(500);
    expect(rpcLog).toEqual([]);
    unsubscribe();
    reconciler.dispose();
  });

  it("bounds N rapid toggles straddling an in-flight RPC to at most 2 serialized RPCs", async () => {
    const inFlight: Array<{
      key: string;
      target: ArchiveState;
      resolve: () => void;
    }> = [];
    const concurrentKeys = new Set<string>();
    let maxConcurrentPerKey = 0;

    const { observed, rpcLog, reconciler } = createHarness({
      apply: (key, target) => {
        if (concurrentKeys.has(key)) {
          maxConcurrentPerKey = Math.max(maxConcurrentPerKey, 2);
        } else {
          concurrentKeys.add(key);
          maxConcurrentPerKey = Math.max(maxConcurrentPerKey, 1);
        }
        rpcLog.push({ kind: "single", entries: [{ key, target }] });
        return new Promise<void>((resolve) => {
          inFlight.push({
            key,
            target,
            resolve: () => {
              concurrentKeys.delete(key);
              observed.set(key, target);
              resolve();
            },
          });
        });
      },
    });
    observed.set("a1", "active");

    // Case 1: burst ends at inFlightTarget ("archived") -> 1 RPC total.
    reconciler.setDesired("a1", "archived", { immediate: true });
    expect(inFlight).toHaveLength(1);
    expect(reconciler.getEntry("a1")).toMatchObject({
      desired: "archived",
      phase: "in_flight",
      inFlightTarget: "archived",
    });

    for (let i = 0; i < 10; i += 1) {
      reconciler.setDesired("a1", i % 2 === 0 ? "active" : "archived");
    }
    // Ends at i=9 -> "archived" (same as inFlightTarget).
    expect(inFlight).toHaveLength(1);
    inFlight[0]!.resolve();
    await reconciler.whenSettled("a1");

    expect(rpcLog).toEqual([{ kind: "single", entries: [{ key: "a1", target: "archived" }] }]);
    expect(reconciler.getEntry("a1")).toBeUndefined();
    expect(maxConcurrentPerKey).toBe(1);

    // Case 2: burst ends at opposite state ("archived" while "active" is in flight) -> 2 serialized RPCs max.
    rpcLog.length = 0;
    inFlight.length = 0;
    reconciler.setDesired("a1", "active", { immediate: true });
    expect(inFlight).toHaveLength(1);

    for (let i = 0; i < 10; i += 1) {
      reconciler.setDesired("a1", i % 2 === 0 ? "archived" : "active");
    }
    // Wait: i=9 is "active"; toggle once more to end at "archived" (opposite of inFlightTarget "active").
    reconciler.setDesired("a1", "archived", { immediate: true });
    expect(inFlight).toHaveLength(1);

    inFlight[0]!.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(inFlight).toHaveLength(2);
    expect(inFlight[1]!.target).toBe("archived");
    inFlight[1]!.resolve();
    await reconciler.whenSettled("a1");

    expect(rpcLog).toEqual([
      { kind: "single", entries: [{ key: "a1", target: "active" }] },
      { kind: "single", entries: [{ key: "a1", target: "archived" }] },
    ]);
    expect(maxConcurrentPerKey).toBe(1);
    expect(reconciler.getEntry("a1")).toBeUndefined();
    reconciler.dispose();
  });

  it("supports batch dispatch with immediate single reopen mid-flight", async () => {
    let resolveBatch!: (failed: ReadonlyMap<string, unknown>) => void;
    const singleCalls: Array<{ key: string; target: ArchiveState }> = [];
    const batchCalls: Array<Array<{ key: string; target: ArchiveState }>> = [];

    const { observed, reconciler } = createHarness({
      apply: async (key, target) => {
        singleCalls.push({ key, target });
        observed.set(key, target);
      },
      applyBatch: (entries) => {
        batchCalls.push(entries.map(({ key, target }) => ({ key, target })));
        return new Promise<ReadonlyMap<string, unknown>>((resolve) => {
          resolveBatch = (failed) => {
            for (const entry of entries) {
              if (!failed.has(entry.key)) {
                observed.set(entry.key, entry.target);
              }
            }
            resolve(failed);
          };
        });
      },
    });
    observed.set("a1", "active");
    observed.set("a2", "active");
    observed.set("a3", "active");

    reconciler.setDesiredBatch(
      [
        { key: "a1", desired: "archived" },
        { key: "a2", desired: "archived" },
        { key: "a3", desired: "archived" },
      ],
      { immediate: true },
    );

    expect(batchCalls).toEqual([
      [
        { key: "a1", target: "archived" },
        { key: "a2", target: "archived" },
        { key: "a3", target: "archived" },
      ],
    ]);

    // Reopen a2 immediately while batch is in flight.
    reconciler.setDesired("a2", "active", { immediate: true });
    expect(reconciler.getEntry("a2")).toMatchObject({
      desired: "active",
      phase: "in_flight",
      inFlightTarget: "archived",
    });
    expect(singleCalls).toEqual([]);

    resolveBatch(new Map());
    await Promise.all([
      reconciler.whenSettled("a1"),
      reconciler.whenSettled("a2"),
      reconciler.whenSettled("a3"),
    ]);

    expect(reconciler.getEntry("a1")).toBeUndefined();
    expect(reconciler.getEntry("a2")).toBeUndefined();
    expect(reconciler.getEntry("a3")).toBeUndefined();
    expect(singleCalls).toEqual([{ key: "a2", target: "active" }]);
    expect(observed.get("a1")).toBe("archived");
    expect(observed.get("a2")).toBe("active");
    expect(observed.get("a3")).toBe("archived");
    reconciler.dispose();
  });

  it("clears overlay and reports error only for explicit failedAgents in a batch", async () => {
    const partialError = new Error("Agent is locked");
    const { observed, errors, reconciler } = createHarness({
      applyBatch: async (entries) => {
        for (const entry of entries) {
          if (entry.key !== "a2") {
            observed.set(entry.key, entry.target);
          }
        }
        return new Map([["a2", partialError]]);
      },
    });
    observed.set("a1", "active");
    observed.set("a2", "active");
    observed.set("a3", "active");

    reconciler.setDesiredBatch(
      [
        { key: "a1", desired: "archived", meta: { tag: "t1" } },
        { key: "a2", desired: "archived", meta: { tag: "t2" } },
        { key: "a3", desired: "archived", meta: { tag: "t3" } },
      ],
      { immediate: true },
    );

    await Promise.all([
      reconciler.whenSettled("a1"),
      reconciler.whenSettled("a2"),
      reconciler.whenSettled("a3"),
    ]);

    expect(observed.get("a1")).toBe("archived");
    expect(observed.get("a2")).toBe("active");
    expect(observed.get("a3")).toBe("archived");
    expect(reconciler.getSnapshot().size).toBe(0);
    expect(errors).toEqual([
      { key: "a2", desired: "archived", error: partialError, meta: { tag: "t2" } },
    ]);
    reconciler.dispose();
  });

  it("ignores an explicit error from a superseded generation and reconciles to latest desired", async () => {
    let rejectFirst!: (error: Error) => void;
    let calls = 0;
    const { observed, errors, reconciler } = createHarness({
      apply: (key, target) => {
        calls += 1;
        if (calls === 1) {
          return new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          });
        }
        observed.set(key, target);
        return Promise.resolve();
      },
    });
    observed.set("a1", "active");

    reconciler.setDesired("a1", "archived", { immediate: true });
    reconciler.setDesired("a1", "active", { immediate: true });
    rejectFirst(new Error("RPC failed"));

    await reconciler.whenSettled("a1");
    expect(errors).toEqual([]);
    expect(calls).toBe(1);
    expect(reconciler.getEntry("a1")).toBeUndefined();
    reconciler.dispose();
  });

  it("holds overlay on transport timeout and reconciles via observed update or reconnect flush", async () => {
    let failTransient = true;
    const calls: string[] = [];
    const { observed, errors, converged, reconciler } = createHarness({
      apply: async (key, target) => {
        calls.push(`${key}:${target}`);
        if (failTransient) {
          throw new TransientError("Request timed out");
        }
        observed.set(key, target);
      },
    });
    observed.set("a1", "active");
    observed.set("a2", "active");

    reconciler.setDesired("a1", "archived", { immediate: true });
    reconciler.setDesired("a2", "archived", { immediate: true });

    await Promise.resolve();
    await Promise.resolve();

    // Both overlays remain held; no onError invoked.
    expect(errors).toEqual([]);
    expect(reconciler.getEntry("a1")).toMatchObject({ desired: "archived", phase: "scheduled" });
    expect(reconciler.getEntry("a2")).toMatchObject({ desired: "archived", phase: "scheduled" });

    // On reconnect resync: a1 WAS archived on the daemon -> converges with 0 extra RPCs.
    observed.set("a1", "archived");
    reconciler.onObservedChange("a1");
    expect(reconciler.getEntry("a1")).toBeUndefined();
    expect(converged).toContainEqual({ key: "a1", state: "archived", meta: undefined });

    // a2 is still active on the daemon -> flush retries and converges.
    failTransient = false;
    reconciler.onObservedChange("a2");
    expect(reconciler.getEntry("a2")).toMatchObject({ desired: "archived", phase: "scheduled" });

    reconciler.flush();
    await reconciler.whenSettled("a2");
    expect(reconciler.getEntry("a2")).toBeUndefined();
    expect(observed.get("a2")).toBe("archived");
    expect(calls).toEqual(["a1:archived", "a2:archived", "a2:archived"]);
    reconciler.dispose();
  });

  it("flushes scheduled grace-window entries immediately on flush()", async () => {
    const batchCalls: Array<Array<{ key: string; target: ArchiveState }>> = [];
    const { observed, reconciler } = createHarness({
      applyBatch: async (entries) => {
        batchCalls.push(entries.map(({ key, target }) => ({ key, target })));
        for (const entry of entries) {
          observed.set(entry.key, entry.target);
        }
        return new Map();
      },
    });
    observed.set("a1", "active");
    observed.set("a2", "active");

    reconciler.setDesired("a1", "archived");
    reconciler.setDesired("a2", "archived");
    expect(batchCalls).toEqual([]);

    reconciler.flush();
    await Promise.all([reconciler.whenSettled("a1"), reconciler.whenSettled("a2")]);

    expect(batchCalls).toEqual([
      [
        { key: "a1", target: "archived" },
        { key: "a2", target: "archived" },
      ],
    ]);
    reconciler.dispose();
  });

  it("does not prematurely converge Undo on stale observed state when an in-flight archive times out", async () => {
    const calls: string[] = [];
    let failArchiveWithTimeout = true;
    let rejectArchive!: (error: Error) => void;
    let failUnarchiveOffline = true;

    const { observed, errors, reconciler } = createHarness({
      apply: async (key, target) => {
        calls.push(`${key}:${target}`);
        if (target === "archived" && failArchiveWithTimeout) {
          return new Promise<void>((_resolve, reject) => {
            rejectArchive = reject;
          });
        }
        if (target === "active" && failUnarchiveOffline) {
          throw new TransientError("Disconnected");
        }
        observed.set(key, target);
      },
    });
    observed.set("a1", "active");

    // 1. Archive goes in-flight, then Undo switches desired back to active before archive settles.
    reconciler.setDesired("a1", "archived", { immediate: true });
    reconciler.setDesired("a1", "active", { immediate: true });
    expect(reconciler.getEntry("a1")).toMatchObject({
      desired: "active",
      phase: "in_flight",
      inFlightTarget: "archived",
    });

    // 2. Slow archive times out while desired is active. Even though local observed is still active
    //    and unarchive hits offline disconnect, the active overlay stays held rather than dropping.
    rejectArchive(new TransientError("Request timed out"));
    await vi.waitFor(() => {
      expect(reconciler.getEntry("a1")).toMatchObject({ desired: "active", phase: "scheduled" });
    });

    expect(errors).toEqual([]);

    // Late server update arrives from the timed-out archive: overlay still protects active desired state.
    observed.set("a1", "archived");
    reconciler.onObservedChange("a1");
    expect(reconciler.getEntry("a1")).toMatchObject({ desired: "active", phase: "scheduled" });

    // On reconnect flush, unarchive dispatches and settles cleanly.
    failArchiveWithTimeout = false;
    failUnarchiveOffline = false;
    reconciler.flush();
    await reconciler.whenSettled("a1");

    expect(reconciler.getEntry("a1")).toBeUndefined();
    expect(observed.get("a1")).toBe("active");
    expect(calls).toEqual(["a1:archived", "a1:active", "a1:active"]);
    reconciler.dispose();
  });

  it("converges scheduled entry with 0 RPCs when another client updates observed", () => {
    const { observed, rpcLog, converged, reconciler } = createHarness();
    observed.set("a1", "active");

    reconciler.setDesired("a1", "archived");
    expect(reconciler.getEntry("a1")?.phase).toBe("scheduled");

    // Another client archives a1 before our grace timer expires.
    observed.set("a1", "archived");
    reconciler.onObservedChange("a1");

    expect(reconciler.getEntry("a1")).toBeUndefined();
    expect(converged).toEqual([{ key: "a1", state: "archived", meta: undefined }]);

    vi.advanceTimersByTime(500);
    expect(rpcLog).toEqual([]);
    reconciler.dispose();
  });

  it("preserves single-flight when observed updates while an RPC is already in flight", async () => {
    let resolveFirst!: () => void;
    const calls: ArchiveState[] = [];
    const { observed, reconciler } = createHarness({
      apply: (_key, target) => {
        calls.push(target);
        if (calls.length === 1) {
          return new Promise<void>((resolve) => {
            resolveFirst = () => {
              observed.set("a1", target);
              resolve();
            };
          });
        }
        observed.set("a1", target);
        return Promise.resolve();
      },
    });
    observed.set("a1", "active");

    reconciler.setDesired("a1", "archived", { immediate: true });
    // Observed update arrives mid-flight.
    observed.set("a1", "archived");
    reconciler.onObservedChange("a1");
    expect(reconciler.getEntry("a1")?.phase).toBe("in_flight");

    // User immediately reopens while first RPC is still in flight; must queue behind first RPC.
    reconciler.setDesired("a1", "active", { immediate: true });
    expect(calls).toEqual(["archived"]);

    resolveFirst();
    await reconciler.whenSettled("a1");
    expect(calls).toEqual(["archived", "active"]);
    reconciler.dispose();
  });

  it("clears matching entries on clearWhere and resolves whenSettled", async () => {
    let resolveRpc!: () => void;
    const { observed, reconciler } = createHarness({
      apply: () =>
        new Promise<void>((resolve) => {
          resolveRpc = resolve;
        }),
    });
    observed.set("srvA:a1", "active");
    observed.set("srvB:a2", "active");

    reconciler.setDesired("srvA:a1", "archived", { immediate: true });
    reconciler.setDesired("srvB:a2", "archived");

    const settledA = reconciler.whenSettled("srvA:a1");
    reconciler.clearWhere((key) => key.startsWith("srvA:"));

    await settledA;
    expect(reconciler.getEntry("srvA:a1")).toBeUndefined();
    expect(reconciler.getEntry("srvB:a2")).toBeDefined();

    resolveRpc();
    reconciler.dispose();
  });

  it("does not falsely converge when in-flight apply resolves before observed catches up after desire flips back", async () => {
    let resolveFirst!: () => void;
    const calls: ArchiveState[] = [];
    const { observed, reconciler } = createHarness({
      apply: (key, target) => {
        calls.push(target);
        if (calls.length === 1) {
          return new Promise<void>((resolve) => {
            resolveFirst = resolve;
          });
        }
        observed.set(key, target);
        return Promise.resolve();
      },
    });
    observed.set("a1", "active");

    // 1. Toggle active -> archived (in flight), then immediately toggle back to active while observed lags.
    reconciler.setDesired("a1", "archived", { immediate: true });
    reconciler.setDesired("a1", "active", { immediate: true });

    // 2. Archived RPC resolves BEFORE agent_update catches observed up (observed is still "active").
    resolveFirst();
    await reconciler.whenSettled("a1");

    // Must dispatch the reverting "active" RPC rather than falsely converging on stale observed.
    expect(calls).toEqual(["archived", "active"]);
    expect(observed.get("a1")).toBe("active");
    reconciler.dispose();
  });

  it("does not skip reverting RPC when reverting while awaitingObserved is true", async () => {
    const calls: ArchiveState[] = [];
    const { observed, reconciler } = createHarness({
      apply: (key, target) => {
        calls.push(target);
        if (calls.length > 1) {
          observed.set(key, target);
        }
        // First apply resolves before agent_update updates observed -> awaitingObserved = true.
        return Promise.resolve();
      },
    });
    observed.set("a1", "active");

    reconciler.setDesired("a1", "archived", { immediate: true });
    await Promise.resolve();
    await Promise.resolve();
    expect(reconciler.getEntry("a1")).toMatchObject({ desired: "archived", phase: "scheduled" });

    // User reverts back to active before agent_update arrives (observed is still "active").
    reconciler.setDesired("a1", "active", { immediate: true });
    await reconciler.whenSettled("a1");

    // Must dispatch "active" RPC rather than converging with 0 RPCs on stale observed.
    expect(calls).toEqual(["archived", "active"]);
    expect(observed.get("a1")).toBe("active");
    reconciler.dispose();
  });

  it("ignores settlement from an orphaned pre-clearWhere RPC after re-adding the same key", async () => {
    let resolveOrphan!: () => void;
    let rejectOrphan!: (error: Error) => void;
    let resolveCurrent!: () => void;
    let attempt = 0;
    const errors: Array<{ key: string; error: unknown }> = [];
    const observed = new Map<string, ArchiveState>([["srv:a1", "active"]]);

    const reconciler = createDesiredStateReconciler<ArchiveState>({
      getObserved: (key) => observed.get(key),
      apply: (_key, target) => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise<void>((resolve) => {
            resolveOrphan = resolve;
          });
        }
        if (attempt === 3) {
          return new Promise<void>((_resolve, reject) => {
            rejectOrphan = reject;
          });
        }
        return new Promise<void>((resolve) => {
          resolveCurrent = () => {
            observed.set("srv:a1", target);
            resolve();
          };
        });
      },
      onError: (key, _desired, error) => {
        errors.push({ key, error });
      },
    });

    reconciler.setDesired("srv:a1", "archived", { immediate: true });
    reconciler.clearWhere((key) => key === "srv:a1");

    // Re-add the same key cleanly while attempt 1 is still in flight.
    reconciler.setDesired("srv:a1", "archived", { immediate: true });
    expect(attempt).toBe(2);

    resolveOrphan();
    await Promise.resolve();
    await Promise.resolve();
    expect(reconciler.getEntry("srv:a1")?.phase).toBe("in_flight");

    resolveCurrent();
    await reconciler.whenSettled("srv:a1");
    expect(errors).toEqual([]);

    // Same isolation on orphaned rejection.
    observed.set("srv:a1", "active");
    reconciler.setDesired("srv:a1", "archived", { immediate: true });
    reconciler.clearWhere((key) => key === "srv:a1");
    reconciler.setDesired("srv:a1", "archived", { immediate: true });
    expect(attempt).toBe(4);

    rejectOrphan(new Error("orphaned boom"));
    await Promise.resolve();
    await Promise.resolve();
    expect(reconciler.getEntry("srv:a1")?.phase).toBe("in_flight");
    expect(errors).toEqual([]);

    resolveCurrent();
    await reconciler.whenSettled("srv:a1");
    expect(errors).toEqual([]);
    reconciler.dispose();
  });

  it("uses custom isEqual for desired vs in-flight target comparisons", async () => {
    interface BoxedState {
      value: "open" | "closed";
    }
    let resolveFirst!: () => void;
    const calls: string[] = [];
    const observed = new Map<string, BoxedState>([["k1", { value: "closed" }]]);

    const reconciler = createDesiredStateReconciler<BoxedState>({
      getObserved: (key) => observed.get(key),
      isEqual: (a, b) => a.value === b.value,
      apply: (key, target) => {
        calls.push(target.value);
        if (calls.length === 1) {
          return new Promise<void>((resolve) => {
            resolveFirst = () => {
              observed.set(key, target);
              resolve();
            };
          });
        }
        observed.set(key, target);
        return Promise.resolve();
      },
    });

    reconciler.setDesired("k1", { value: "open" }, { immediate: true });
    // Distinct object reference, equal logical state: should treat as matching target on settle.
    reconciler.setDesired("k1", { value: "open" }, { immediate: true });
    resolveFirst();
    await reconciler.whenSettled("k1");

    expect(calls).toEqual(["open"]);
    reconciler.dispose();
  });

  it("runs recoverOnError once for batch timeouts, converges applied keys, and retries only remaining keys", async () => {
    const observed = new Map<string, ArchiveState>([
      ["a1", "active"],
      ["a2", "active"],
      ["a3", "active"],
    ]);
    const batchCalls: string[][] = [];
    const errors: Array<{ key: string; error: unknown }> = [];
    let recoverCalls = 0;
    let sharedRecovery: Promise<void> | null = null;
    let recoverDeferred!: () => void;

    const reconciler = createDesiredStateReconciler<ArchiveState>({
      getObserved: (key) => observed.get(key),
      recoverOnError: (error) => {
        if (!(error instanceof TransientError)) return undefined;
        recoverCalls += 1;
        sharedRecovery ??= new Promise<void>((resolve) => {
          recoverDeferred = () => {
            // Simulate daemon having actually applied a1 while a2 & a3 remained active.
            observed.set("a1", "archived");
            reconciler.onObservedChange("a1");
            resolve();
          };
        });
        return sharedRecovery;
      },
      apply: async () => undefined,
      applyBatch: async (items) => {
        batchCalls.push(items.map((item) => item.key));
        const failed = new Map<string, unknown>();
        if (batchCalls.length === 1) {
          for (const item of items) {
            failed.set(item.key, new TransientError("Request timed out"));
          }
          return failed;
        }
        for (const item of items) {
          if (item.key === "a3") {
            failed.set(item.key, new TransientError("Still timing out"));
          } else {
            observed.set(item.key, item.target);
          }
        }
        return failed;
      },
      onError: (key, _desired, error) => {
        errors.push({ key, error });
      },
    });

    reconciler.setDesiredBatch(
      [
        { key: "a1", desired: "archived" },
        { key: "a2", desired: "archived" },
        { key: "a3", desired: "archived" },
      ],
      { immediate: true },
    );

    await vi.waitFor(() => expect(recoverCalls).toBe(3));
    expect(reconciler.getEntry("a1")?.phase).toBe("scheduled");
    expect(reconciler.getEntry("a2")?.phase).toBe("scheduled");

    recoverDeferred();
    await Promise.all([
      reconciler.whenSettled("a1"),
      reconciler.whenSettled("a2"),
      reconciler.whenSettled("a3"),
    ]);

    expect(batchCalls).toEqual([
      ["a1", "a2", "a3"],
      ["a2", "a3"],
    ]);
    expect(observed.get("a1")).toBe("archived");
    expect(observed.get("a2")).toBe("archived");
    expect(errors.map((e) => e.key)).toEqual(["a3"]);
    reconciler.dispose();
  });
});
