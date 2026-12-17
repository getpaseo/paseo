import type { FileChangeType, FileObserverDiagnostics } from "../index.js";

export interface ObserverMetrics extends Omit<
  FileObserverDiagnostics,
  | "activeObservationCount"
  | "nativeHandleCount"
  | "nativeTrackedFileCount"
  | "pendingEventCount"
  | "pendingReconciliationWorkCount"
  | "pendingClassificationCount"
  | "reconciliationInFlightCount"
> {}

export interface BackendDiagnostics {
  nativeHandleCount: number;
  nativeTrackedFileCount: number;
  pendingReconciliationWorkCount: number;
  pendingClassificationCount: number;
  reconciliationInFlight: boolean;
}

export interface ObservationBackend {
  start(): Promise<void>;
  updateIgnore(): Promise<void>;
  close(): Promise<void>;
  getDiagnostics(): BackendDiagnostics;
}

export interface ObservationHost {
  root: string;
  precision: "exact" | "changes";
  metrics: ObserverMetrics;
  isActive(): boolean;
  isIgnored(path: string): boolean;
  /** O(1) exact ignored-root check for a child whose parent is already known non-ignored. */
  isIgnoredRoot(path: string): boolean;
  isPathInside(root: string, path: string): boolean;
  /** The normalized ignored roots, for a backend that matches paths off the main thread. */
  ignoredRoots?(): readonly string[];
  queueEvent(type: FileChangeType, path: string): void;
  fail(error: Error): void;
}

export type CreateObservationBackend = (host: ObservationHost) => ObservationBackend;
