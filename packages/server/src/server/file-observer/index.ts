import type { CreateObservationBackend } from "./internal/contracts.js";
import { createFsBudget, type FsBudgetLimits } from "./internal/fs-budget.js";
import { createLinuxBackend, type LinuxBackendOptions } from "./internal/linux.js";
import { createNativeChangesBackend } from "./internal/native-changes.js";
import { createNativeRecursiveBackend } from "./internal/native-recursive.js";
import { createObserverPaths } from "./internal/paths.js";
import { FileObserverService } from "./internal/service.js";

export { FileObservationLimitError } from "./internal/errors.js";

export type FileChangeType = "create" | "update" | "delete";

export interface FileChange {
  path: string;
  type: FileChangeType;
}

export interface FileObserverOptions {
  ignore?: string[];
  // Aborting before `subscribe()` resolves stops the startup scan and rejects with the reason.
  signal?: AbortSignal;
  // "changes" reports that something changed without keeping a file inventory: no startup scan
  // and no size limit, but no recovered paths either. A burst the platform watcher drops arrives
  // as one update of the root, and every native event is an "update" (no create/delete split).
  // For consumers that only need to know when to re-read state, such as Git status. Linux keeps
  // its directory watcher, whose limit protects inotify itself.
  precision?: "exact" | "changes";
}

export type FileObserverCallback = (error: Error | null, events: FileChange[]) => void;

export interface FileObserverSubscription {
  updateIgnore(paths: string[]): Promise<void>;
  unsubscribe(): Promise<void>;
}

export interface FileObserverDiagnostics {
  activeObservationCount: number;
  nativeHandleCount: number;
  nativeTrackedFileCount: number;
  pendingEventCount: number;
  pendingReconciliationWorkCount: number;
  pendingClassificationCount: number;
  reconciliationInFlightCount: number;
  reconciliationCount: number;
  scopedReconciliationCount: number;
  fullReconciliationCount: number;
  reconciliationFailureCount: number;
  observerFailureCount: number;
  directoryLimitFailureCount: number;
  nativeEventCount: number;
  nativeChangeEventCount: number;
  nativeRenameEventCount: number;
  nativePathlessEventCount: number;
  nativeClassificationCount: number;
  nativeShallowScanCount: number;
  lastReconciliationDurationMs: number;
  maxReconciliationDurationMs: number;
}

export interface FileObserver {
  subscribe(
    directory: string,
    callback: FileObserverCallback,
    options?: FileObserverOptions,
  ): Promise<FileObserverSubscription>;
  getDiagnostics(): FileObserverDiagnostics;
  close(): Promise<void>;
}

export type SubscribeToFileChanges = FileObserver["subscribe"];

/** Test seams. Production callers pass nothing. */
export interface FileObserverInternals {
  fsLimits?: FsBudgetLimits;
  linux?: Pick<LinuxBackendOptions, "stat" | "readdir">;
}

export function createFileObserver(internals: FileObserverInternals = {}): FileObserver {
  const platform = process.platform;
  const paths = createObserverPaths(platform);
  // One per observer, shared by all of its Linux roots.
  const fsBudget = createFsBudget(internals.fsLimits);
  const createBackend: CreateObservationBackend =
    platform === "darwin" || platform === "win32"
      ? (host) =>
          host.precision === "changes"
            ? createNativeChangesBackend(host)
            : createNativeRecursiveBackend(host, paths)
      : (host) => createLinuxBackend(host, paths, fsBudget, undefined, internals.linux);
  return new FileObserverService(createBackend, paths);
}
