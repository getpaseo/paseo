import { nativeHistoryStartGeometry } from "./native-history-start-geometry";
import { describe, expect, it, vi } from "vitest";
import {
  AUTO_LOAD_OLDER_MAX_BYTES,
  canManuallyLoadOlderHistory,
  createHistoryStartPagination,
  estimateStreamItemBytes,
  isHistoryStartVisible,
  isLoadedHistoryWithinAutoLoadBudget,
  isNativeHistoryVisible,
  MAX_AUTO_FILL_PAGES,
  type HistoryStartPaginationInput,
} from "./history-start-pagination";
import type { StreamItem } from "@/types/stream";
import { createHistoryStartSettleScheduler } from "./history-start-settle-scheduler";

const initial: HistoryStartPaginationInput = {
  distanceFromHistoryStart: 0,
  isUnderfilled: true,
  hasOlderHistory: true,
  isLoadingOlderHistory: false,
  isReady: true,
  progressKey: "20",
};

const WEB_HISTORY_START_SETTLE_MAX_PASSES = 24;

function harness(initiallyVisible = false) {
  let geometry = { ...initial };
  const requests: Array<(value: boolean) => void> = [];
  let settles = 0;
  const pagination = createHistoryStartPagination({
    initiallyVisible,
    read: () => geometry,
    load: () => new Promise<boolean>((resolve) => requests.push(resolve)),
    changed: () => {},
    scheduleSettle: () => {
      settles++;
    },
  });
  return {
    pagination,
    requests,
    get settles() {
      return settles;
    },
    set(patch: Partial<HistoryStartPaginationInput>) {
      geometry = { ...geometry, ...patch };
      pagination.update();
    },
  };
}

describe("history start pagination", () => {
  it("waits for a delayed request and its committed page before settling", async () => {
    const h = harness();
    h.pagination.update();
    h.set({ progressKey: "10" });
    expect(h.settles).toBe(0);
    h.requests[0](true);
    await Promise.resolve();
    expect(h.settles).toBe(1);
    expect(h.pagination.state.visible).toBe(false);
    h.set({ isUnderfilled: false });
    expect(h.pagination.settle()).toBe("done");
    expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
    h.pagination.dispose();
  });
  it("waits for the committed page after a request completes", async () => {
    const h = harness();
    h.pagination.update();
    h.requests[0](true);
    await Promise.resolve();
    expect(h.settles).toBe(0);
    h.set({ progressKey: "10" });
    expect(h.settles).toBe(1);
    h.pagination.dispose();
  });
  it("continues short pages and reveals on exhaustion", async () => {
    const h = harness();
    h.pagination.update();
    h.set({ progressKey: "10" });
    h.requests[0](true);
    await Promise.resolve();
    expect(h.pagination.settle()).toBe("done");
    expect(h.requests).toHaveLength(2);
    h.set({ hasOlderHistory: false });
    h.requests[1](true);
    await Promise.resolve();
    expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
    h.pagination.dispose();
  });
  it("releases a failed or stalled request and allows retry", async () => {
    vi.useFakeTimers();
    const h = harness();
    h.pagination.update();
    vi.advanceTimersByTime(15_000);
    expect(h.pagination.state).toEqual({ status: "failed", visible: true });
    h.pagination.rearm();
    expect(h.requests).toHaveLength(2);
    h.requests[1](false);
    await Promise.resolve();
    expect(h.pagination.state.status).toBe("failed");
    h.pagination.dispose();
    vi.useRealTimers();
  });
  it("keeps visible history visible while filling", () => {
    const h = harness(true);
    h.pagination.update();
    expect(h.pagination.state.visible).toBe(true);
    h.pagination.dispose();
  });
  it("does not load a full viewport until user intent and respects inactive views", () => {
    const h = harness();
    h.set({ isUnderfilled: false });
    expect(h.requests).toHaveLength(0);
    h.set({ isReady: false });
    h.pagination.rearm();
    expect(h.requests).toHaveLength(0);
    h.set({ isReady: true });
    expect(h.requests).toHaveLength(1);
    h.pagination.dispose();
  });
  it("preserves the reading position after an anchored page moves away from the start", async () => {
    const h = harness(true);
    h.set({ isUnderfilled: false });
    h.pagination.rearm();
    h.set({ progressKey: "10", distanceFromHistoryStart: 300 });
    h.requests[0](true);
    await Promise.resolve();
    expect(h.pagination.settle()).toBe("done");
    expect(h.requests).toHaveLength(1);
    h.set({ distanceFromHistoryStart: 0 });
    expect(h.requests).toHaveLength(2);
    h.pagination.dispose();
  });
});

