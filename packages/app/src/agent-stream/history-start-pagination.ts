import { utf8ByteLength } from "@/utils/utf8-byte-length";
import type { StreamItem } from "@/types/stream";
import type { HistoryStartSettleOutcome } from "./history-start-settle-scheduler";

export const HISTORY_START_THRESHOLD_PX = 96;
export const AUTO_LOAD_OLDER_MAX_ITEMS = 400;
export const AUTO_LOAD_OLDER_MAX_BYTES = 512 * 1024;
export const MAX_AUTO_FILL_PAGES = 3;
const ESTIMATE_MAX_DEPTH = 12;

const itemByteEstimates = new WeakMap<StreamItem, number>();

function estimateValueBytes(value: unknown, depth: number): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case "string":
      return utf8ByteLength(value);
    case "number":
      return 8;
    case "boolean":
      return 4;
    case "object": {
      if (value instanceof Date) return 24;
      if (depth >= ESTIMATE_MAX_DEPTH) return 32;
      if (Array.isArray(value)) {
        let bytes = 2;
        for (const entry of value) bytes += estimateValueBytes(entry, depth + 1) + 1;
        return bytes;
      }
      let bytes = 2;
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        bytes += utf8ByteLength(key) + estimateValueBytes(entry, depth + 1) + 2;
      }
      return bytes;
    }
    default:
      return 8;
  }
}

/**
 * Recursive byte estimate for a StreamItem across all fields (UTF-8 string lengths plus fixed
 * primitive estimates and a depth-12 cutoff), memoized per immutable item object.
 */
export function estimateStreamItemBytes(item: StreamItem): number {
  const cached = itemByteEstimates.get(item);
  if (cached !== undefined) return cached;
  const bytes = estimateValueBytes(item, 0);
  itemByteEstimates.set(item, bytes);
  return bytes;
}

/**
 * Returns false once loaded history has reached the bounded auto-load ceiling (row count or
 * estimated bytes across item payloads), so an underfilled split oversized turn stops
 * auto-loading and hands control to the explicit "Load earlier" action.
 */
export function isLoadedHistoryWithinAutoLoadBudget(items: readonly StreamItem[]): boolean {
  if (items.length >= AUTO_LOAD_OLDER_MAX_ITEMS) {
    return false;
  }
  let totalBytes = 0;
  for (const item of items) {
    totalBytes += estimateStreamItemBytes(item);
    if (totalBytes >= AUTO_LOAD_OLDER_MAX_BYTES) {
      return false;
    }
  }
  return true;
}

/**
 * Shared eligibility rule for manual older-history actions ("Load earlier" and "Retry") across
 * web and native strategies, matching `loadManual()`'s readiness check so there is no dead click.
 */
export function canManuallyLoadOlderHistory(input: {
  isAuthoritativeHistoryReady: boolean;
  progressKey: string | null;
}): boolean {
  return input.isAuthoritativeHistoryReady && input.progressKey !== null;
}

export interface HistoryStartPaginationInput {
  distanceFromHistoryStart: number;
  isUnderfilled: boolean;
  hasOlderHistory: boolean;
  isLoadingOlderHistory: boolean;
  isReady: boolean;
  progressKey: string | null;
  /** True when the next load only reveals already-fetched local rows (zero network I/O). */
  isLocalHistoryReveal?: boolean;
  /** False once loaded data reaches the auto-load budget; explicit user clicks still load one page. */
  canAutoLoadOlder?: boolean;
}

export interface HistoryStartPaginationState {
  status: "dormant" | "ready" | "loading" | "settling" | "failed";
  visible: boolean;
}

export function isHistoryStartLoadingOperation(state: HistoryStartPaginationState): boolean {
  return state.status === "loading" || state.status === "settling";
}

