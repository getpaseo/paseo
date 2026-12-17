export const HISTORY_START_THRESHOLD_PX = 96;
export const HISTORY_START_SETTLE_RETRY_LIMIT = 24;

export interface HistoryStartPaginationInput {
  distanceFromHistoryStart: number;
  isUnderfilled: boolean;
  hasOlderHistory: boolean;
  isLoadingOlderHistory: boolean;
  isReady: boolean;
  progressKey: string | null;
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
  /** Re-arm the settle pass when a measurable view is not ready yet (e.g. jumps). */
  retrySettleWhenNotReady?: boolean;
}) {
  let state: HistoryStartPaginationState = { status: "dormant", visible: input.initiallyVisible };
  let requestedKey: string | null = null;
  let completed = false;
  let fill = false;
  let generation = 0;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let settleRetries = 0;

  const publish = (status: HistoryStartPaginationState["status"], visible = state.visible) => {
    if (status === state.status && visible === state.visible) return;
    state = { status, visible };
    input.changed(state);
  };
  const clear = () => {
    generation++;
    clearTimeout(timeout);
    timeout = undefined;
    settleRetries = 0;
  };
  const finish = (status: HistoryStartPaginationState["status"]) => {
    clear();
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

  const update = () => {
    const geometry = input.read();
    if (isHistoryStartLoadingOperation(state)) watchProgress(geometry);
    if (!geometry) return;
    if (state.status === "loading") {
      if (!completed) return;
      if (geometry.progressKey !== null && geometry.progressKey !== requestedKey) {
        settleRetries = 0;
        publish("settling");
        input.scheduleSettle();
      } else if (!geometry.hasOlderHistory) {
        finish("dormant");
      }
      return;
    }
    if (state.status === "settling") {
      // Readiness can come back without a resize (panel activation, scroll, prompt jump).
      // Re-arm the settle pass so a pending transition is not stranded.
      settleRetries = 0;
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
    if (!geometry.hasOlderHistory) {
      finish("dormant");
      return;
    }
    if (geometry.isLoadingOlderHistory || geometry.progressKey === null) return;
    fill = geometry.isUnderfilled;
    requestedKey = geometry.progressKey;
    completed = false;
    settleRetries = 0;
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
  return {
    get state() {
      return state;
    },
    update,
    settle(): boolean {
      if (state.status !== "settling") return true;
      const geometry = input.read();
      if (!geometry?.isReady) {
        // A completed request waits for its retained view to become measurable again.
        watchProgress(geometry);
        if (geometry === null || !input.retrySettleWhenNotReady) return true;
        if (settleRetries >= HISTORY_START_SETTLE_RETRY_LIMIT) return true;
        settleRetries += 1;
        return false;
      }
      clear();
      if (fill && !geometry.isUnderfilled) {
        publish("dormant", true);
      } else if (geometry.distanceFromHistoryStart > HISTORY_START_THRESHOLD_PX) {
        publish("ready", true);
      } else if (!geometry.hasOlderHistory) {
        publish("dormant", true);
      } else {
        publish("ready");
        update();
      }
      return true;
    },
    rearm() {
      settleRetries = 0;
      if (state.status === "dormant" || state.status === "failed") publish("ready", true);
      update();
    },
    resetSettleRetry() {
      settleRetries = 0;
    },
    reveal() {
      publish(state.status, true);
    },
    reset(visible: boolean) {
      clear();
      publish("dormant", visible);
    },
    dispose: clear,
  };
}

export function isNativeHistoryVisible(placed: boolean, paginationVisible: boolean): boolean {
  return placed && paginationVisible;
}