it("ignores a timed-out response after the reader retries", async () => {
  vi.useFakeTimers();
  const h = harness();
  h.pagination.update();
  vi.advanceTimersByTime(15_000);
  h.pagination.rearm();
  h.requests[0](true);
  await Promise.resolve();
  expect(h.pagination.state.status).toBe("loading");
  expect(h.settles).toBe(0);
  h.requests[1](false);
  await Promise.resolve();
  expect(h.pagination.state.status).toBe("failed");
  h.pagination.dispose();
  vi.useRealTimers();
});

it("does not repeat a successful page that made no progress", async () => {
  vi.useFakeTimers();
  const h = harness();
  h.pagination.update();
  h.requests[0](true);
  await Promise.resolve();
  h.pagination.update();
  expect(h.requests).toHaveLength(1);
  vi.advanceTimersByTime(15_000);
  expect(h.pagination.state).toEqual({ status: "failed", visible: true });
  h.pagination.dispose();
  vi.useRealTimers();
});

it("waits until the cursor and active history are available", () => {
  const h = harness();
  h.set({ isReady: false, progressKey: null });
  h.set({ isReady: true, isLoadingOlderHistory: true });
  h.set({ isLoadingOlderHistory: false });
  expect(h.requests).toHaveLength(0);
  h.set({ progressKey: "20" });
  expect(h.requests).toHaveLength(1);
  h.pagination.dispose();
});

it("reveals immediately on exhausted history without offering retry", () => {
  const h = harness();
  h.set({ hasOlderHistory: false });
  expect(h.requests).toHaveLength(0);
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  h.pagination.dispose();
});

it("keeps a settled page pending while its view is inactive", async () => {
  const h = harness();
  h.pagination.update();
  h.set({ progressKey: "10" });
  h.requests[0](true);
  await Promise.resolve();
  h.set({ isReady: false });
  expect(h.pagination.settle()).toBe("retry");
  expect(h.pagination.state.status).toBe("settling");
  expect(h.requests).toHaveLength(1);
  h.set({ isReady: true, isUnderfilled: false });
  expect(h.pagination.settle()).toBe("done");
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  h.pagination.dispose();
});

it("keeps cached history visible after synchronization and subsequent pagination", async () => {
  const h = harness();
  h.pagination.reveal();
  h.pagination.update();
  h.set({ progressKey: "10" });
  h.requests[0](true);
  await Promise.resolve();
  expect(h.pagination.settle()).toBe("done");
  expect(h.pagination.state.visible).toBe(true);
  expect(h.requests).toHaveLength(2);
  h.pagination.dispose();
});

it("shows an underfilled cached chat with older history, and fetches only once synced", () => {
  const h = harness();
  // Painted from cache: history is not authoritative, so the model is not ready.
  h.set({ isReady: false, progressKey: "local:0" });
  // Both list strategies reveal a cached chat on mount.
  h.pagination.reveal();
  h.pagination.update();
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  expect(h.requests).toHaveLength(0);
  h.set({ isReady: true, progressKey: "epoch-1:20:0" });
  expect(h.requests).toHaveLength(1);
  expect(h.pagination.state.visible).toBe(true);
  h.pagination.dispose();
});

