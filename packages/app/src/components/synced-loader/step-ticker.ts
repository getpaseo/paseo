import { getSyncedLoaderStep, getSyncedLoaderStepRemainingMs } from "./state";

/**
 * Publishes the loader's step each time it changes, and at no other time.
 *
 * The loader has six frames a cycle, so it needs six wake-ups a cycle. Each wake-up reads the wall
 * clock and sleeps until the next step is due, which keeps a late timer from pushing every later
 * step back and keeps every loader in the app on the same step.
 */
export interface SyncedLoaderStepTicker {
  /** Ticks until the returned function is called. Publishes the current step at once. */
  run(): () => void;
}

export function createSyncedLoaderStepTicker(
  publish: (step: number) => void,
): SyncedLoaderStepTicker {
  let runners = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function tick(): void {
    const nowMs = Date.now();
    publish(getSyncedLoaderStep(nowMs));
    timer = setTimeout(tick, getSyncedLoaderStepRemainingMs(nowMs));
  }

  return {
    run() {
      runners += 1;
      if (timer === null) {
        tick();
      }
      return () => {
        runners -= 1;
        if (runners === 0 && timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
      };
    },
  };
}
