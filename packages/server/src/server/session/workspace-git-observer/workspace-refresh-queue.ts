import { resolve } from "node:path";

export interface WorkspaceRefreshQueueOptions<T> {
  concurrency: number;
  refresh: (cwd: string) => Promise<T>;
  onSuccess?: (cwd: string, result: T) => void | Promise<void>;
  onError?: (cwd: string, error: unknown) => void;
}

export interface WorkspaceRefreshQueueMetrics {
  activeCount: number;
  pendingCount: number;
}

/**
 * Bounded, dynamically reprioritized one-shot refresh queue keyed by resolved workspace directory.
 *
 * Callers supply the current priority-ordered list of directories via `sync(orderedCwds)` and
 * preempt promoted directories via `cancel(cwd)`. The queue enforces bounded concurrency,
 * deduplicates directories across pending and in-flight work, and suppresses stale callbacks
 * for cancelled or disposed runs.
 */
export interface WorkspaceRefreshQueue {
  sync(orderedCwds: Iterable<string>): void;
  cancel(cwd: string): void;
  clear(): void;
  getMetrics(): WorkspaceRefreshQueueMetrics;
  dispose(): void;
}

interface ActiveRefreshRun {
  cancelled: boolean;
}

export function createWorkspaceRefreshQueue<T>(
  options: WorkspaceRefreshQueueOptions<T>,
): WorkspaceRefreshQueue {
  const maxConcurrency = Math.max(1, options.concurrency);
  const activeRuns = new Map<string, ActiveRefreshRun>();
  let pendingCwds: string[] = [];
  let disposed = false;

  function drain(): void {
    if (disposed) {
      return;
    }
    while (activeRuns.size < maxConcurrency && pendingCwds.length > 0) {
      const cwd = pendingCwds.shift()!;
      if (activeRuns.has(cwd)) {
        continue;
      }
      startRun(cwd);
    }
  }

  async function executeRun(cwd: string, run: ActiveRefreshRun): Promise<void> {
    try {
      const result = await options.refresh(cwd);
      // Release the active slot before completion callbacks so an immediate follow-up `sync()`
      // triggered by mid-flight invalidation is not deduplicated against the finished run.
      if (activeRuns.get(cwd) === run) {
        activeRuns.delete(cwd);
      }
      if (disposed || run.cancelled) {
        return;
      }
      await options.onSuccess?.(cwd, result);
    } catch (error) {
      if (activeRuns.get(cwd) === run) {
        activeRuns.delete(cwd);
      }
      if (!disposed && !run.cancelled) {
        options.onError?.(cwd, error);
      }
    } finally {
      if (activeRuns.get(cwd) === run) {
        activeRuns.delete(cwd);
      }
      drain();
    }
  }

  function startRun(cwd: string): void {
    const run: ActiveRefreshRun = { cancelled: false };
    activeRuns.set(cwd, run);
    void executeRun(cwd, run);
  }

  return {
    sync(orderedCwds) {
      if (disposed) {
        return;
      }
      const nextPending: string[] = [];
      const seen = new Set<string>();
      for (const cwd of orderedCwds) {
        const normalized = resolve(cwd);
        if (seen.has(normalized)) {
          continue;
        }
        seen.add(normalized);
        const active = activeRuns.get(normalized);
        if (active) {
          // If a previously preempted run is still in flight and the directory is back in
          // the refresh set, let its completion notify the caller instead of dropping it.
          active.cancelled = false;
          continue;
        }
        nextPending.push(normalized);
      }
      pendingCwds = nextPending;
      drain();
    },

    cancel(cwd) {
      const normalized = resolve(cwd);
      if (pendingCwds.length > 0) {
        pendingCwds = pendingCwds.filter((entry) => entry !== normalized);
      }
      const active = activeRuns.get(normalized);
      if (active) {
        active.cancelled = true;
      }
    },

    clear() {
      pendingCwds = [];
    },

    getMetrics() {
      return {
        activeCount: activeRuns.size,
        pendingCount: pendingCwds.length,
      };
    },

    dispose() {
      disposed = true;
      pendingCwds = [];
      for (const run of activeRuns.values()) {
        run.cancelled = true;
      }
    },
  };
}
