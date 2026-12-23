import { getSyncedLoaderStep, getSyncedLoaderStepRemainingMs } from "./state";

/**
 * Publishes the loader's step each time it changes, and at no other time.
 *
 * The loader has six frames a cycle, so it needs six wake-ups a cycle. Each wake-up reads the time
 * and sleeps until the next step is due, which keeps a late timer from pushing every later step
 * back. Every loader in the app reads this one ticker, so they all show the same step.
 */
export interface SyncedLoaderStepTicker {
  /**
   * Ticks until the returned function is called. A ticker nobody runs holds its step, and continues
   * from it when it runs again. Publishes the current step at once.
   */
  run(): () => void;
}

export function createSyncedLoaderStepTicker(
  publish: (step: number) => void,
): SyncedLoaderStepTicker {
  let runners = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // How long the ticker has run: up to its latest start, and since.
  let ranMs = 0;
  let startedAtMs = 0;

  function tick(): void {
    const runMs = ranMs + Date.now() - startedAtMs;
    publish(getSyncedLoaderStep(runMs));
    timer = setTimeout(tick, getSyncedLoaderStepRemainingMs(runMs));
  }

  return {
    run() {
      runners += 1;
      if (timer === null) {
        startedAtMs = Date.now();
        tick();
      }
      return () => {
        runners -= 1;
        if (runners === 0 && timer !== null) {
          clearTimeout(timer);
          timer = null;
          ranMs += Date.now() - startedAtMs;
        }
      };
    },
  };
}
