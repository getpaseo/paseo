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
  let pendingHead = 0;
  let disposed = false;

  function compactPendingIfNeeded(): void {
    if (pendingHead === 0) {
      return;
    }
    if (pendingHead >= pendingCwds.length) {
      pendingCwds = [];
      pendingHead = 0;
    } else if (pendingHead >= 64 && pendingHead * 2 >= pendingCwds.length) {
      pendingCwds = pendingCwds.slice(pendingHead);
      pendingHead = 0;
    }
  }

  function drain(): void {
    if (disposed) {
      return;
    }
    while (activeRuns.size < maxConcurrency && pendingHead < pendingCwds.length) {
      const cwd = pendingCwds[pendingHead]!;
      pendingHead += 1;
      if (activeRuns.has(cwd)) {
        continue;
      }
      startRun(cwd);
    }
    compactPendingIfNeeded();
  }

  async function executeRun(cwd: string, run: ActiveRefreshRun): Promise<void> {
    let outcome: { ok: true; result: T } | { ok: false; error: unknown };
    try {
      outcome = { ok: true, result: await options.refresh(cwd) };
    } catch (error) {
      outcome = { ok: false, error };
    }
    // Release the active slot before completion callbacks so an immediate follow-up `sync()`
    // triggered by mid-flight invalidation is not deduplicated against the finished run.
    if (activeRuns.get(cwd) === run) {
      activeRuns.delete(cwd);
    }
    try {
      if (disposed || run.cancelled) {
        return;
      }
      if (outcome.ok) {
        await options.onSuccess?.(cwd, outcome.result);
      } else {
        options.onError?.(cwd, outcome.error);
      }
    } catch (error) {
      if (!disposed && !run.cancelled) {
        options.onError?.(cwd, error);
      }
    } finally {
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
      pendingHead = 0;
      drain();
    },

    cancel(cwd) {
      const normalized = resolve(cwd);
      if (pendingHead < pendingCwds.length) {
        let matchIndex = -1;
        for (let i = pendingHead; i < pendingCwds.length; i += 1) {
          if (pendingCwds[i] === normalized) {
            matchIndex = i;
            break;
          }
        }
        if (matchIndex !== -1) {
          const nextPending = pendingCwds.slice(pendingHead, matchIndex);
          for (let i = matchIndex + 1; i < pendingCwds.length; i += 1) {
            const entry = pendingCwds[i]!;
            if (entry !== normalized) {
              nextPending.push(entry);
            }
          }
          pendingCwds = nextPending;
          pendingHead = 0;
        }
      }
      const active = activeRuns.get(normalized);
      if (active) {
        active.cancelled = true;
      }
    },

    clear() {
      pendingCwds = [];
      pendingHead = 0;
    },

    getMetrics() {
      return {
        activeCount: activeRuns.size,
        pendingCount: pendingCwds.length - pendingHead,
      };
    },

    dispose() {
      disposed = true;
      pendingCwds = [];
      pendingHead = 0;
      for (const run of activeRuns.values()) {
        run.cancelled = true;
      }
    },
  };
}
