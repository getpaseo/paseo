import type { Dirent } from "node:fs";
import { expect, test, vi } from "vitest";
import { createFileObserver } from "../index.js";
import { createNativeRecursiveBackend } from "./native-recursive.js";
import { createObserverPaths } from "./paths.js";

const { FAKE_ROOT, fakeChildren } = vi.hoisted(() => {
  const root = "/native-scan-budget-root";
  const children: Array<{ name: string; isDirectory: () => boolean }> = [];
  for (let index = 0; index < 200_000; index += 1) {
    children.push({
      name: `file-${String(index).padStart(6, "0")}-payload.txt`,
      isDirectory: () => false,
    });
  }
  return { FAKE_ROOT: root, fakeChildren: children };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: (path: unknown, options: unknown) =>
      path === FAKE_ROOT
        ? Promise.resolve(fakeChildren as unknown as Dirent[])
        : (actual.readdir as (a: unknown, b: unknown) => Promise<unknown>)(path, options),
  };
});

// A wide directory must not rebuild full paths in an unbudgeted second pass:
// every child's full path is built inside the time-sliced loop, so the event
// loop keeps turning while the directory is scanned.
test("wide directory scans the full-path reconstruction inside the scan budget", async () => {
  const paths = createObserverPaths(process.platform);
  const observer = createFileObserver();
  let maxGapMs = 0;
  let lastTick = performance.now();
  let ticking = true;
  const tick = () => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - lastTick);
    lastTick = now;
    if (ticking) setImmediate(tick);
  };
  const backend = createNativeRecursiveBackend(
    {
      root: FAKE_ROOT,
      metrics: observer.getDiagnostics(),
      isActive: () => true,
      isIgnored: () => false,
      isIgnoredRoot: () => false,
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: (error) => {
        throw error;
      },
    },
    paths,
    () => ({ close: () => {}, on: () => {} }),
  );
  try {
    setImmediate(tick);
    await backend.start();
    ticking = false;
    expect(backend.getDiagnostics().nativeTrackedFileCount).toBe(fakeChildren.length);
    // An unbudgeted second pass over 200k children blocks the loop for hundreds
    // of milliseconds; the sliced loop keeps every gap near one slice (~8 ms).
    expect(maxGapMs).toBeLessThan(60);
  } finally {
    ticking = false;
    await backend.close();
    await observer.close();
  }
});