it.each([true, false])(
  "handles native padding when short history has older=%s",
  (hasOlderHistory) => {
    const geometry = nativeHistoryStartGeometry({
      contentHeight: 825,
      viewportHeight: 700,
      offsetY: 125,
      topOverlayInset: 123,
    });
    let requests = 0;
    const pagination = createHistoryStartPagination({
      initiallyVisible: false,
      read: () => ({ ...initial, ...geometry, hasOlderHistory }),
      load: () => {
        requests++;
        return new Promise<boolean>(() => {});
      },
      changed: () => {},
      scheduleSettle: () => {},
    });
    pagination.update();
    expect(requests).toBe(hasOlderHistory ? 1 : 0);
    expect(pagination.state.visible).toBe(!hasOlderHistory);
    pagination.dispose();
  },
);

it("uses the forward native list's top edge to request older history", () => {
  let offsetY = 1300;
  let requests = 0;
  const pagination = createHistoryStartPagination({
    initiallyVisible: true,
    read: () => ({
      ...initial,
      ...nativeHistoryStartGeometry({
        contentHeight: 2000,
        viewportHeight: 700,
        offsetY,
        topOverlayInset: 123,
      }),
    }),
    load: () => {
      requests++;
      return new Promise<boolean>(() => {});
    },
    changed: () => {},
    scheduleSettle: () => {},
  });
  pagination.rearm();
  expect(requests).toBe(0);
  offsetY = 155;
  pagination.update();
  expect(requests).toBe(1);
  pagination.dispose();
});

it.each([null, { ...initial, isReady: false }])(
  "resumes a completed page after its view stays inactive beyond the deadline (%j)",
  async (inactive) => {
    vi.useFakeTimers();
    let geometry: HistoryStartPaginationInput | null = { ...initial };
    let complete!: (applied: boolean) => void;
    let requests = 0;
    const pagination = createHistoryStartPagination({
      initiallyVisible: false,
      read: () => geometry,
      load: () => {
        requests++;
        return new Promise<boolean>((resolve) => {
          complete = resolve;
        });
      },
      changed: () => {},
      scheduleSettle: () => {},
    });
    try {
      pagination.update();
      geometry = inactive;
      pagination.update();
      complete(true);
      await Promise.resolve();
      vi.advanceTimersByTime(30_000);
      expect(pagination.state.status).toBe("loading");
      geometry = { ...initial, progressKey: "10" };
      pagination.update();
      expect(pagination.state.status).toBe("settling");
      geometry = inactive;
      pagination.update();
      expect(pagination.settle()).toBe(inactive === null ? "done" : "retry");
      vi.advanceTimersByTime(30_000);
      expect(pagination.state.status).toBe("settling");
      geometry = { ...initial, progressKey: "10" };
      pagination.update();
      expect(pagination.settle()).toBe("done");
      expect(requests).toBe(2);
      expect(pagination.state.status).toBe("loading");
      vi.advanceTimersByTime(15_000);
      expect(pagination.state.status).toBe("failed");
    } finally {
      pagination.dispose();
      vi.useRealTimers();
    }
  },
);

it("holds even cached history through placement and pagination visibility", () => {
  expect(isNativeHistoryVisible(false, true)).toBe(false);
  expect(isNativeHistoryVisible(true, false)).toBe(false);
  expect(isNativeHistoryVisible(true, true)).toBe(true);
});

