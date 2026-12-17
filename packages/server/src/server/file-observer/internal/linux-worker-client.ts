import { Worker } from "node:worker_threads";
import type {
  BackendDiagnostics,
  CreateObservationBackend,
  ObservationBackend,
  ObservationHost,
  ObserverMetrics,
} from "./contracts.js";
import {
  deserializeError,
  type FromLinuxWatchWorker,
  type LinuxWatchWorkerSync,
  type ToLinuxWatchWorker,
} from "./linux-worker-protocol.js";
import { createObserverMetrics } from "./service.js";

// After the watcher thread dies, new observations fail fast for this long instead of starting a
// thread per attempt. Callers already fall back to polling on a failed observation.
const RESPAWN_COOLDOWN_MS = 30_000;

/** The part of a worker thread the client uses; tests substitute their own. */
export interface LinuxWatchWorkerHandle {
  postMessage(message: ToLinuxWatchWorker): void;
  on(
    event: "message",
    listener: (message: FromLinuxWatchWorker) => void
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
  unref(): void;
}

export interface LinuxWatchWorkerClientOptions {
  createWorker?: () => LinuxWatchWorkerHandle;
  now?: () => number;
  maxWatchedDirectories?: number;
}

export class LinuxWatchWorkerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LinuxWatchWorkerUnavailableError";
  }
}

function createDefaultWorker(): LinuxWatchWorkerHandle {
  if (!import.meta.url.endsWith(".ts")) {
    return new Worker(new URL("./linux-worker.js", import.meta.url));
  }
  // From source (tests, `npm run dev`) the entry and its imports go through tsx, since Node's
  // own type stripping rejects parameter properties.
  const entry = new URL("./linux-worker.ts", import.meta.url).href;
  const tsx = import.meta.resolve("tsx/esm/api");
  const bootstrap = `import { tsImport } from ${JSON.stringify(
    tsx
  )}; await tsImport(${JSON.stringify(entry)}, ${JSON.stringify(entry)});`;
  return new Worker(
    new URL(`data:text/javascript,${encodeURIComponent(bootstrap)}`)
  );
}

const EMPTY_DIAGNOSTICS: BackendDiagnostics = {
  nativeHandleCount: 0,
  nativeTrackedFileCount: 0,
  pendingReconciliationWorkCount: 0,
  pendingClassificationCount: 0,
  reconciliationInFlight: false,
};

interface PendingRequest {
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Runs the Linux directory watcher on one worker thread shared by every observation, so no
 * fs.watch() or directory walk of a workspace runs on the daemon's main thread.
 */
export class LinuxWatchWorkerClient {
  private worker: LinuxWatchWorkerHandle | null = null;
  private readonly backends = new Map<number, WorkerBackend>();
  private readonly requests = new Map<number, PendingRequest>();
  private nextId = 1;
  private nextRequestId = 1;
  private unavailableUntil = 0;
  private readonly createWorker: () => LinuxWatchWorkerHandle;
  private readonly now: () => number;

  constructor(private readonly options: LinuxWatchWorkerClientOptions = {}) {
    this.createWorker = options.createWorker ?? createDefaultWorker;
    this.now = options.now ?? Date.now;
  }

  readonly createBackend: CreateObservationBackend = (host) =>
    new WorkerBackend(this, host);

  /** Whether a watcher thread is running. */
  get running(): boolean {
    return this.worker !== null;
  }

  register(backend: WorkerBackend): number {
    const id = this.nextId++;
    this.backends.set(id, backend);
    return id;
  }

  get maxWatchedDirectories(): number | undefined {
    return this.options.maxWatchedDirectories;
  }

  request(
    message: DistributiveOmit<ToLinuxWatchWorker, "requestId">
  ): Promise<void> {
    const worker = this.ensureWorker();
    const requestId = this.nextRequestId++;
    return new Promise<void>((resolve, reject) => {
      this.requests.set(requestId, { resolve, reject });
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- not a window
      worker.postMessage({ ...message, requestId } as ToLinuxWatchWorker);
    });
  }

  release(id: number): void {
    this.backends.delete(id);
    this.stopWhenIdle();
  }

  private stopWhenIdle(): void {
    if (this.backends.size > 0 || this.requests.size > 0 || !this.worker)
      return;
    const worker = this.worker;
    this.worker = null;
    void worker.terminate().catch(() => undefined);
  }

