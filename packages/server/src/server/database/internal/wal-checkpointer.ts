import { Worker } from "node:worker_threads";
import type { Logger } from "pino";

const BUSY_TIMEOUT_MS = 5000;
// After a full checkpoint the next write restarts the WAL and syncs its header, on the daemon thread.
// A longer interval means fewer of those syncs, each of which can stall the daemon on a busy disk.
// An OS crash or power loss can drop commits made since the last checkpoint.
const CHECKPOINT_INTERVAL_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
const DEGRADED_FAILURE_THRESHOLD = 5;
const STOP_TIMEOUT_MS = 2000;
const CHECKPOINTER_PRAGMAS = "PRAGMA synchronous = NORMAL; PRAGMA checkpoint_fullfsync = ON";

const RUNNING = 0;
const STOPPING = 1;
const STOPPED = 1;

type WorkerMessage =
  | {
      kind: "failed";
      error: string;
      consecutiveFailures: number;
      nextRetryMs: number;
      degraded: boolean;
      enteredDegraded: boolean;
    }
  | {
      kind: "recovered";
      previousFailures: number;
      wasDegraded: boolean;
    }
  | {
      kind: "fatal";
      error: string;
    };

/**
 * Runs in the worker. It sleeps on the shared state, so `stop` wakes it at once, and needs no
 * event loop: a checkpoint is one synchronous call. Transient checkpoint errors back off up to
 * `maxBackoffMs` and keep retrying instead of exiting permanently, resetting backoff on recovery.
 */
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const state = new Int32Array(workerData.state);
let connection;
try {
  connection = new (process.getBuiltinModule("node:sqlite").DatabaseSync)(workerData.path, {
    timeout: workerData.busyTimeoutMs,
  });
  let pragmasApplied = false;
  let consecutiveFailures = 0;
  let degraded = false;
  let waitMs = workerData.intervalMs;
  while (Atomics.wait(state, 0, ${RUNNING}, waitMs) === "timed-out") {
    try {
      if (!pragmasApplied) {
        connection.exec(workerData.pragmas);
        pragmasApplied = true;
      }
      connection.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
      if (consecutiveFailures > 0) {
        const previousFailures = consecutiveFailures;
        const wasDegraded = degraded;
        consecutiveFailures = 0;
        degraded = false;
        waitMs = workerData.intervalMs;
        parentPort.postMessage({
          kind: "recovered",
          previousFailures,
          wasDegraded,
        });
      } else {
        waitMs = workerData.intervalMs;
      }
    } catch (error) {
      consecutiveFailures += 1;
      waitMs = Math.min(
        workerData.maxBackoffMs,
        workerData.intervalMs * 2 ** Math.min(consecutiveFailures, 20),
      );
      const enteredDegraded = !degraded && consecutiveFailures >= workerData.degradedThreshold;
      if (enteredDegraded) {
        degraded = true;
      }
      parentPort.postMessage({
        kind: "failed",
        error: String(error && error.message ? error.message : error),
        consecutiveFailures,
        nextRetryMs: waitMs,
        degraded,
        enteredDegraded,
      });
    }
  }
} catch (error) {
  parentPort.postMessage({
    kind: "fatal",
    error: String(error && error.message ? error.message : error),
  });
} finally {
  try { connection && connection.close(); } catch {}
  Atomics.store(state, 1, ${STOPPED});
  Atomics.notify(state, 1);
}
`;

export interface WalCheckpointerInput {
  path: string;
  logger: Logger;
  onExit: () => void;
  intervalMs?: number;
  maxBackoffMs?: number;
  degradedThreshold?: number;
  busyTimeoutMs?: number;
}

/**
 * Copies committed WAL pages into the database file from a worker thread. A checkpoint syncs the
 * file to disk, which takes up to a hundred milliseconds; on the daemon thread it would stall the
 * event loop on whichever write crossed SQLite's auto-checkpoint threshold. A passive checkpoint
 * takes no lock a writer needs, so it runs alongside the daemon's writes. While degraded and
 * retrying with backoff, `DaemonDatabase`'s `OFF_THREAD_AUTOCHECKPOINT_BACKSTOP_PAGES` (10,000)
 * bounds WAL growth without handing checkpoints permanently back to the daemon thread.
 */
export class WalCheckpointer {
  private readonly state = new Int32Array(new SharedArrayBuffer(8));
  private readonly worker: Worker;
  private stopped = false;

  /** `onExit` runs when the worker ends before `stop`, so checkpoints have stopped. */
  constructor(input: WalCheckpointerInput) {
    const { logger } = input;
    const intervalMs = input.intervalMs ?? CHECKPOINT_INTERVAL_MS;
    const maxBackoffMs = Math.max(intervalMs, input.maxBackoffMs ?? MAX_BACKOFF_MS);
    const degradedThreshold = Math.max(1, input.degradedThreshold ?? DEGRADED_FAILURE_THRESHOLD);
    this.worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        path: input.path,
        state: this.state.buffer,
        intervalMs,
        maxBackoffMs,
        degradedThreshold,
        busyTimeoutMs: input.busyTimeoutMs ?? BUSY_TIMEOUT_MS,
        pragmas: CHECKPOINTER_PRAGMAS,
      },
      // Node 22 prints an experimental warning when the worker loads node:sqlite; the daemon
      // already printed it once.
      stderr: true,
    });
    this.worker.stderr.resume();
    this.worker.on("message", (message: WorkerMessage) => {
      if (message.kind === "recovered") {
        logger.info(
          {
            previousFailures: message.previousFailures,
            wasDegraded: message.wasDegraded,
            degraded: false,
          },
          "Database WAL checkpointer recovered",
        );
        return;
      }
      if (message.kind === "fatal") {
        logger.warn({ error: message.error }, "Database WAL checkpoint failed");
        return;
      }
      const logFields = {
        error: message.error,
        consecutiveFailures: message.consecutiveFailures,
        nextRetryMs: message.nextRetryMs,
        degraded: message.degraded,
      };
      if (message.enteredDegraded) {
        logger.warn(logFields, "Database WAL checkpointer degraded; continuing with backoff");
      }
      if (!message.degraded || message.enteredDegraded) {
        logger.warn(logFields, "Database WAL checkpoint failed");
      } else {
        logger.info(logFields, "Database WAL checkpoint failed");
      }
    });
    this.worker.on("error", (error) => {
      logger.warn({ err: error }, "Database WAL checkpointer failed");
    });
    this.worker.on("exit", () => {
      if (!this.stopped) input.onExit();
    });
    this.worker.unref();
  }

  /**
   * Stops the worker, blocking until it has closed its connection, for at most two seconds. False
   * when it had not closed by then; it is terminated either way.
   */
  stop(): boolean {
    if (this.stopped) return true;
    this.stopped = true;
    Atomics.store(this.state, 0, STOPPING);
    Atomics.notify(this.state, 0);
    const closed = Atomics.wait(this.state, 1, 0, STOP_TIMEOUT_MS) !== "timed-out";
    void this.worker.terminate();
    return closed;
  }
}
