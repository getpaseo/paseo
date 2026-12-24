export interface AfterPaintScheduler {
  /** Runs `callback` once the frame being built now is on screen. Returns a canceller. */
  schedule: (callback: () => void) => () => void;
}

export const afterPaintScheduler: AfterPaintScheduler = {
  schedule: (callback) => {
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) callback();
      });
      return () => {
        cancelled = true;
      };
    }

    let timeoutId: number | null = null;
    const frameId = window.requestAnimationFrame(() => {
      timeoutId = window.setTimeout(callback, 0);
    });
    return () => {
      window.cancelAnimationFrame(frameId);
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  },
};