  private ensureWorker(): LinuxWatchWorkerHandle {
    if (this.worker) return this.worker;
    if (this.now() < this.unavailableUntil) {
      throw new LinuxWatchWorkerUnavailableError(
        "File watcher thread exited recently; not restarting it yet"
      );
    }
    const worker = this.createWorker();
    this.worker = worker;
    // The thread must never keep the daemon alive on its own.
    worker.unref();
    worker.on("message", (message) => {
      if (this.worker === worker) this.dispatch(message);
    });
    worker.on("error", (error) => this.handleExit(worker, error));
    worker.on("exit", (code) =>
      this.handleExit(
        worker,
        new Error(`File watcher thread exited with code ${code}`)
      )
    );
    return worker;
  }

  private dispatch(message: FromLinuxWatchWorker): void {
    const backend = this.backends.get(message.id);
    backend?.sync(message);
    switch (message.type) {
      case "reply": {
        const request = this.requests.get(message.requestId);
        this.requests.delete(message.requestId);
        if (!request) return;
        if (message.error) request.reject(deserializeError(message.error));
        else request.resolve();
        this.stopWhenIdle();
        return;
      }
      case "events":
        backend?.deliver(message.events);
        return;
      case "failed":
        backend?.fail(deserializeError(message.error));
        return;
      case "sync":
        return;
    }
  }

  private handleExit(worker: LinuxWatchWorkerHandle, cause: Error): void {
    // A terminated thread was released on purpose, and a replaced one is no longer ours.
    if (this.worker !== worker) return;
    this.worker = null;
    this.unavailableUntil = this.now() + RESPAWN_COOLDOWN_MS;
    void worker.terminate().catch(() => undefined);
    const error = new LinuxWatchWorkerUnavailableError(
      `File watcher thread failed: ${cause.message}`
    );
    const requests = [...this.requests.values()];
    this.requests.clear();
    const backends = [...this.backends.values()];
    this.backends.clear();
    for (const request of requests) request.reject(error);
    for (const backend of backends) backend.fail(error);
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

class WorkerBackend implements ObservationBackend {
  private id: number | null = null;
  private diagnostics: BackendDiagnostics = EMPTY_DIAGNOSTICS;
  private lastMetrics: ObserverMetrics = createObserverMetrics();
  private closePromise: Promise<void> | null = null;
  private dead = false;

  constructor(
    private readonly client: LinuxWatchWorkerClient,
    private readonly host: ObservationHost
  ) {}

  async start(): Promise<void> {
    if (!this.host.isActive()) return;
    const id = this.client.register(this);
    this.id = id;
    try {
      await this.client.request({
        type: "start",
        id,
        root: this.host.root,
        precision: this.host.precision,
        ignoredRoots: this.host.ignoredRoots?.() ?? [],
        maxWatchedDirectories: this.client.maxWatchedDirectories,
      });
    } catch (error) {
      this.dead = true;
      this.client.release(id);
      throw error;
    }
  }

  async updateIgnore(): Promise<void> {
    if (this.id === null || this.dead) return;
    await this.client.request({
      type: "updateIgnore",
      id: this.id,
      ignoredRoots: this.host.ignoredRoots?.() ?? [],
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = this.finishClose();
    return this.closePromise;
  }

  getDiagnostics(): BackendDiagnostics {
    return this.diagnostics;
  }

  sync(message: LinuxWatchWorkerSync): void {
    const metrics = this.host.metrics;
    for (const key of Object.keys(message.metrics) as Array<
      keyof ObserverMetrics
    >) {
      const next = message.metrics[key];
      if (key === "lastReconciliationDurationMs") {
        if (next !== this.lastMetrics[key]) metrics[key] = next;
      } else if (key === "maxReconciliationDurationMs") {
        metrics[key] = Math.max(metrics[key], next);
      } else {
        metrics[key] += next - this.lastMetrics[key];
      }
    }
    this.lastMetrics = message.metrics;
    this.diagnostics = message.diagnostics;
  }

  deliver(
    events: Array<{ type: "create" | "update" | "delete"; path: string }>
  ): void {
    for (const event of events) this.host.queueEvent(event.type, event.path);
  }

  fail(error: Error): void {
    if (this.dead) return;
    this.dead = true;
    this.diagnostics = EMPTY_DIAGNOSTICS;
    if (this.id !== null) this.client.release(this.id);
    this.host.fail(error);
  }

  private async finishClose(): Promise<void> {
    const id = this.id;
    if (id === null) return;
    if (!this.dead) {
      this.dead = true;
      try {
        await this.client.request({ type: "close", id });
      } catch {
        // The thread is gone, and its watchers with it.
      }
    }
    this.diagnostics = EMPTY_DIAGNOSTICS;
    this.client.release(id);
  }
}
