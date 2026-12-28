import type { AfterPaintScheduler } from "@/utils/after-paint-scheduler";

/** Holds scheduled work until `run()`, which stands in for the frame reaching the screen. */
export function createManualAfterPaintScheduler(): AfterPaintScheduler & {
  run: () => void;
  scheduledCount: () => number;
} {
  let callbacks: Array<() => void> = [];
  return {
    schedule: (callback) => {
      callbacks.push(callback);
      return () => {
        callbacks = callbacks.filter((candidate) => candidate !== callback);
      };
    },
    run: () => {
      const scheduled = callbacks;
      callbacks = [];
      for (const callback of scheduled) callback();
    },
    scheduledCount: () => callbacks.length,
  };
}