describe("history start pagination settling recovery", () => {
  function createSettlePaginationHarness(maxPasses?: number) {
    let geometry: HistoryStartPaginationInput | null = { ...initial };
    const frames = new Map<number, () => void>();
    let nextFrameId = 1;
    const requests: Array<(applied: boolean) => void> = [];
    let pagination!: ReturnType<typeof createHistoryStartPagination>;
    const scheduler = createHistoryStartSettleScheduler({
      settleFrames: 2,
      ...(maxPasses === undefined ? {} : { maxPasses }),
      requestFrame(callback) {
        const id = nextFrameId;
        nextFrameId += 1;
        frames.set(id, callback);
        return id;
      },
      cancelFrame: (id) => frames.delete(id),
      isSettling: () => pagination.state.status === "settling",
      isLoading: () => geometry?.isLoadingOlderHistory === true,
      onSettle: () => pagination.settle(),
    });
    pagination = createHistoryStartPagination({
      initiallyVisible: false,
      read: () => geometry,
      load: () => new Promise<boolean>((resolve) => requests.push(resolve)),
      changed: () => {},
      scheduleSettle: () => scheduler.schedule(),
    });
    return {
      pagination,
      requests,
      frames,
      scheduler,
      setGeometry(next: HistoryStartPaginationInput | null, evaluate = true) {
        geometry = next;
        if (evaluate) pagination.update();
      },
      runFrames(count: number) {
        for (let index = 0; index < count; index += 1) {
          const next = frames.entries().next().value as [number, () => void] | undefined;
          if (!next) return;
          frames.delete(next[0]);
          next[1]();
        }
      },
    };
  }

  function createWebPaginationHarness() {
    return createSettlePaginationHarness(WEB_HISTORY_START_SETTLE_MAX_PASSES);
  }

  it("recovers settling automatically when readiness returns without a resize", async () => {
    vi.useFakeTimers();
    const h = createWebPaginationHarness();
    try {
      h.pagination.update();
      h.requests[0](true);
      await Promise.resolve();
      h.setGeometry({ ...initial, progressKey: "10" });
      expect(h.pagination.state.status).toBe("settling");

      // A prompt jump or bottom anchor keeps the geometry present but not ready
      // when the scheduled settle runs.
      h.setGeometry({ ...initial, progressKey: "10", isReady: false });
      h.runFrames(10);
      expect(h.pagination.state.status).toBe("settling");
      expect(h.frames.size).toBeGreaterThan(0);

      vi.advanceTimersByTime(30_000);
      expect(h.pagination.state.status).not.toBe("failed");

      // Readiness returns without a resize and without an external settle() call.
      h.setGeometry({ ...initial, progressKey: "10", isReady: true, isUnderfilled: false }, false);
      h.runFrames(10);

      expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
      vi.advanceTimersByTime(30_000);
      expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
    } finally {
      h.scheduler.cancel();
      h.pagination.dispose();
      vi.useRealTimers();
    }
  });

  it("stops retrying while the view is unmeasurable and resumes when it returns", async () => {
    vi.useFakeTimers();
    const h = createWebPaginationHarness();
    try {
      h.pagination.update();
      h.requests[0](true);
      await Promise.resolve();
      h.setGeometry({ ...initial, progressKey: "10" });
      expect(h.pagination.state.status).toBe("settling");

      h.setGeometry(null);
      h.runFrames(10);
      expect(h.frames.size).toBe(0);
      expect(h.pagination.state.status).toBe("settling");
      vi.advanceTimersByTime(30_000);
      expect(h.pagination.state.status).toBe("settling");

      h.setGeometry({ ...initial, progressKey: "10", isReady: true, isUnderfilled: false });
      h.runFrames(10);
      expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
    } finally {
      h.scheduler.cancel();
      h.pagination.dispose();
      vi.useRealTimers();
    }
  });

  it("stops at the settle retry cap and recovers after an external update", async () => {
    vi.useFakeTimers();
    const h = createWebPaginationHarness();
    const settleSpy = vi.spyOn(h.pagination, "settle");
    try {
      h.pagination.update();
      h.requests[0](true);
      await Promise.resolve();
      h.setGeometry({ ...initial, progressKey: "10" });
      expect(h.pagination.state.status).toBe("settling");

      h.setGeometry({ ...initial, progressKey: "10", isReady: false });
      h.runFrames(400);
      expect(settleSpy).toHaveBeenCalledTimes(WEB_HISTORY_START_SETTLE_MAX_PASSES);
      expect(h.frames.size).toBe(0);
      expect(h.pagination.state.status).toBe("settling");
      vi.advanceTimersByTime(30_000);
      expect(h.pagination.state.status).toBe("settling");

      h.setGeometry({ ...initial, progressKey: "10", isReady: true, isUnderfilled: false });
      h.runFrames(10);
      expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
      vi.advanceTimersByTime(30_000);
      expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
    } finally {
      h.scheduler.cancel();
      h.pagination.dispose();
      vi.useRealTimers();
    }
  });

  it("re-arms the settle retry budget when an external update schedules it after the cap", async () => {
    vi.useFakeTimers();
    const h = createWebPaginationHarness();
    const settleSpy = vi.spyOn(h.pagination, "settle");
    try {
      h.pagination.update();
      h.requests[0](true);
      await Promise.resolve();
      h.setGeometry({ ...initial, progressKey: "10" });
      h.setGeometry({ ...initial, progressKey: "10", isReady: false });
      h.runFrames(400);
      expect(settleSpy).toHaveBeenCalledTimes(WEB_HISTORY_START_SETTLE_MAX_PASSES);
      expect(h.frames.size).toBe(0);

      h.pagination.update();
      h.runFrames(10);
      expect(settleSpy.mock.calls.length).toBeGreaterThan(WEB_HISTORY_START_SETTLE_MAX_PASSES);
      expect(h.frames.size).toBeGreaterThan(0);
      expect(h.pagination.state.status).toBe("settling");

      h.setGeometry({ ...initial, progressKey: "10", isReady: true, isUnderfilled: false }, false);
      h.runFrames(10);
      expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
    } finally {
      h.scheduler.cancel();
      h.pagination.dispose();
      vi.useRealTimers();
    }
  });

  it("does not reschedule a non-ready settle with the default single-pass scheduler", async () => {
    vi.useFakeTimers();
    const h = createSettlePaginationHarness();
    const settleSpy = vi.spyOn(h.pagination, "settle");
    try {
      h.pagination.update();
      h.requests[0](true);
      await Promise.resolve();
      h.setGeometry({ ...initial, progressKey: "10", isReady: false });
      expect(h.pagination.state.status).toBe("settling");

      h.runFrames(10);

      expect(settleSpy).toHaveBeenCalledTimes(1);
      expect(h.frames.size).toBe(0);
      expect(h.pagination.state.status).toBe("settling");
    } finally {
      h.scheduler.cancel();
      h.pagination.dispose();
      vi.useRealTimers();
    }
  });
});

