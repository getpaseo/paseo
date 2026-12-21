import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createWatcherLivenessCanary } from "../watcher-liveness-canary.js";
import {
  createFileObserver,
  type FileChange,
  type FileObserver,
  type FileObserverCallback,
  type FileObserverOptions,
  type FileObserverSubscription,
} from "./index.js";
import { createObserverPaths } from "./internal/paths.js";
import { FileObserverService } from "./internal/service.js";

const EVENT_POLL_TIMEOUT_MS = 10_000;

const roots = new Set<string>();
const observers = new Set<FileObserver>();

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([...observers].map((observer) => observer.close()));
  observers.clear();
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
  roots.clear();
});

test("observes nested files while pruning excluded directories", async () => {
  const root = await createRoot();
  const ignored = join(root, "ignored");
  const observed = join(root, "nested");
  await mkdir(ignored);
  await mkdir(observed);
  const canary = createWatcherLivenessCanary(root);
  const events: FileChange[] = [];
  const subscription = await subscribeToFileChanges(
    root,
    (error, batch) => {
      expect(error).toBeNull();
      events.push(...canary.filterEvents(batch));
    },
    { ignore: [ignored] },
  );

  // macOS starts delivering native events asynchronously after subscription.
  await canary.verify();
  events.length = 0;

  await writeFile(join(ignored, "ignored.txt"), "ignored");
  const observedPath = join(observed, "observed.txt");
  await writeFile(observedPath, "observed");

  await expect
    .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toContain(observedPath);
  expect(events.map((event) => event.path)).not.toContain(join(ignored, "ignored.txt"));
  await subscription.unsubscribe();
});

// macOS FSEvents can replay writes made just before the stream starts, so the
// startup contract is only exact on the Linux backend.
test.skipIf(process.platform !== "linux")(
  "subscribing to a populated tree reports only later changes",
  async () => {
    const root = await createRoot();
    for (const directory of ["src", join("src", "nested"), "docs"]) {
      await mkdir(join(root, directory), { recursive: true });
      await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          writeFile(join(root, directory, `existing-${index}.txt`), `${index}`),
        ),
      );
    }
    const events: FileChange[] = [];
    const subscription = await subscribeToFileChanges(root, (error, batch) => {
      expect(error).toBeNull();
      events.push(...batch);
    });

    const laterPath = join(root, "src", "nested", "later.txt");
    await writeFile(laterPath, "later");
    await expect
      .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
      .toContain(laterPath);
    expect(new Set(events.map((event) => event.path))).toEqual(new Set([laterPath]));
    await subscription.unsubscribe();
  },
);

test("covers files populated immediately inside a newly created directory", async () => {
  const root = await createRoot();
  const canary = createWatcherLivenessCanary(root);
  const events: FileChange[] = [];
  const subscription = await subscribeToFileChanges(root, (error, batch) => {
    expect(error).toBeNull();
    events.push(...canary.filterEvents(batch));
  });

  // macOS starts delivering native events asynchronously after subscription.
  await canary.verify();
  events.length = 0;

  const createdDirectory = join(root, "new", "nested");
  await mkdir(createdDirectory, { recursive: true });
  const firstPath = join(createdDirectory, "first.txt");
  await writeFile(firstPath, "first");
  await expect
    .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toContain(firstPath);

  const secondPath = join(createdDirectory, "second.txt");
  await writeFile(secondPath, "second");
  await expect
    .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toContain(secondPath);
  await subscription.unsubscribe();
});

test("re-admits an excluded directory without replacing the subscription", async () => {
  const root = await createRoot();
  const ignored = join(root, "ignored");
  await mkdir(ignored);
  const canary = createWatcherLivenessCanary(root);
  const events: FileChange[] = [];
  const subscription = await subscribeToFileChanges(
    root,
    (error, batch) => {
      expect(error).toBeNull();
      events.push(...canary.filterEvents(batch));
    },
    { ignore: [ignored] },
  );

  // macOS starts delivering native events asynchronously after subscription.
  await canary.verify();
  events.length = 0;

  await subscription.updateIgnore([]);
  const observedPath = join(ignored, "observed.txt");
  await writeFile(observedPath, "observed");
  await expect
    .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toContain(observedPath);
  await subscription.unsubscribe();
});

