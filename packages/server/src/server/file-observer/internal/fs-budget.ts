/**
 * Caps the `readdir`/`stat` calls one file observer has in flight across all of
 * its roots, so that many roots rewalking or bursting at once cannot fill the
 * libuv threadpool.
 *
 * A permit covers one call and is returned when that call settles, so a holder
 * never waits for a second permit. Walks and live events queue separately: a
 * rewalk of every root does not delay classifying a new event.
 */
export interface FsBudget {
  /** Directory discovery: startup scans, exclusion rewalks and topology repair. */
  readonly walks: FsLane;
  /** Classification of live native events. */
  readonly events: FsLane;
}

export interface FsBudgetLimits {
  walks: number;
  events: number;
}

export interface FsLane {
  /** Runs `call` once a permit is free, or skips it if `signal` aborts first. */
  run<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T | typeof FS_CALL_SKIPPED>;
}

export const FS_CALL_SKIPPED = Symbol("fs-call-skipped");

/** For the one call that must not wait behind queued work. */
export const UNBUDGETED_LANE: FsLane = { run: (_signal, call) => call() };

const DEFAULT_LIMITS: FsBudgetLimits = { walks: 16, events: 16 };

export function createFsBudget(limits: FsBudgetLimits = DEFAULT_LIMITS): FsBudget {
  return { walks: createLane(limits.walks), events: createLane(limits.events) };
}

function createLane(limit: number): FsLane {
  const waiting: (() => void)[] = [];
  let held = 0;

  // Resolves true once a permit is held, false if the signal aborts while queued.
  function acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (held < limit) {
      held += 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = () => {
        signal.removeEventListener("abort", leave);
        resolve(true);
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(grant), 1);
        resolve(false);
      };
      waiting.push(grant);
      signal.addEventListener("abort", leave, { once: true });
    });
  }

  // Hands the permit straight to the oldest waiter.
  function release(): void {
    const next = waiting.shift();
    if (next) {
      next();
      return;
    }
    held -= 1;
  }

  return {
    async run(signal, call) {
      if (!(await acquire(signal))) return FS_CALL_SKIPPED;
      try {
        return await call();
      } finally {
        release();
      }
    },
  };
}
