import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import type { FileChange } from "../index.js";
import { FileObservationDirectoryLimitError } from "./errors.js";
import {
  LinuxWatchWorkerClient,
  LinuxWatchWorkerUnavailableError,
  type LinuxWatchWorkerHandle,
} from "./linux-worker-client.js";
import type {
  FromLinuxWatchWorker,
  ToLinuxWatchWorker,
} from "./linux-worker-protocol.js";
import { createObserverPaths } from "./paths.js";
import { createObserverMetrics, FileObserverService } from "./service.js";

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function makeRoot(): Promise<string> {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "linux-worker-client-"))
  );
  roots.push(root);
  return root;
}

function createService(client: LinuxWatchWorkerClient): FileObserverService {
  return new FileObserverService(
    client.createBackend,
    createObserverPaths(process.platform)
  );
}

class FakeWorker extends EventEmitter implements LinuxWatchWorkerHandle {
  readonly messages: ToLinuxWatchWorker[] = [];
  terminated = false;
  autoReply = true;

  postMessage(message: ToLinuxWatchWorker): void {
    this.messages.push(message);
    if (this.autoReply) queueMicrotask(() => this.reply(message));
  }

  reply(message: ToLinuxWatchWorker): void {
    this.send({
      type: "reply",
      requestId: message.requestId,
      error: null,
      id: message.id,
      metrics: createObserverMetrics(),
      diagnostics: {
        nativeHandleCount: 1,
        nativeTrackedFileCount: 0,
        pendingReconciliationWorkCount: 0,
        pendingClassificationCount: 0,
        reconciliationInFlight: false,
      },
    });
  }

  send(message: FromLinuxWatchWorker): void {
    this.emit("message", message);
  }

  async terminate(): Promise<number> {
    this.terminated = true;
    return 0;
  }

  unref(): void {}
}

test("the worker thread reports changes and stops once the last observation closes", async () => {
  const root = await makeRoot();
  const client = new LinuxWatchWorkerClient();
  const service = createService(client);
  const changes: FileChange[] = [];
  const subscription = await service.subscribe(root, (error, events) => {
    if (error) throw error;
    changes.push(...events);
  });
  try {
    expect(client.running).toBe(true);
    await writeFile(join(root, "created.txt"), "x");
    await vi.waitFor(
      () =>
        expect(changes).toContainEqual({
          path: join(root, "created.txt"),
          type: "create",
        }),
      {
        timeout: 5_000,
      }
    );
  } finally {
    await subscription.unsubscribe();
  }
  expect(client.running).toBe(false);
  await service.close();
}, 20_000);

test("a tree over the directory limit fails with the typed error from the worker thread", async () => {
  const root = await makeRoot();
  for (const name of ["a", "b", "c", "d"]) await mkdir(join(root, name));
  const client = new LinuxWatchWorkerClient({ maxWatchedDirectories: 2 });
  const service = createService(client);
  const error = await service.subscribe(root, vi.fn()).then(
    () => null,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(FileObservationDirectoryLimitError);
  expect(client.running).toBe(false);
  await service.close();
}, 20_000);

test("a crashed worker fails its observations and is not restarted during the cooldown", async () => {
  const root = await makeRoot();
  let now = 0;
  const workers: FakeWorker[] = [];
  const client = new LinuxWatchWorkerClient({
    now: () => now,
    createWorker: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    },
  });
  const service = createService(client);
  const callback = vi.fn();
  await service.subscribe(root, callback);
  expect(workers).toHaveLength(1);

  workers[0]?.emit("exit", 1);

  expect(callback).toHaveBeenCalledWith(
    expect.any(LinuxWatchWorkerUnavailableError),
    []
  );
  expect(workers[0]?.terminated).toBe(true);
  expect(client.running).toBe(false);

  // Within the cooldown a new observation fails without starting a thread
  await expect(service.subscribe(root, vi.fn())).rejects.toBeInstanceOf(
    LinuxWatchWorkerUnavailableError
  );
  expect(workers).toHaveLength(1);

  now = 30_000;
  const recovered = await service.subscribe(root, vi.fn());
  expect(workers).toHaveLength(2);
  await recovered.unsubscribe();
  await service.close();
});

