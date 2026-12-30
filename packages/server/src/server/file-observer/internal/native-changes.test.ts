import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { expect, test } from "vitest";
import { createFileObserver, type FileChange } from "../index.js";
import { createNativeChangesBackend } from "./native-changes.js";
import { createObserverPaths } from "./paths.js";

function createHarness() {
  const root = resolve(tmpdir(), "paseo-observer-changes");
  const ignored = join(root, "node_modules");
  const paths = createObserverPaths(process.platform);
  const changes: FileChange[] = [];
  const failures: Error[] = [];
  const notifications = new EventEmitter();
  const backend = createNativeChangesBackend(
    {
      root,
      precision: "changes",
      metrics: {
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
      },
      isActive: () => true,
      isIgnored: (path) => paths.isInside(ignored, path),
      isPathInside: paths.isInside,
      queueEvent: (type, path) => changes.push({ type, path }),
      fail: (error) => failures.push(error),
    },
    (_root, listener) => {
      notifications.on("change", listener);
      notifications.on("emit-error", (error: Error) => notifications.emit("error", error));
      return {
        close: () => notifications.removeAllListeners(),
        on: (event, onError) => notifications.on(event, onError),
      };
    },
  );
  return { root, backend, changes, failures, notifications };
}

test("the changes-only watcher reports named events, drops ignored ones, and turns a dropped burst into a root update", async () => {
  const { root, backend, changes, notifications } = createHarness();
  await backend.start();

  notifications.emit("change", "rename", join("src", "new.ts"));
  notifications.emit("change", "change", join("node_modules", "pkg", "index.js"));
  notifications.emit("change", "change", null);

  expect(changes).toEqual([
    { type: "update", path: join(root, "src", "new.ts") },
    { type: "update", path: root },
  ]);
  // Nothing is inventoried, so no tree size can exceed a limit
  expect(backend.getDiagnostics().nativeTrackedFileCount).toBe(0);
  await backend.close();
  expect(backend.getDiagnostics().nativeHandleCount).toBe(0);
});

test("the changes-only watcher fails the observation when the platform watcher errors", async () => {
  const { backend, failures, notifications } = createHarness();
  await backend.start();
  notifications.emit("emit-error", new Error("watch lost"));
  expect(failures.map((error) => error.message)).toEqual(["watch lost"]);
  await backend.close();
});

test("a changes-precision subscription reports a real write without scanning the tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "paseo-observer-changes-real-"));
  const observer = createFileObserver();
  const written = join(root, "written.txt");
  let seen = false;
  try {
    const subscription = await observer.subscribe(
      root,
      (_error, events) => {
        if (events.some((event) => event.path === written)) seen = true;
      },
      { precision: "changes" },
    );
    // macOS starts delivering FSEvents asynchronously after the watch opens, and this precision
    // has no startup scan to wait on, so the file is rewritten on every poll until an event names it.
    await expect
      .poll(
        async () => {
          await writeFile(written, String(Date.now()));
          return seen;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    expect(observer.getDiagnostics().nativeTrackedFileCount).toBe(0);
    await subscription.unsubscribe();
  } finally {
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});
