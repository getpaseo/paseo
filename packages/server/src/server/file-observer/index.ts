import type { CreateObservationBackend } from "./internal/contracts.js";
import { createLinuxBackends } from "./internal/linux.js";
import { createNativeChangesBackend } from "./internal/native-changes.js";
import { createNativeRecursiveBackend } from "./internal/native-recursive.js";
import { createObserverPaths } from "./internal/paths.js";
import { FileObserverService } from "./internal/service.js";

export { FileObservationLimitError } from "./internal/errors.js";
export { FileObservationDirectoryLimitError } from "./internal/linux.js";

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
  // Both are barriers. Once `updateIgnore` resolves, nothing below a newly excluded path is
  // delivered. Once `unsubscribe` resolves, no scan, queued event, handle or callback remains.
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

export function createFileObserver(): FileObserver {
  const platform = process.platform;
  const paths = createObserverPaths(platform);
  const createBackend: CreateObservationBackend =
    platform === "darwin" || platform === "win32"
      ? (host) =>
          host.precision === "changes"
            ? createNativeChangesBackend(host)
            : createNativeRecursiveBackend(host, paths)
      : createLinuxBackends(paths);
  return new FileObserverService(createBackend, paths);
}