it("reports retry when a settled view is measurable but not ready", async () => {
  const h = harness();
  h.pagination.update();
  h.requests[0](true);
  await Promise.resolve();
  h.set({ progressKey: "10" });
  expect(h.pagination.state.status).toBe("settling");
  h.set({ isReady: false });
  const settlesBefore = h.settles;

  expect(h.pagination.settle()).toBe("retry");
  expect(h.settles).toBe(settlesBefore);
  expect(h.pagination.state.status).toBe("settling");
  h.pagination.dispose();
});

it("reports done when settle runs outside the settling state", () => {
  const h = harness();
  expect(h.pagination.settle()).toBe("done");
  h.pagination.dispose();
});

it("fails a completed settle after the progress timeout when no settle scheduler runs", async () => {
  vi.useFakeTimers();
  let geometry: HistoryStartPaginationInput = { ...initial };
  let complete!: (applied: boolean) => void;
  const pagination = createHistoryStartPagination({
    initiallyVisible: false,
    read: () => geometry,
    load: () =>
      new Promise<boolean>((resolve) => {
        complete = resolve;
      }),
    changed: () => {},
    scheduleSettle: () => {},
  });
  try {
    pagination.update();
    complete(true);
    await Promise.resolve();
    geometry = { ...geometry, progressKey: "10" };
    pagination.update();
    expect(pagination.state.status).toBe("settling");

    vi.advanceTimersByTime(15_000);
    expect(pagination.state).toEqual({ status: "failed", visible: true });
  } finally {
    pagination.dispose();
    vi.useRealTimers();
  }
});

