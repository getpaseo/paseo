import { resolve } from "node:path";
import type { WorkspaceGitRuntimeSnapshot } from "../workspace-git-service.js";

export interface WorkspaceRuntimeStore {
  get(cwd: string): WorkspaceGitRuntimeSnapshot | null;
  set(snapshot: WorkspaceGitRuntimeSnapshot, options?: { clearStale?: boolean }): void;
  /**
   * Marks the cached snapshot for `cwd` as stale so the next observing session re-hydrates it
   * without erasing the last-known branch/PR shown in the sidebar while re-fetching.
   */
  markStale(cwd: string): void;
  isStale(cwd: string): boolean;
  remove(cwd: string): void;
}

export function createWorkspaceRuntimeStore(): WorkspaceRuntimeStore {
  const snapshots = new Map<string, WorkspaceGitRuntimeSnapshot>();
  const staleCwds = new Set<string>();
  return {
    get(cwd) {
      return snapshots.get(resolve(cwd)) ?? null;
    },
    set(snapshot, options) {
      const normalized = resolve(snapshot.cwd);
      snapshots.set(normalized, snapshot);
      if (options?.clearStale !== false) {
        staleCwds.delete(normalized);
      }
    },
    markStale(cwd) {
      staleCwds.add(resolve(cwd));
    },
    isStale(cwd) {
      return staleCwds.has(resolve(cwd));
    },
    remove(cwd) {
      const normalized = resolve(cwd);
      snapshots.delete(normalized);
      staleCwds.delete(normalized);
    },
  };
}