test("an ignore update is a barrier for later delivery", async () => {
  const root = await createRoot();
  const ignored = join(root, "generated");
  await mkdir(ignored);
  const delivered: FileChange[] = [];
  const deliveredPaths = new Set<string>();
  const subscription = await subscribeToFileChanges(root, (error, events) => {
    expect(error).toBeNull();
    delivered.push(...events);
    for (const event of events) deliveredPaths.add(event.path);
  });

  await Promise.all(
    Array.from({ length: 100 }, (_, index) =>
      writeFile(join(ignored, `before-${index}.txt`), `${index}`),
    ),
  );
  const outsidePaths = Array.from({ length: 1_000 }, (_, index) =>
    join(root, `outside-${index}.txt`),
  );
  await Promise.all([
    Promise.all(outsidePaths.map((path, index) => writeFile(path, `${index}`))),
    subscription.updateIgnore([ignored]),
  ]);
  await expect
    .poll(() => outsidePaths.filter((path) => !deliveredPaths.has(path)), {
      timeout: EVENT_POLL_TIMEOUT_MS,
    })
    .toEqual([]);
  const deliveredAtBarrier = delivered.length;
  await Promise.all(
    Array.from({ length: 100 }, (_, index) =>
      writeFile(join(ignored, `after-${index}.txt`), `${index}`),
    ),
  );
  const sentinel = join(root, "still-observed.txt");
  await writeFile(sentinel, "observed");
  await expect
    .poll(() => deliveredPaths.has(sentinel), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toBe(true);

  expect(
    delivered
      .slice(deliveredAtBarrier)
      .filter((event) => event.path === ignored || event.path.startsWith(`${ignored}${sep}`)),
  ).toEqual([]);
  await subscription.unsubscribe();
}, 20_000);

test("survives atomic replacement and remains observable", async () => {
  const root = await createRoot();
  const target = join(root, "target.txt");
  await writeFile(target, "before");
  const canary = createWatcherLivenessCanary(root);
  const events: FileChange[] = [];
  const subscription = await subscribeToFileChanges(root, (error, batch) => {
    expect(error).toBeNull();
    events.push(...canary.filterEvents(batch));
  });

  // macOS starts delivering native events asynchronously after subscription.
  await canary.verify();
  events.length = 0;

  const replacement = join(root, "replacement.txt");
  await writeFile(replacement, "after");
  await rename(replacement, target);
  await expect
    .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toContain(target);

  events.length = 0;
  await writeFile(target, "again");
  await expect
    .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toContain(target);
  await subscription.unsubscribe();
});

test("classifies a removed file as deleted", async () => {
  const root = await createRoot();
  const target = join(root, "removed.txt");
  await writeFile(target, "before");
  const canary = createWatcherLivenessCanary(root);
  const events: FileChange[] = [];
  const subscription = await subscribeToFileChanges(root, (error, batch) => {
    expect(error).toBeNull();
    events.push(...canary.filterEvents(batch));
  });

  await canary.verify();
  await rm(target);
  // macOS FSEvents can replay the write above as a create after the subscription starts,
  // so the delete is the latest event for the path, not the first. Native recursive delivery
  // can also be coalesced before the backend's deletion audit, hence the longer timeout.
  await expect
    .poll(() => events.findLast((event) => event.path === target)?.type, {
      timeout: EVENT_POLL_TIMEOUT_MS,
    })
    .toBe("delete");
  await subscription.unsubscribe();
});

// inotify names a watched directory's own deletion after the directory, which
// reads like a child of the same name.
test.skipIf(process.platform !== "linux")(
  "reports a removed directory tree at its own paths only",
  async () => {
    const root = await createRoot();
    const removed = join(root, "removed");
    const nested = join(removed, "nested");
    await mkdir(nested, { recursive: true });
    const observer = createObserver();
    const events: FileChange[] = [];
    const subscription = await observer.subscribe(root, (error, batch) => {
      expect(error).toBeNull();
      events.push(...batch);
    });

    await rm(removed, { recursive: true });
    await expect
      .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
      .toEqual(expect.arrayContaining([removed, nested]));
    await expect
      .poll(() => observer.getDiagnostics(), { timeout: EVENT_POLL_TIMEOUT_MS })
      .toMatchObject({
        pendingEventCount: 0,
        pendingReconciliationWorkCount: 0,
        reconciliationInFlightCount: 0,
      });
    expect(new Set(events.map((event) => `${event.type} ${event.path}`))).toEqual(
      new Set([`delete ${removed}`, `delete ${nested}`]),
    );
    await subscription.unsubscribe();
  },
);

test.skipIf(process.platform !== "linux")(
  "reports a file named like its directory when it is created and removed",
  async () => {
    const root = await createRoot();
    const directory = join(root, "same");
    const target = join(directory, "same");
    await mkdir(directory);
    const events: FileChange[] = [];
    const subscription = await subscribeToFileChanges(root, (error, batch) => {
      expect(error).toBeNull();
      events.push(...batch);
    });

    await writeFile(target, "created");
    await expect
      .poll(() => events.find((event) => event.path === target)?.type, {
        timeout: EVENT_POLL_TIMEOUT_MS,
      })
      .toBe("create");
    await rm(target);
    await expect
      .poll(() => events.findLast((event) => event.path === target)?.type, {
        timeout: EVENT_POLL_TIMEOUT_MS,
      })
      .toBe("delete");
    await subscription.unsubscribe();
  },
);

test("observes files moved into the tree with their directory", async () => {
  const root = await createRoot();
  const outside = await createRoot();
  const movedFrom = join(outside, "prepared");
  await mkdir(movedFrom);
  const movedFile = join(movedFrom, "already-written.txt");
  await writeFile(movedFile, "ready");
  const canary = createWatcherLivenessCanary(root);
  const events: FileChange[] = [];
  const subscription = await subscribeToFileChanges(root, (error, batch) => {
    expect(error).toBeNull();
    events.push(...canary.filterEvents(batch));
  });

  // macOS starts delivering native events asynchronously after subscription.
  await canary.verify();
  events.length = 0;

  const movedTo = join(root, "prepared");
  await rename(movedFrom, movedTo);
  // Native recursive backends discover moved directory contents on their quiet audit.
  await expect
    .poll(() => events.map((event) => event.path), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toContain(join(movedTo, "already-written.txt"));
  await subscription.unsubscribe();
});

test("delivers no callbacks after unsubscribe resolves", async () => {
  const root = await createRoot();
  const callback = vi.fn();
  const subscription = await subscribeToFileChanges(root, callback);
  await subscription.unsubscribe();
  await writeFile(join(root, "after-close.txt"), "closed");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(callback).not.toHaveBeenCalled();
});

test("deleting a watched root cannot wedge idempotent unsubscription", async () => {
  const root = await createRoot();
  const subscription = await subscribeToFileChanges(root, () => undefined);
  await rm(root, { recursive: true, force: true });
  await expect(subscription.unsubscribe()).resolves.toBeUndefined();
  await expect(subscription.unsubscribe()).resolves.toBeUndefined();
});

test.runIf(process.platform === "win32").each(["exact", "changes"] as const)(
  "deleting a watched root fails the observation without reporting paths outside the root (precision: %s)",
  async (precision) => {
    const parent = await createRoot();
    const root = join(parent, "root");
    await mkdir(root);
    await writeFile(join(root, "inside.txt"), "inside");
    await writeFile(join(parent, "sibling.txt"), "sibling");
    const events: FileChange[] = [];
    const failure = Promise.withResolvers<Error>();
    const subscription = await subscribeToFileChanges(
      root,
      (error, batch) => {
        if (error) failure.resolve(error);
        events.push(...batch);
      },
      { precision },
    );

    await rm(root, { recursive: true, force: true });
    const error = await failure.promise;

    expect("code" in error ? error.code : undefined).toBe("ENOENT");
    const isInsideRoot = createObserverPaths(process.platform).isInside;
    expect(events.filter((event) => !isInsideRoot(root, event.path))).toEqual([]);
    await subscription.unsubscribe();
  },
);

test("observes a thousand concurrent writes and remains healthy after delete and rename churn", async () => {
  const root = await createRoot();
  const directories = Array.from({ length: 20 }, (_, index) => join(root, `dir-${index}`));
  await Promise.all(directories.map((directory) => mkdir(directory)));
  const paths = Array.from({ length: 1_000 }, (_, index) =>
    join(directories[index % directories.length], `file-${index}.txt`),
  );
  const populatedDirectory = join(root, "populated", "nested");
  const populatedPaths = Array.from({ length: 200 }, (_, index) =>
    join(populatedDirectory, `nested-${index}.txt`),
  );
  const removedPaths = paths.slice(0, 100);
  const moves = directories.slice(0, 10).map((from, index) => ({
    from,
    to: join(root, `renamed-${index}`),
  }));
  const movedPaths = moves.flatMap(({ from, to }) =>
    paths
      .slice(100)
      .filter((path) => dirname(path) === from)
      .map((path) => join(to, basename(path))),
  );
  const sentinel = join(directories[15], "still-observed.txt");
  const population = expectFileChanges(populatedPaths);
  const writes = expectFileChanges(paths);
  const deletions = expectFileChanges(removedPaths, "delete");
  const movedFiles = expectFileChanges(movedPaths);
  const recovery = expectFileChanges([sentinel]);
  const observer = createObserver();
  const subscription = await observer.subscribe(root, (error, events) => {
    expect(error).toBeNull();
    for (const event of events) {
      population.record(event);
      writes.record(event);
      deletions.record(event);
      movedFiles.record(event);
      recovery.record(event);
    }
  });

  await mkdir(populatedDirectory, { recursive: true });
  await Promise.all(populatedPaths.map((path, index) => writeFile(path, `${index}`)));
  await population.complete;

  await Promise.all(paths.map((path, index) => writeFile(path, `${index}`)));
  await writes.complete;

  // The first notice for each write can arrive before its remaining
  // classifications. Drain those deliveries before starting a separate deletion
  // phase, so a late create cannot coalesce with the expected delete as update.
  await expect
    .poll(() => observer.getDiagnostics(), { timeout: EVENT_POLL_TIMEOUT_MS })
    .toMatchObject({
      pendingEventCount: 0,
      pendingClassificationCount: 0,
      reconciliationInFlightCount: 0,
    });

  // Completion still requires the delivered deletion notices.
  await Promise.all(removedPaths.map((path) => rm(path)));
  await deletions.complete;

  await Promise.all(moves.map(({ from, to }) => rename(from, to)));
  await movedFiles.complete;
  await Promise.all(moves.map(({ to }) => rm(to, { recursive: true, force: true })));
  await writeFile(sentinel, "alive");
  await recovery.complete;
  await subscription.unsubscribe();
}, 90_000);

test("unsubscribe cancels reconciliation queued by a write burst", async () => {
  const root = await createRoot();
  const callback = vi.fn();
  const subscription = await subscribeToFileChanges(root, callback);
  await Promise.all(
    Array.from({ length: 1_000 }, (_, index) =>
      writeFile(join(root, `closing-${index}.txt`), `${index}`),
    ),
  );

  await expect(subscription.unsubscribe()).resolves.toBeUndefined();
  const callsAtClose = callback.mock.calls.length;
  await writeFile(join(root, "after-burst-close.txt"), "closed");
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(callback).toHaveBeenCalledTimes(callsAtClose);
}, 20_000);

test("aborting a pending subscription stops its startup scan and rejects", async () => {
  const root = await createRoot();
  // More directories than the Linux backend watches: a scan that keeps walking after the abort
  // fails on the directory limit instead of rejecting with the abort reason.
  await Promise.all(
    Array.from({ length: 80 }, (_, outer) =>
      Promise.all(
        Array.from({ length: 70 }, (__, inner) =>
          mkdir(join(root, `dir-${outer}`, `nested-${inner}`), { recursive: true }),
        ),
      ),
    ),
  );
  const observer = createObserver();
  const controller = new AbortController();
  const reason = new Error("setup deadline passed");
  const callback = vi.fn();

  const subscription = observer.subscribe(root, callback, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort(reason);

  await expect(subscription).rejects.toBe(reason);
  expect(observer.getDiagnostics()).toMatchObject({
    activeObservationCount: 0,
    nativeHandleCount: 0,
    pendingReconciliationWorkCount: 0,
  });
  await writeFile(join(root, "dir-0", "after-abort.txt"), "late");
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(callback).not.toHaveBeenCalled();
}, 20_000);

test.each([false, true])(
  "closing waits for a starting backend to release its watcher (aborted: %s)",
  async (abortBeforeClose) => {
    const root = await createRoot();
    const started = Promise.withResolvers<void>();
    const finishStartup = Promise.withResolvers<void>();
    let watcherOpen = false;
    const observer = new FileObserverService(
      () => ({
        start() {
          watcherOpen = true;
          started.resolve();
          return finishStartup.promise;
        },
        async close() {
          await finishStartup.promise;
          watcherOpen = false;
        },
        async updateIgnore() {},
        getDiagnostics: () => ({
          nativeHandleCount: Number(watcherOpen),
          nativeTrackedFileCount: 0,
          pendingReconciliationWorkCount: 0,
          pendingClassificationCount: 0,
          reconciliationInFlight: false,
        }),
      }),
      createObserverPaths(process.platform),
    );
    const controller = new AbortController();
    const reason = new Error("startup canceled");
    const subscription = observer.subscribe(root, () => {}, { signal: controller.signal });
    const outcome = subscription.catch((error: Error) => error);

    await started.promise;
    if (abortBeforeClose) controller.abort(reason);
    const watcherOpenAfterClose = observer.close().then(() => watcherOpen);

    // Give close a turn to run while the backend is still draining startup.
    await new Promise<void>((resolve) => setImmediate(resolve));
    finishStartup.resolve();

    const subscriptionResult = await outcome;
    expect(await watcherOpenAfterClose).toBe(false);
    expect(subscriptionResult).toEqual(
      abortBeforeClose ? reason : new Error("File observer is closed"),
    );
  },
);

test("a failed root lookup releases the observation", async () => {
  const root = await createRoot();
  const observer = createObserver();

  await expect(observer.subscribe(join(root, "missing"), () => {})).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(observer.getDiagnostics().activeObservationCount).toBe(0);
});

test("aggregate diagnostics return to their lifecycle baseline", async () => {
  const root = await createRoot();
  const observer = createObserver();
  const subscription = await observer.subscribe(root, () => undefined);

  expect(observer.getDiagnostics()).toMatchObject({
    activeObservationCount: 1,
  });
  expect(observer.getDiagnostics().nativeHandleCount).toBeGreaterThan(0);

  await subscription.unsubscribe();
  expect(observer.getDiagnostics()).toMatchObject({
    activeObservationCount: 0,
    nativeHandleCount: 0,
    nativeTrackedFileCount: 0,
    pendingEventCount: 0,
    reconciliationInFlightCount: 0,
  });
});

test("closing the observer service releases every subscription and rejects reuse", async () => {
  const firstRoot = await createRoot();
  const secondRoot = await createRoot();
  const observer = createObserver();
  await observer.subscribe(firstRoot, () => undefined);
  await observer.subscribe(secondRoot, () => undefined);

  await observer.close();

  expect(observer.getDiagnostics()).toEqual({
    activeObservationCount: 0,
    nativeHandleCount: 0,
    nativeTrackedFileCount: 0,
    pendingEventCount: 0,
    pendingReconciliationWorkCount: 0,
    pendingClassificationCount: 0,
    reconciliationInFlightCount: 0,
    reconciliationCount: 0,
    scopedReconciliationCount: 0,
    fullReconciliationCount: 0,
    reconciliationFailureCount: 0,
    observerFailureCount: 0,
    directoryLimitFailureCount: 0,
    nativeEventCount: 0,
    nativeChangeEventCount: 0,
    nativeRenameEventCount: 0,
    nativePathlessEventCount: 0,
    nativeClassificationCount: 0,
    nativeShallowScanCount: 0,
    lastReconciliationDurationMs: 0,
    maxReconciliationDurationMs: 0,
  });
  await expect(observer.subscribe(firstRoot, () => undefined)).rejects.toThrow(
    "File observer is closed",
  );
});

async function subscribeToFileChanges(
  directory: string,
  callback: FileObserverCallback,
  options?: FileObserverOptions,
): Promise<FileObserverSubscription> {
  const observer = createObserver();
  const subscription = await observer.subscribe(directory, callback, options);
  return {
    updateIgnore: (paths) => subscription.updateIgnore(paths),
    unsubscribe: async () => {
      await subscription.unsubscribe();
      await observer.close();
    },
  };
}

function createObserver(): FileObserver {
  const observer = createFileObserver();
  observers.add(observer);
  return observer;
}

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "paseo-file-observer-"));
  roots.add(root);
  return root;
}

function expectFileChanges(paths: string[], type?: FileChange["type"]) {
  const pending = new Set(paths);
  const { promise: complete, resolve } = Promise.withResolvers<void>();
  return {
    complete,
    record(event: FileChange) {
      if (type && event.type !== type) return;
      pending.delete(event.path);
      if (pending.size === 0) resolve();
    },
  };
}