it("reveals history immediately when revealInitialHistory flips true before pagination latches", () => {
  expect(isHistoryStartVisible(false, false)).toBe(false);
  expect(isHistoryStartVisible(false, true)).toBe(true);
  expect(isHistoryStartVisible(true, false)).toBe(true);

  expect(isNativeHistoryVisible(false, false, true)).toBe(false);
  expect(isNativeHistoryVisible(true, false, false)).toBe(false);
  expect(isNativeHistoryVisible(true, false, true)).toBe(true);
  expect(isNativeHistoryVisible(true, true, false)).toBe(true);
});

it("stops auto-loading an underfilled folded split turn when canAutoLoadOlder is false and supports manual load", async () => {
  const h = harness(false);
  h.set({ isUnderfilled: true, hasOlderHistory: true, canAutoLoadOlder: false });
  expect(h.requests).toHaveLength(0);
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });

  // Manual click loads exactly one page and does not loop afterward.
  h.pagination.loadManual();
  expect(h.requests).toHaveLength(1);
  expect(h.pagination.state.status).toBe("loading");
  h.set({ progressKey: "10" });
  h.requests[0]!(true);
  await Promise.resolve();
  expect(h.pagination.settle()).toBe("done");
  expect(h.requests).toHaveLength(1);
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  h.pagination.dispose();
});

it("recovers from a failed manual load via a subsequent manual retry", async () => {
  const h = harness(true);
  h.set({ isUnderfilled: true, hasOlderHistory: true, canAutoLoadOlder: false });
  h.pagination.loadManual();
  expect(h.requests).toHaveLength(1);
  h.requests[0]!(false);
  await Promise.resolve();
  expect(h.pagination.state).toEqual({ status: "failed", visible: true });

  h.pagination.loadManual();
  expect(h.requests).toHaveLength(2);
  expect(h.pagination.state.status).toBe("loading");
  h.set({ progressKey: "10" });
  h.requests[1]!(true);
  await Promise.resolve();
  expect(h.pagination.settle()).toBe("done");
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  h.pagination.dispose();
});

it("safely no-ops manual load while history is painted without an authoritative cursor", () => {
  const h = harness(true);
  h.set({ isReady: false, progressKey: null, hasOlderHistory: true, canAutoLoadOlder: false });
  h.pagination.loadManual();
  expect(h.requests).toHaveLength(0);
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  h.pagination.dispose();
});

it("shares manual load eligibility across host sync and cursor presence", () => {
  expect(
    canManuallyLoadOlderHistory({ isAuthoritativeHistoryReady: false, progressKey: "epoch:1" }),
  ).toBe(false);
  expect(
    canManuallyLoadOlderHistory({ isAuthoritativeHistoryReady: true, progressKey: null }),
  ).toBe(false);
  expect(
    canManuallyLoadOlderHistory({ isAuthoritativeHistoryReady: true, progressKey: "epoch:1" }),
  ).toBe(true);
});

async function completePendingRequest(
  h: ReturnType<typeof harness>,
  requestIndex: number,
  patch: Partial<HistoryStartPaginationInput>,
) {
  const settlesBefore = h.settles;
  h.set(patch);
  h.requests[requestIndex]!(true);
  await vi.waitFor(() => expect(h.settles).toBeGreaterThan(settlesBefore));
  expect(h.pagination.settle()).toBe("done");
}

