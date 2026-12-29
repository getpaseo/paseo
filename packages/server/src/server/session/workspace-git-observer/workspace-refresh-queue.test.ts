import { resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { createWorkspaceRefreshQueue } from "./workspace-refresh-queue.js";

interface RefreshQueueErrorRecord {
  cwd: string;
  message: string;
}

function createDeferred<T>() {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolvePromise = res;
    rejectPromise = rej;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

describe("createWorkspaceRefreshQueue", () => {
  test("drains queued cwds in priority order with bounded concurrency and deduplicates paths", async () => {
    const started: string[] = [];
    const succeeded: string[] = [];
    const deferredByCwd = new Map<string, ReturnType<typeof createDeferred<string>>>();

    const queue = createWorkspaceRefreshQueue<string>({
      concurrency: 2,
      refresh: (cwd) => {
        started.push(cwd);
        const deferred = createDeferred<string>();
        deferredByCwd.set(cwd, deferred);
        return deferred.promise;
      },
      onSuccess: (cwd, value) => {
        succeeded.push(`${cwd}:${value}`);
      },
    });

    const a = resolve("/repo/a");
    const b = resolve("/repo/b");
    const c = resolve("/repo/c");
    const d = resolve("/repo/d");

    queue.sync([a, `${a}/.`, b, c, b, d]);
    expect(started).toEqual([a, b]);
    expect(queue.getMetrics()).toEqual({ activeCount: 2, pendingCount: 2 });

    // Resyncing with an in-flight cwd does not duplicate it, and reorders pending work dynamically.
    queue.sync([a, d, c]);
    expect(started).toEqual([a, b]);
    expect(queue.getMetrics()).toEqual({ activeCount: 2, pendingCount: 2 });

    deferredByCwd.get(a)!.resolve("ok-a");
    await vi.waitFor(() => expect(started).toEqual([a, b, d]));
    expect(queue.getMetrics()).toEqual({ activeCount: 2, pendingCount: 1 });

    deferredByCwd.get(b)!.resolve("ok-b");
    deferredByCwd.get(d)!.resolve("ok-d");
    await vi.waitFor(() => expect(started).toEqual([a, b, d, c]));

    deferredByCwd.get(c)!.resolve("ok-c");
    await vi.waitFor(() => expect(queue.getMetrics()).toEqual({ activeCount: 0, pendingCount: 0 }));

    expect(succeeded).toEqual([`${a}:ok-a`, `${b}:ok-b`, `${d}:ok-d`, `${c}:ok-c`]);
    queue.dispose();
  });

  test("cancel immediately removes pending cwds and suppresses stale completion callbacks for preempted in-flight cwds", async () => {
    const started: string[] = [];
    const succeeded: string[] = [];
    const deferredByCwd = new Map<string, ReturnType<typeof createDeferred<string>>>();

    const queue = createWorkspaceRefreshQueue<string>({
      concurrency: 1,
      refresh: (cwd) => {
        started.push(cwd);
        const deferred = createDeferred<string>();
        deferredByCwd.set(cwd, deferred);
        return deferred.promise;
      },
      onSuccess: (cwd) => {
        succeeded.push(cwd);
      },
    });

    const a = resolve("/repo/a");
    const b = resolve("/repo/b");
    const c = resolve("/repo/c");

    queue.sync([a, b, c]);
    expect(started).toEqual([a]);
    expect(queue.getMetrics()).toEqual({ activeCount: 1, pendingCount: 2 });

    // Preempt pending b and in-flight a (e.g., focused and promoted to live watch).
    queue.cancel(b);
    queue.cancel(a);
    expect(queue.getMetrics()).toEqual({ activeCount: 1, pendingCount: 1 });

    deferredByCwd.get(a)!.resolve("stale-a");
    await vi.waitFor(() => expect(started).toEqual([a, c]));

    // Preempted a's callback did not fire; b never started; c started next.
    expect(succeeded).toEqual([]);

    deferredByCwd.get(c)!.resolve("ok-c");
    await vi.waitFor(() => expect(queue.getMetrics()).toEqual({ activeCount: 0, pendingCount: 0 }));

    expect(succeeded).toEqual([c]);
    queue.dispose();
  });

  test("continues draining after refresh errors and stops cleanly on clear and dispose", async () => {
    const errors: RefreshQueueErrorRecord[] = [];
    const succeeded: string[] = [];
    const deferredByCwd = new Map<string, ReturnType<typeof createDeferred<string>>>();

    const queue = createWorkspaceRefreshQueue<string>({
      concurrency: 1,
      refresh: (cwd) => {
        const deferred = createDeferred<string>();
        deferredByCwd.set(cwd, deferred);
        return deferred.promise;
      },
      onSuccess: (cwd) => {
        succeeded.push(cwd);
      },
      onError: (cwd, error) => {
        errors.push({ cwd, message: error instanceof Error ? error.message : String(error) });
      },
    });

    const failing = resolve("/repo/failing");
    const ok = resolve("/repo/ok");
    const cleared = resolve("/repo/cleared");

    queue.sync([failing, ok, cleared]);
    deferredByCwd.get(failing)!.reject(new Error("git failed"));
    await vi.waitFor(() => expect(deferredByCwd.has(ok)).toBe(true));

    expect(errors).toEqual([{ cwd: failing, message: "git failed" }]);

    // clear() drops pending items while keeping queue usable.
    queue.clear();
    expect(queue.getMetrics()).toEqual({ activeCount: 1, pendingCount: 0 });

    deferredByCwd.get(ok)!.resolve("ok");
    await vi.waitFor(() => expect(queue.getMetrics()).toEqual({ activeCount: 0, pendingCount: 0 }));

    expect(succeeded).toEqual([ok]);
    expect(deferredByCwd.has(cleared)).toBe(false);

    // dispose() drops pending work, suppresses in-flight callbacks, and ignores later sync().
    const afterDispose = resolve("/repo/after-dispose");
    queue.sync([cleared, afterDispose]);
    queue.dispose();
    deferredByCwd.get(cleared)!.resolve("late");
    await vi.waitFor(() => expect(queue.getMetrics()).toEqual({ activeCount: 0, pendingCount: 0 }));

    expect(succeeded).toEqual([ok]);
    expect(deferredByCwd.has(afterDispose)).toBe(false);
    queue.sync([afterDispose]);
    expect(deferredByCwd.has(afterDispose)).toBe(false);
  });

  test("routes async onSuccess rejections to onError and keeps draining subsequent cwds", async () => {
    const errors: RefreshQueueErrorRecord[] = [];
    const succeeded: string[] = [];
    const failingCallback = resolve("/repo/failing-callback");
    const nextCwd = resolve("/repo/next-cwd");

    const onSuccessByCwd = new Map<string, () => Promise<void>>([
      [
        failingCallback,
        async () => {
          throw new Error("callback boom");
        },
      ],
      [
        nextCwd,
        async () => {
          succeeded.push(nextCwd);
        },
      ],
    ]);

    const queue = createWorkspaceRefreshQueue<string>({
      concurrency: 1,
      refresh: async (cwd) => `snapshot:${cwd}`,
      onSuccess: (cwd) => onSuccessByCwd.get(cwd)?.(),
      onError: (cwd, error) => {
        errors.push({ cwd, message: error instanceof Error ? error.message : String(error) });
      },
    });

    queue.sync([failingCallback, nextCwd]);
    await vi.waitFor(() => expect(succeeded).toEqual([nextCwd]));

    expect(errors).toEqual([{ cwd: failingCallback, message: "callback boom" }]);
    expect(queue.getMetrics()).toEqual({ activeCount: 0, pendingCount: 0 });
    queue.dispose();
  });
});
