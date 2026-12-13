import { EventEmitter } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { expect, test } from "vitest";
import { createFileObserver } from "../index.js";
import { createLinuxBackend } from "./linux.js";
import { createObserverPaths } from "./paths.js";

// This backend keeps no file-level inventory and runs no periodic full-tree
// safety audit (see the comment on MAX_QUEUED_CLASSIFICATIONS in linux.ts), so
// a shed classification could never be recovered later the way the native
// backend's directory audit recovers one. Overflow must fail the observation
// loudly instead of silently dropping a create or delete.
test("the linux backend fails the observation when the classification queue overflows", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-classify-"));
  const paths = createObserverPaths(process.platform);
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  let failure: Error | null = null;
  const backend = createLinuxBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isIgnoredRoot: () => false,
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: (error) => {
        // Mirror the real Observation host: a failure ends the subscription,
        // so isActive() must flip immediately and further events must not be
        // processed.
        active = false;
        failure = error;
      },
    },
    paths,
    (_directory, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event: string, onError: (error: Error) => void) => notifications.on(event, onError),
      } as never;
    },
  );
  try {
    await backend.start();
    // Emitted synchronously: no stat can settle before the last event lands,
    // so the queue grows monotonically until it overflows. Once it does,
    // isActive() flips false and the backend's own listener guard skips the
    // rest of the burst, so it's safe to keep emitting unconditionally.
    for (let index = 0; index < 20_000; index += 1) {
      notifications.emit("change", "rename", `module-${index}.js`);
    }
    expect(active).toBe(false);
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.message).toMatch(/exceeded \d+ queued classifications/);
  } finally {
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("an ignore update drains classifications queued below the new excluded root", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-ignore-queue-"));
  const ignored = join(root, "generated");
  await mkdir(ignored);
  const tracked = join(root, "tracked.txt");
  await writeFile(tracked, "tracked");
  // The backend is injected for deterministic queue admission, but its real
  // temporary root uses the host filesystem's path format.
  const paths = createObserverPaths(process.platform);
  let onRootChange: ((eventType: string, filename: string | null) => void) | null = null;
  const observer = createFileObserver();
  let active = true;
  let ignoreGenerated = false;
  const delivered: string[] = [];
  const backend = createLinuxBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: (path) => ignoreGenerated && paths.isInside(ignored, path),
      isIgnoredRoot: (path) => ignoreGenerated && path === ignored,
      isPathInside: paths.isInside,
      queueEvent: (type, path) => {
        if (type === "create") delivered.push(path);
      },
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (directory, listener) => {
      if (directory === root) onRootChange = listener;
      return {
        close: () => {},
        on: () => {},
      } as never;
    },
  );
  try {
    await backend.start();
    delivered.length = 0;
    for (let index = 0; index < 6_000; index += 1) {
      onRootChange?.("rename", `generated/file-${index}.js`);
    }
    onRootChange?.("rename", "tracked.txt");
    expect(backend.getDiagnostics().pendingClassificationCount).toBeGreaterThan(0);
    ignoreGenerated = true;
    await backend.updateIgnore();
    expect(backend.getDiagnostics().pendingClassificationCount).toBeLessThanOrEqual(1);
    await expect.poll(() => delivered.includes(tracked)).toBe(true);
  } finally {
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("scan yields to the event loop and aborts mid-directory when the observation closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-scan-yield-"));
  const totalFiles = 700;
  await Promise.all(
    Array.from({ length: totalFiles }, (_, index) =>
      writeFile(join(root, `file-${index}.txt`), "x"),
    ),
  );
  const paths = createObserverPaths(process.platform);
  const observer = createFileObserver();
  let active = true;
  let inspected = 0;
  let yieldedBeforeFinish = false;
  let scheduledYieldProbe = false;
  const backend = createLinuxBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isIgnoredRoot: () => {
        inspected += 1;
        if (!scheduledYieldProbe && inspected === 260) {
          scheduledYieldProbe = true;
          const until = performance.now() + 15;
          while (performance.now() < until) {
            // busy wait
          }
          setImmediate(() => {
            if (inspected < totalFiles) {
              yieldedBeforeFinish = true;
            }
            active = false;
          });
        }
        return false;
      },
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: (error) => {
        throw error;
      },
    },
    paths,
    () => ({ close: () => {}, on: () => {} }) as never,
  );
  try {
    await backend.start();
    expect(yieldedBeforeFinish).toBe(true);
    expect(inspected).toBeLessThan(totalFiles);
  } finally {
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "a file written into a newly moved directory during a scan yield is not missed",
  async () => {
    const parent = await mkdtemp(join(tmpdir(), "linux-scan-watch-order-"));
    const root = join(parent, "root");
    const staged = join(parent, "staged");
    const moved = join(root, "moved");
    const lateFile = join(moved, "late.txt");
    await mkdir(root);
    await mkdir(staged);
    const totalFiles = 700;
    await Promise.all(
      Array.from({ length: totalFiles }, (_, index) =>
        writeFile(join(staged, `file-${index}.txt`), "x"),
      ),
    );

    const paths = createObserverPaths(process.platform);
    const observer = createFileObserver();
    let active = true;
    const delivered = new Set<string>();
    const movedPrefix = `${moved}${sep}`;
    let inspectedMoved = 0;
    let scheduledLateWrite = false;
    let wroteDuringYield = false;
    const backend = createLinuxBackend(
      {
        root,
        metrics: observer.getDiagnostics(),
        isActive: () => active,
        isIgnored: () => false,
        isIgnoredRoot: (path) => {
          if (path.startsWith(movedPrefix)) {
            inspectedMoved += 1;
            if (!scheduledLateWrite && inspectedMoved === 260) {
              scheduledLateWrite = true;
              const until = performance.now() + 15;
              while (performance.now() < until) {
                // Ensure the next stride boundary exceeds the 8 ms slice budget.
              }
              setImmediate(() => {
                if (inspectedMoved < totalFiles) {
                  wroteDuringYield = true;
                }
                writeFileSync(lateFile, "after-readdir");
              });
            }
          }
          return false;
        },
        isPathInside: paths.isInside,
        queueEvent: (_type, path) => {
          delivered.add(path);
        },
        fail: (error) => {
          throw error;
        },
      },
      paths,
    );

    try {
      await backend.start();
      await rename(staged, moved);
      await expect.poll(() => wroteDuringYield, { timeout: 5_000 }).toBe(true);
      await expect.poll(() => delivered.has(lateFile), { timeout: 2_000 }).toBe(true);
    } finally {
      active = false;
      await backend.close();
      await observer.close();
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "replacing a newly moved directory during its first scan rebinds coverage to the replacement",
  async () => {
    const parent = await mkdtemp(join(tmpdir(), "linux-scan-replace-dir-"));
    const root = join(parent, "root");
    const first = join(parent, "first");
    const second = join(parent, "second");
    const aside = join(parent, "aside");
    const target = join(root, "target");
    await mkdir(root);
    await mkdir(first);
    await mkdir(second);
    const totalFiles = 700;
    await Promise.all(
      Array.from({ length: totalFiles }, (_, index) =>
        writeFile(join(first, `file-${index}.txt`), "x"),
      ),
    );
    await writeFile(join(second, "initial-replacement.txt"), "v1");

    const paths = createObserverPaths(process.platform);
    const observer = createFileObserver();
    let active = true;
    const delivered = new Set<string>();
    const targetPrefix = `${target}${sep}`;
    let inspectedTarget = 0;
    let scheduledSwap = false;
    let swappedDuringYield = false;
    const backend = createLinuxBackend(
      {
        root,
        metrics: observer.getDiagnostics(),
        isActive: () => active,
        isIgnored: () => false,
        isIgnoredRoot: (path) => {
          if (path.startsWith(targetPrefix)) {
            inspectedTarget += 1;
            if (!scheduledSwap && inspectedTarget === 260) {
              scheduledSwap = true;
              const until = performance.now() + 15;
              while (performance.now() < until) {
                // Ensure the next stride boundary exceeds the 8 ms slice budget.
              }
              setImmediate(() => {
                if (inspectedTarget < totalFiles) {
                  swappedDuringYield = true;
                }
                renameSync(target, aside);
                renameSync(second, target);
              });
            }
          }
          return false;
        },
        isPathInside: paths.isInside,
        queueEvent: (_type, path) => {
          delivered.add(path);
        },
        fail: (error) => {
          throw error;
        },
      },
      paths,
    );

    try {
      await backend.start();
      await rename(first, target);
      await expect.poll(() => swappedDuringYield, { timeout: 5_000 }).toBe(true);
      await expect
        .poll(() => backend.getDiagnostics().pendingReconciliationWorkCount, { timeout: 5_000 })
        .toBe(0);
      await expect
        .poll(() => delivered.has(join(target, "initial-replacement.txt")), { timeout: 2_000 })
        .toBe(true);

      const movedAwayEdit = join(aside, "from-moved-away.txt");
      const leakedMovedAwayPath = join(target, "from-moved-away.txt");
      const replacementEdit = join(target, "from-replacement.txt");
      await writeFile(movedAwayEdit, "old-inode");
      await writeFile(replacementEdit, "new-inode");

      await expect.poll(() => delivered.has(replacementEdit), { timeout: 2_000 }).toBe(true);
      expect(delivered.has(leakedMovedAwayPath)).toBe(false);
    } finally {
      active = false;
      await backend.close();
      await observer.close();
      await rm(parent, { recursive: true, force: true });
    }
  },
);

test("parallel directory scanning completes well under deadline under synthetic await latency while bounding concurrency", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-scan-parallel-"));
  const subdirs = 64;
  await Promise.all(
    Array.from({ length: subdirs }, async (_, index) => {
      const dir = join(root, `dir-${index}`);
      await mkdir(dir);
      await writeFile(join(dir, "file.txt"), "x");
    }),
  );
  // Symlinks to directories must not be followed into the watched directory set.
  await symlink(join(root, "dir-0"), join(root, "link-to-dir-0"));

  const delayMs = 15;
  const delay = () => new Promise<void>((resolve) => setTimeout(resolve, delayMs));
  let activeReads = 0;
  let peakReads = 0;
  const watchedDirs = new Set<string>();
  const paths = createObserverPaths(process.platform);
  const observer = createFileObserver();
  let active = true;
  const backend = createLinuxBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isIgnoredRoot: () => false,
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (directory) => {
      watchedDirs.add(directory);
      return { close: () => {}, on: () => {} } as never;
    },
    {
      stat: (async (...args: Parameters<typeof stat>) => {
        await delay();
        return stat(...args);
      }) as typeof stat,
      readdir: (async (...args: Parameters<typeof readdir>) => {
        activeReads += 1;
        peakReads = Math.max(peakReads, activeReads);
        try {
          await delay();
          return await readdir(...args);
        } finally {
          activeReads -= 1;
        }
      }) as typeof readdir,
    },
  );
  try {
    const startedAt = performance.now();
    await backend.start();
    const elapsedMs = performance.now() - startedAt;

    expect(watchedDirs.size).toBe(subdirs + 1);
    expect(watchedDirs.has(join(root, "link-to-dir-0"))).toBe(false);
    expect(peakReads).toBeGreaterThan(1);
    expect(peakReads).toBeLessThanOrEqual(16);
    // Serial scan of 64 dirs * 4 awaits * 15ms would take >= 3,840ms; bounded parallel scan finishes well under 1.5s.
    expect(elapsedMs).toBeLessThan(1_500);
  } finally {
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("parallel directory scan stops promptly on abort and drains in-flight workers before resolving", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-scan-abort-"));
  const subdirs = 48;
  await Promise.all(
    Array.from({ length: subdirs }, (_, index) => mkdir(join(root, `dir-${index}`))),
  );

  let active = true;
  let inFlightOps = 0;
  let startedSubdirReads = 0;
  let closedWatchers = 0;
  let createdWatchers = 0;
  const paths = createObserverPaths(process.platform);
  const observer = createFileObserver();
  const backend = createLinuxBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isIgnoredRoot: () => false,
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: (error) => {
        throw error;
      },
    },
    paths,
    () => {
      createdWatchers += 1;
      return {
        close: () => {
          closedWatchers += 1;
        },
        on: () => {},
      } as never;
    },
    {
      readdir: (async (...args: Parameters<typeof readdir>) => {
        inFlightOps += 1;
        try {
          const target = String(args[0]);
          if (target !== root) {
            startedSubdirReads += 1;
            if (startedSubdirReads === 4) {
              active = false;
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 10));
          }
          return await readdir(...args);
        } finally {
          inFlightOps -= 1;
        }
      }) as typeof readdir,
    },
  );
  try {
    await backend.start();
    // Every in-flight worker must have settled before start() resolved.
    expect(inFlightOps).toBe(0);
    expect(startedSubdirReads).toBeLessThan(subdirs);
  } finally {
    active = false;
    await backend.close();
    expect(closedWatchers).toBe(createdWatchers);
    expect(backend.getDiagnostics().nativeHandleCount).toBe(0);
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("parallel directory scan enforces maxWatchedDirectories without leaking watchers or double-counting", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-scan-limit-"));
  // Build a 2-level tree (4 branches x 10 leaves = 45 dirs) so concurrent workers hit the cap together.
  await Promise.all(
    Array.from({ length: 4 }, async (_, branch) => {
      const branchDir = join(root, `branch-${branch}`);
      await mkdir(branchDir);
      await Promise.all(
        Array.from({ length: 10 }, (_leaf, leaf) => mkdir(join(branchDir, `leaf-${leaf}`))),
      );
    }),
  );

  let active = true;
  let inFlightOps = 0;
  let createdWatchers = 0;
  let closedWatchers = 0;
  const paths = createObserverPaths(process.platform);
  const observer = createFileObserver();
  const metrics = observer.getDiagnostics();
  const backend = createLinuxBackend(
    {
      root,
      metrics,
      isActive: () => active,
      isIgnored: () => false,
      isIgnoredRoot: () => false,
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: (error) => {
        throw error;
      },
    },
    paths,
    () => {
      createdWatchers += 1;
      return {
        close: () => {
          closedWatchers += 1;
        },
        on: () => {},
      } as never;
    },
    {
      maxWatchedDirectories: 20,
      readdir: (async (...args: Parameters<typeof readdir>) => {
        inFlightOps += 1;
        try {
          await new Promise<void>((resolve) => setTimeout(resolve, 5));
          return await readdir(...args);
        } finally {
          inFlightOps -= 1;
        }
      }) as typeof readdir,
    },
  );
  try {
    await expect(backend.start()).rejects.toThrow(
      `Recursive file observation exceeded 20 directories under ${root}`,
    );
    expect(inFlightOps).toBe(0);
    expect(metrics.directoryLimitFailureCount).toBe(1);
  } finally {
    active = false;
    await backend.close();
    expect(closedWatchers).toBe(createdWatchers);
    expect(backend.getDiagnostics().nativeHandleCount).toBe(0);
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("classification queue drains large bursts in exact FIFO order across compactions", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-classify-burst-"));
  const paths = createObserverPaths(process.platform);
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  const startedPaths: string[] = [];
  const createdPaths: string[] = [];
  const backend = createLinuxBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isIgnoredRoot: () => false,
      isPathInside: paths.isInside,
      queueEvent: (type, path) => {
        if (type === "create") createdPaths.push(path);
      },
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (_directory, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event: string, onError: (error: Error) => void) => notifications.on(event, onError),
      } as never;
    },
    {
      stat: (async (...args: Parameters<typeof stat>) => {
        const target = String(args[0]);
        const options = args[1] as { bigint?: boolean } | undefined;
        if (target === root) return stat(...args);
        if (options?.bigint) {
          return { isDirectory: () => false, dev: 0n, ino: 0n } as Awaited<ReturnType<typeof stat>>;
        }
        startedPaths.push(target);
        await Promise.resolve();
        return { isDirectory: () => false } as Awaited<ReturnType<typeof stat>>;
      }) as typeof stat,
    },
  );
  try {
    await backend.start();
    const total = 2_500;
    const expected = Array.from({ length: total }, (_, index) => join(root, `burst-${index}.js`));
    for (let index = 0; index < total; index += 1) {
      notifications.emit("change", "rename", `burst-${index}.js`);
    }
    expect(backend.getDiagnostics().pendingClassificationCount).toBe(total);
    await expect.poll(() => backend.getDiagnostics().pendingClassificationCount).toBe(0);
    expect(startedPaths).toEqual(expected);
    expect(createdPaths).toEqual(expected);
  } finally {
    active = false;
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("discardIgnoredClassifications preserves FIFO order and skips consumed head entries after partial drain", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-classify-discard-head-"));
  const ignored = join(root, "generated");
  const paths = createObserverPaths(process.platform);
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  let ignoreGenerated = false;
  const startedPaths: string[] = [];
  const pendingResolvers: Array<() => void> = [];
  const backend = createLinuxBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: (path) => ignoreGenerated && paths.isInside(ignored, path),
      isIgnoredRoot: (path) => ignoreGenerated && path === ignored,
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: (error) => {
        throw error;
      },
    },
    paths,
    (_directory, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event: string, onError: (error: Error) => void) => notifications.on(event, onError),
      } as never;
    },
    {
      stat: (async (...args: Parameters<typeof stat>) => {
        const target = String(args[0]);
        const options = args[1] as { bigint?: boolean } | undefined;
        if (target === root) return stat(...args);
        if (options?.bigint) {
          return { isDirectory: () => false, dev: 0n, ino: 0n } as Awaited<ReturnType<typeof stat>>;
        }
        startedPaths.push(target);
        await new Promise<void>((resolve) => {
          pendingResolvers.push(resolve);
        });
        return { isDirectory: () => false } as Awaited<ReturnType<typeof stat>>;
      }) as typeof stat,
    },
  );
  const flushNext = async (count: number) => {
    let remaining = count;
    while (remaining > 0) {
      const batch = Math.min(remaining, pendingResolvers.length);
      if (batch === 0) break;
      for (let i = 0; i < batch; i += 1) {
        pendingResolvers.shift()?.();
      }
      remaining -= batch;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  try {
    await backend.start();
    // 32 in-flight + 40 queued prefix + 200 interleaved (100 ignored, 100 kept).
    for (let i = 0; i < 72; i += 1) {
      notifications.emit("change", "rename", `prefix-${i}.js`);
    }
    for (let i = 0; i < 100; i += 1) {
      notifications.emit("change", "rename", `generated/ignored-${i}.js`);
      notifications.emit("change", "rename", `kept-${i}.js`);
    }
    // Drain 40 items so classificationQueueHead advances to 40 (< 64 compaction threshold).
    await flushNext(40);
    expect(startedPaths).toHaveLength(72);
    expect(backend.getDiagnostics().pendingClassificationCount).toBe(232);

    ignoreGenerated = true;
    const updatePromise = backend.updateIgnore();
    // Release the 32 in-flight prefix items so updateIgnore's Promise.allSettled(inFlight) settles.
    await flushNext(32);
    await updatePromise;

    // Drain all remaining kept items.
    while (pendingResolvers.length > 0 || backend.getDiagnostics().pendingClassificationCount > 0) {
      await flushNext(pendingResolvers.length || 32);
    }

    const expected = [
      ...Array.from({ length: 72 }, (_, i) => join(root, `prefix-${i}.js`)),
      ...Array.from({ length: 100 }, (_, i) => join(root, `kept-${i}.js`)),
    ];
    expect(startedPaths).toEqual(expected);
    expect(backend.getDiagnostics().pendingClassificationCount).toBe(0);
  } finally {
    active = false;
    while (pendingResolvers.length > 0) pendingResolvers.shift()?.();
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("linux classification queue enforces exact MAX_QUEUED_CLASSIFICATIONS boundary after partial drain", async () => {
  const root = await mkdtemp(join(tmpdir(), "linux-classify-boundary-"));
  const paths = createObserverPaths(process.platform);
  const notifications = new EventEmitter();
  const observer = createFileObserver();
  let active = true;
  let failure: Error | null = null;
  const pendingResolvers: Array<() => void> = [];
  const backend = createLinuxBackend(
    {
      root,
      metrics: observer.getDiagnostics(),
      isActive: () => active,
      isIgnored: () => false,
      isIgnoredRoot: () => false,
      isPathInside: paths.isInside,
      queueEvent: () => {},
      fail: (error) => {
        active = false;
        failure = error;
      },
    },
    paths,
    (_directory, listener) => {
      notifications.on("change", listener);
      return {
        close: () => notifications.removeAllListeners(),
        on: (event: string, onError: (error: Error) => void) => notifications.on(event, onError),
      } as never;
    },
    {
      stat: (async (...args: Parameters<typeof stat>) => {
        const target = String(args[0]);
        const options = args[1] as { bigint?: boolean } | undefined;
        if (target === root) return stat(...args);
        if (options?.bigint) {
          return { isDirectory: () => false, dev: 0n, ino: 0n } as Awaited<ReturnType<typeof stat>>;
        }
        await new Promise<void>((resolve) => {
          pendingResolvers.push(resolve);
        });
        return { isDirectory: () => false } as Awaited<ReturnType<typeof stat>>;
      }) as typeof stat,
    },
  );
  try {
    await backend.start();
    // 32 in-flight + 50 queued.
    for (let i = 0; i < 82; i += 1) {
      notifications.emit("change", "rename", `warmup-${i}.js`);
    }
    // Drain 40 (32 + 8) so head = 40 (< 64 compaction threshold), leaving 32 in-flight and 10 queued.
    for (let i = 0; i < 32; i += 1) {
      pendingResolvers.shift()?.();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (let i = 0; i < 8; i += 1) {
      pendingResolvers.shift()?.();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(backend.getDiagnostics().pendingClassificationCount).toBe(42);

    // Fill to the exact cap of 16,384 queued items (raw array length is 16,424 with head = 40).
    for (let i = 0; i < 16_384 - 10; i += 1) {
      notifications.emit("change", "rename", `fill-${i}.js`);
    }
    expect(active).toBe(true);
    expect(failure).toBeNull();
    expect(backend.getDiagnostics().pendingClassificationCount).toBe(16_384 + 32);

    // One more item crosses MAX_QUEUED_CLASSIFICATIONS and must fail loudly.
    notifications.emit("change", "rename", "overflow.js");
    expect(active).toBe(false);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as unknown as Error).message).toMatch(/exceeded 16384 queued classifications/);
  } finally {
    active = false;
    while (pendingResolvers.length > 0) pendingResolvers.shift()?.();
    await backend.close();
    await observer.close();
    await rm(root, { recursive: true, force: true });
  }
});