it("runs exactly MAX_AUTO_FILL_PAGES remote loads on an underfilled viewport and stops before a fourth", async () => {
  const h = harness(false);
  h.pagination.update();
  for (let page = 1; page <= MAX_AUTO_FILL_PAGES; page += 1) {
    expect(h.requests).toHaveLength(page);
    await completePendingRequest(h, page - 1, { progressKey: `page-${page}` });
  }
  expect(h.requests).toHaveLength(MAX_AUTO_FILL_PAGES);
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });

  // Stray upward wheel rearm on an already-capped underfilled view does not trigger a 4th load.
  h.pagination.rearm();
  expect(h.requests).toHaveLength(MAX_AUTO_FILL_PAGES);
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  h.pagination.dispose();
});

it("caps filled-viewport continuations at MAX_AUTO_FILL_PAGES remote requests and stops before a fourth", async () => {
  const h = harness(true);
  h.set({ isUnderfilled: false, distanceFromHistoryStart: 0 });
  h.pagination.rearm();
  for (let page = 1; page <= MAX_AUTO_FILL_PAGES; page += 1) {
    expect(h.requests).toHaveLength(page);
    await completePendingRequest(h, page - 1, {
      isUnderfilled: false,
      distanceFromHistoryStart: 0,
      progressKey: `filled-page-${page}`,
    });
  }
  expect(h.requests).toHaveLength(MAX_AUTO_FILL_PAGES);
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  h.pagination.dispose();
});

it("does not count local history reveals toward the remote auto-fill page cap", async () => {
  const h = harness(false);
  // Local reveal 1 (free)
  h.set({ isLocalHistoryReveal: true, progressKey: "epoch:60:20" });
  expect(h.requests).toHaveLength(1);
  await completePendingRequest(h, 0, { isLocalHistoryReveal: false, progressKey: "epoch:60:0" });

  // Remote page 1 -> lands with two local reveal steps
  expect(h.requests).toHaveLength(2);
  await completePendingRequest(h, 1, { isLocalHistoryReveal: true, progressKey: "epoch:40:40" });
  expect(h.requests).toHaveLength(3);
  await completePendingRequest(h, 2, { isLocalHistoryReveal: true, progressKey: "epoch:40:20" });
  expect(h.requests).toHaveLength(4);
  await completePendingRequest(h, 3, { isLocalHistoryReveal: false, progressKey: "epoch:40:0" });

  // Remote page 2 and remote page 3 still run (3 local reveals + 3 remote pages = 6 total).
  expect(h.requests).toHaveLength(5);
  await completePendingRequest(h, 4, { isLocalHistoryReveal: false, progressKey: "epoch:20:0" });
  expect(h.requests).toHaveLength(6);
  await completePendingRequest(h, 5, { isLocalHistoryReveal: false, progressKey: "epoch:10:0" });

  // After all 3 remote pages, no 4th remote page starts.
  expect(h.requests).toHaveLength(6);
  expect(h.pagination.state).toEqual({ status: "dormant", visible: true });
  h.pagination.rearm();
  expect(h.requests).toHaveLength(6);
  h.pagination.dispose();
});

it("counts tool_call payload.data bytes toward the auto-load budget instead of only StreamItem.text", () => {
  const bigOutput = "a".repeat(Math.ceil(AUTO_LOAD_OLDER_MAX_BYTES / 4));
  const toolCalls: StreamItem[] = Array.from({ length: 5 }, (_, index) => ({
    kind: "tool_call",
    id: `call-${index}`,
    timestamp: new Date(1000 + index),
    payload: {
      source: "agent",
      data: {
        provider: "claude",
        callId: `call-${index}`,
        name: "Bash",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "cat big.log", output: bigOutput },
      },
    },
  }));

  expect(estimateStreamItemBytes(toolCalls[0]!)).toBeGreaterThanOrEqual(bigOutput.length);
  expect(isLoadedHistoryWithinAutoLoadBudget(toolCalls.slice(0, 2))).toBe(true);
  expect(isLoadedHistoryWithinAutoLoadBudget(toolCalls)).toBe(false);
});