test("a worker crash rejects a pending start", async () => {
  const root = await makeRoot();
  const worker = new FakeWorker();
  worker.autoReply = false;
  const client = new LinuxWatchWorkerClient({ createWorker: () => worker });
  const service = createService(client);
  const pending = service.subscribe(root, vi.fn());
  await vi.waitFor(() => expect(worker.messages).toHaveLength(1));

  worker.emit("error", new Error("boom"));

  await expect(pending).rejects.toBeInstanceOf(
    LinuxWatchWorkerUnavailableError
  );
  await service.close();
});

test("closing the observer closes every observation in the worker and terminates it", async () => {
  const first = await makeRoot();
  const second = await makeRoot();
  const worker = new FakeWorker();
  const client = new LinuxWatchWorkerClient({ createWorker: () => worker });
  const service = createService(client);
  await service.subscribe(first, vi.fn());
  await service.subscribe(second, vi.fn());

  await service.close();

  expect(
    worker.messages.filter((message) => message.type === "close")
  ).toHaveLength(2);
  expect(worker.terminated).toBe(true);
  expect(client.running).toBe(false);
});

test("worker events and metrics reach the observation", async () => {
  const root = await makeRoot();
  const worker = new FakeWorker();
  const client = new LinuxWatchWorkerClient({ createWorker: () => worker });
  const service = createService(client);
  const callback = vi.fn();
  const subscription = await service.subscribe(root, callback);
  const start = worker.messages[0];
  if (start?.type !== "start") throw new Error("expected a start message");

  worker.send({
    type: "events",
    id: start.id,
    events: [{ type: "create", path: join(root, "file.ts") }],
    metrics: { ...createObserverMetrics(), nativeEventCount: 3 },
    diagnostics: {
      nativeHandleCount: 5,
      nativeTrackedFileCount: 0,
      pendingReconciliationWorkCount: 0,
      pendingClassificationCount: 0,
      reconciliationInFlight: false,
    },
  });

  await vi.waitFor(() =>
    expect(callback).toHaveBeenCalledWith(null, [
      { path: join(root, "file.ts"), type: "create" },
    ])
  );
  expect(service.getDiagnostics()).toMatchObject({
    nativeEventCount: 3,
    nativeHandleCount: 5,
  });
  await subscription.unsubscribe();
  await service.close();
});

test("a sync from the worker replaces stale diagnostics without any events", async () => {
  const root = await makeRoot();
  const worker = new FakeWorker();
  const client = new LinuxWatchWorkerClient({ createWorker: () => worker });
  const service = createService(client);
  const subscription = await service.subscribe(root, vi.fn());
  const start = worker.messages[0];
  if (start?.type !== "start") throw new Error("expected a start message");
  const diagnostics = {
    nativeHandleCount: 1,
    nativeTrackedFileCount: 0,
    pendingReconciliationWorkCount: 1,
    pendingClassificationCount: 0,
    reconciliationInFlight: true,
  };
  worker.send({
    type: "sync",
    id: start.id,
    metrics: createObserverMetrics(),
    diagnostics,
  });
  expect(service.getDiagnostics()).toMatchObject({
    reconciliationInFlightCount: 1,
  });

  worker.send({
    type: "sync",
    id: start.id,
    metrics: { ...createObserverMetrics(), reconciliationCount: 1 },
    diagnostics: {
      ...diagnostics,
      pendingReconciliationWorkCount: 0,
      reconciliationInFlight: false,
    },
  });

  expect(service.getDiagnostics()).toMatchObject({
    reconciliationInFlightCount: 0,
    pendingReconciliationWorkCount: 0,
    reconciliationCount: 1,
  });
  await subscription.unsubscribe();
  await service.close();
});