/** Owns one pagination operation, including the initial viewport reveal. */
export function createHistoryStartPagination(input: {
  initiallyVisible: boolean;
  read: () => HistoryStartPaginationInput | null;
  load: () => Promise<boolean>;
  changed: (state: HistoryStartPaginationState) => void;
  scheduleSettle: () => void;
}) {
  let state: HistoryStartPaginationState = { status: "dormant", visible: input.initiallyVisible };
  let requestedKey: string | null = null;
  let completed = false;
  let fill = false;
  let manual = false;
  let autoFillPages = 0;
  let generation = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const publish = (status: HistoryStartPaginationState["status"], visible = state.visible) => {
    if (status === state.status && visible === state.visible) return;
    state = { status, visible };
    input.changed(state);
  };
  const clear = () => {
    generation++;
    clearTimeout(timeout);
    timeout = undefined;
  };
  const finish = (status: HistoryStartPaginationState["status"]) => {
    clear();
    manual = false;
    publish(status, true);
  };
  const fail = () => finish("failed");

  const watchProgress = (geometry: HistoryStartPaginationInput | null) => {
    if (completed && !geometry?.isReady) {
      clearTimeout(timeout);
      timeout = undefined;
    } else if (timeout === undefined) {
      const request = generation;
      timeout = setTimeout(() => {
        timeout = undefined;
        // A completed request waits for its retained view to become measurable again.
        // Unfinished requests still time out even while the view is inactive.
        if (request === generation && (!completed || input.read()?.isReady)) fail();
      }, 15_000);
    }
  };

  const startLoad = (
    geometry: HistoryStartPaginationInput,
    options: { isFill: boolean; isManual: boolean },
  ) => {
    fill = options.isFill;
    manual = options.isManual;
    // Count every automatic remote request in one place when it actually starts; local reveals
    // and explicit user clicks ("Load earlier" / "Retry") do not spend the auto-fill budget.
    if (!options.isManual && !geometry.isLocalHistoryReveal) {
      autoFillPages += 1;
    }
    requestedKey = geometry.progressKey;
    completed = false;
    publish("loading");
    const request = ++generation;
    watchProgress(geometry);
    void input.load().then(
      (applied) => {
        if (request !== generation) return undefined;
        if (!applied) {
          fail();
          return undefined;
        }
        completed = true;
        update();
        return undefined;
      },
      () => {
        if (request === generation) fail();
      },
    );
  };

  const canAutoContinue = (geometry: HistoryStartPaginationInput): boolean =>
    geometry.isLocalHistoryReveal === true ||
    (geometry.canAutoLoadOlder !== false && autoFillPages < MAX_AUTO_FILL_PAGES);

  const advanceLoading = (geometry: HistoryStartPaginationInput) => {
    if (!completed) return;
    if (geometry.progressKey !== null && geometry.progressKey !== requestedKey) {
      publish("settling");
      input.scheduleSettle();
    } else if (!geometry.hasOlderHistory) {
      finish("dormant");
    }
  };

  const update = () => {
    const geometry = input.read();
    if (isHistoryStartLoadingOperation(state)) watchProgress(geometry);
    if (!geometry) return;
    if (state.status === "loading") {
      advanceLoading(geometry);
      return;
    }
    if (state.status === "settling") {
      // Readiness can come back without a resize (panel activation, scroll, prompt jump).
      // Re-arm the settle pass so a pending transition is not stranded.
      input.scheduleSettle();
      return;
    }
    if (state.status === "failed" || !geometry.isReady) return;
    const atStart = geometry.distanceFromHistoryStart <= HISTORY_START_THRESHOLD_PX;
    if (state.status === "dormant" && !geometry.isUnderfilled) {
      publish("dormant", true);
      return;
    }
    if (!atStart || (!geometry.isUnderfilled && state.status !== "ready")) return;
    if (!geometry.hasOlderHistory || (geometry.isUnderfilled && !canAutoContinue(geometry))) {
      finish("dormant");
      return;
    }
    if (geometry.isLoadingOlderHistory || geometry.progressKey === null) return;
    startLoad(geometry, { isFill: geometry.isUnderfilled, isManual: false });
  };
  return {
    get state() {
      return state;
    },
    update,
    settle(): HistoryStartSettleOutcome {
      if (state.status !== "settling") return "done";
      const geometry = input.read();
      if (!geometry) {
        // A completed request waits for its retained view to become measurable again.
        watchProgress(geometry);
        return "done";
      }
      if (!geometry.isReady) {
        watchProgress(geometry);
        return "retry";
      }
      const wasManual = manual;
      clear();
      manual = false;
      if (wasManual) {
        publish(
          geometry.distanceFromHistoryStart > HISTORY_START_THRESHOLD_PX ? "ready" : "dormant",
          true,
        );
      } else if (fill && !geometry.isUnderfilled) {
        autoFillPages = 0;
        publish("dormant", true);
      } else if (geometry.distanceFromHistoryStart > HISTORY_START_THRESHOLD_PX) {
        autoFillPages = 0;
        publish("ready", true);
      } else if (!geometry.hasOlderHistory) {
        publish("dormant", true);
      } else if (!canAutoContinue(geometry)) {
        publish("dormant", true);
      } else {
        publish("ready");
        update();
      }
      return "done";
    },
    rearm() {
      const geometry = input.read();
      if (geometry && !geometry.isUnderfilled) autoFillPages = 0;
      if (state.status === "dormant" || state.status === "failed") publish("ready", true);
      update();
    },
    loadManual() {
      if (isHistoryStartLoadingOperation(state)) return;
      const geometry = input.read();
      if (!geometry || !geometry.hasOlderHistory) {
        if (state.status === "failed") publish("dormant", true);
        return;
      }
      if (!geometry.isReady || geometry.isLoadingOlderHistory || geometry.progressKey === null) {
        return;
      }
      publish(state.status, true);
      startLoad(geometry, { isFill: false, isManual: true });
    },
    reveal() {
      publish(state.status, true);
    },
    reset(visible: boolean) {
      clear();
      autoFillPages = 0;
      manual = false;
      publish("dormant", visible);
    },
    dispose: clear,
  };
}

export function isHistoryStartVisible(
  paginationVisible: boolean,
  revealInitialHistory = false,
): boolean {
  return paginationVisible || revealInitialHistory;
}

export function isNativeHistoryVisible(
  placed: boolean,
  paginationVisible: boolean,
  revealInitialHistory = false,
): boolean {
  return placed && isHistoryStartVisible(paginationVisible, revealInitialHistory);
}
