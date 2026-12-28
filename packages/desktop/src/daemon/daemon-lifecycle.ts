/** Runs one app session's daemon starts and stops, one at a time. */
export interface DaemonLifecycle<Status> {
  /** Joins the start in flight, or begins one after earlier stops finish. */
  start(): Promise<Status>;
  /** Cancels the start in flight, whose caller gets `reason` as the error. Later starts may run. */
  cancelStart(reason: string): void;
  /** Cancels the start in flight, then runs `stop` once that start has settled. */
  stop<Result>(stop: () => Promise<Result>): Promise<Result>;
  /** Cancels the start in flight and refuses every later one. Resolves once all work settled. */
  endStarts(): Promise<void>;
  isStarting(): boolean;
}

interface InFlightStart<Status> {
  promise: Promise<Status>;
  abort: AbortController;
}

export function createDaemonLifecycle<Status>(
  runStart: (signal: AbortSignal) => Promise<Status>,
): DaemonLifecycle<Status> {
  // Only a start in flight is shared. A settled one says nothing about the daemon now: it may
  // have failed, or the daemon may have stopped since.
  let inFlightStart: InFlightStart<Status> | null = null;
  let startsEnded = false;
  let settled: Promise<void> = Promise.resolve();

  function enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = settled.then(operation);
    settled = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function runCancellableStart(signal: AbortSignal): Promise<Status> {
    signal.throwIfAborted();
    try {
      return await runStart(signal);
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    }
  }

  function beginStart(): InFlightStart<Status> {
    const abort = new AbortController();
    const promise = enqueue(() => runCancellableStart(abort.signal)).finally(() => {
      if (inFlightStart === started) inFlightStart = null;
    });
    const started = { promise, abort };
    return started;
  }

  function cancelStart(reason: string): void {
    inFlightStart?.abort.abort(new Error(reason));
    inFlightStart = null;
  }

  return {
    cancelStart,
    async start() {
      if (startsEnded) throw new Error("Paseo is quitting, so it cannot start the daemon.");
      inFlightStart ??= beginStart();
      return inFlightStart.promise;
    },
    stop(stop) {
      cancelStart("The daemon start was cancelled by a stop.");
      return enqueue(stop);
    },
    async endStarts() {
      startsEnded = true;
      cancelStart("The daemon start was cancelled because Paseo is quitting.");
      await settled;
    },
    isStarting: () => inFlightStart !== null,
  };
}
