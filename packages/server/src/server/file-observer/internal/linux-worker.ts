// Worker thread entry that owns every Linux directory watcher. fs.watch() is a synchronous
// inotify_add_watch() that resolves the path on the watched filesystem, and a recursive setup
// makes thousands of them. Run on the daemon's main thread, a slow filesystem (a bind mount
// another process is walking) stalls the event loop for the whole setup. Here it only stalls
// this thread.
import { parentPort } from "node:worker_threads";
import type { FileChangeType } from "../index.js";
import type {
  ObservationBackend,
  ObservationHost,
  ObserverMetrics,
} from "./contracts.js";
import { createLinuxBackend } from "./linux.js";
import {
  serializeError,
  type FromLinuxWatchWorker,
  type ToLinuxWatchWorker,
} from "./linux-worker-protocol.js";
import { createObserverPaths, toError } from "./paths.js";
import { createObserverMetrics } from "./service.js";

const port = parentPort;
if (!port) throw new Error("linux-worker must run in a worker thread");

const paths = createObserverPaths(process.platform);

class WorkerObservation implements ObservationHost {
  readonly metrics: ObserverMetrics = createObserverMetrics();
  readonly backend: ObservationBackend;
  private status: "open" | "failed" | "closed" = "open";
  private matcher;
  private pending: Array<{ type: FileChangeType; path: string }> = [];
  private flushScheduled = false;

  constructor(
    readonly id: number,
    readonly root: string,
    readonly precision: "exact" | "changes",
    ignoredRoots: readonly string[],
    maxWatchedDirectories: number | undefined
  ) {
    this.matcher = paths.createIgnoreMatcher([...ignoredRoots]);
    this.backend = createLinuxBackend(this, paths, undefined, {
      maxWatchedDirectories,
    });
  }

  setIgnoredRoots(ignoredRoots: readonly string[]): void {
    this.matcher = paths.createIgnoreMatcher([...ignoredRoots]);
  }

  isActive(): boolean {
    return this.status === "open";
  }

  isIgnored(path: string): boolean {
    return this.matcher.matches(path);
  }

  isIgnoredRoot(path: string): boolean {
    return this.matcher.matchesExact(path);
  }

  isPathInside(root: string, path: string): boolean {
    return paths.isInside(root, path);
  }

  queueEvent(type: FileChangeType, path: string): void {
    if (!this.isActive() || this.isIgnored(path)) return;
    this.pending.push({ type, path });
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => {
      this.flushScheduled = false;
      if (!this.isActive() || this.pending.length === 0) return;
      const events = this.pending;
      this.pending = [];
      post({ type: "events", events, ...this.sync() });
    });
  }

  fail(error: Error): void {
    if (!this.isActive()) return;
    this.status = "failed";
    this.pending = [];
    post({ type: "failed", error: serializeError(error), ...this.sync() });
    observations.delete(this.id);
    void this.backend.close();
  }

  close(): Promise<void> {
    this.status = "closed";
    this.pending = [];
    return this.backend.close();
  }

  private lastPosted = "";

  sync() {
    const state = {
      id: this.id,
      metrics: { ...this.metrics },
      diagnostics: this.backend.getDiagnostics(),
    };
    this.lastPosted = JSON.stringify(state);
    return state;
  }

  /** Posts the current diagnostics and metrics if they moved since the last message. */
  syncIfChanged(): void {
    if (!this.isActive()) return;
    const state = {
      id: this.id,
      metrics: { ...this.metrics },
      diagnostics: this.backend.getDiagnostics(),
    };
    const signature = JSON.stringify(state);
    if (signature === this.lastPosted) return;
    this.lastPosted = signature;
    post({ type: "sync", ...state });
  }
}

const observations = new Map<number, WorkerObservation>();

// Reconciliation and classification progress changes diagnostics without producing events, and
// the daemon reads diagnostics synchronously. Push any change on a short cadence while an
// observation exists, so an idle observation does not keep reporting work in flight.
const SYNC_INTERVAL_MS = 50;
const syncTimer = setInterval(() => {
  for (const observation of observations.values()) observation.syncIfChanged();
}, SYNC_INTERVAL_MS);
syncTimer.unref();

function post(message: FromLinuxWatchWorker): void {
  port?.postMessage(message);
}

function reply(
  requestId: number,
  id: number,
  error: unknown,
  observation?: WorkerObservation
) {
  const sync = observation?.sync() ?? {
    id,
    metrics: createObserverMetrics(),
    diagnostics: {
      nativeHandleCount: 0,
      nativeTrackedFileCount: 0,
      pendingReconciliationWorkCount: 0,
      pendingClassificationCount: 0,
      reconciliationInFlight: false,
    },
  };
  post({
    type: "reply",
    requestId,
    error: error === null ? null : serializeError(toError(error)),
    ...sync,
  });
}

async function handle(message: ToLinuxWatchWorker): Promise<void> {
  switch (message.type) {
    case "start": {
      const observation = new WorkerObservation(
        message.id,
        message.root,
        message.precision,
        message.ignoredRoots,
        message.maxWatchedDirectories
      );
      observations.set(message.id, observation);
      try {
        await observation.backend.start();
        reply(message.requestId, message.id, null, observation);
      } catch (error) {
        observations.delete(message.id);
        await observation.close().catch(() => undefined);
        reply(message.requestId, message.id, error, observation);
      }
      return;
    }
    case "updateIgnore": {
      const observation = observations.get(message.id);
      if (!observation) {
        reply(message.requestId, message.id, null);
        return;
      }
      observation.setIgnoredRoots(message.ignoredRoots);
      try {
        await observation.backend.updateIgnore();
        reply(message.requestId, message.id, null, observation);
      } catch (error) {
        reply(message.requestId, message.id, error, observation);
      }
      return;
    }
    case "close": {
      const observation = observations.get(message.id);
      observations.delete(message.id);
      await observation?.close().catch(() => undefined);
      reply(message.requestId, message.id, null, observation);
      return;
    }
  }
}

port.on("message", (message: ToLinuxWatchWorker) => {
  void handle(message);
});
