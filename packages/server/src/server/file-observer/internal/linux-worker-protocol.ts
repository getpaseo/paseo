import type { FileChangeType } from "../index.js";
import type { BackendDiagnostics, ObserverMetrics } from "./contracts.js";
import { FileObservationDirectoryLimitError } from "./errors.js";

// Messages between the daemon and the thread that owns the Linux directory watchers. Paths are
// absolute and ignored roots arrive already normalized by the observation on the daemon side.

export type ToLinuxWatchWorker =
  | {
      type: "start";
      requestId: number;
      id: number;
      root: string;
      precision: "exact" | "changes";
      ignoredRoots: readonly string[];
      maxWatchedDirectories?: number;
    }
  | {
      type: "updateIgnore";
      requestId: number;
      id: number;
      ignoredRoots: readonly string[];
    }
  | { type: "close"; requestId: number; id: number };

export interface LinuxWatchWorkerSync {
  id: number;
  metrics: ObserverMetrics;
  diagnostics: BackendDiagnostics;
}

export type FromLinuxWatchWorker =
  | ({
      type: "reply";
      requestId: number;
      error: SerializedError | null;
    } & LinuxWatchWorkerSync)
  | ({
      type: "events";
      events: Array<{ type: FileChangeType; path: string }>;
    } & LinuxWatchWorkerSync)
  | ({ type: "failed"; error: SerializedError } & LinuxWatchWorkerSync)
  // Diagnostics or metrics moved without an event or a reply, e.g. a reconciliation finished.
  | ({ type: "sync" } & LinuxWatchWorkerSync);

export interface SerializedError {
  name: string;
  message: string;
  code?: string;
  root?: string;
  limit?: number;
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof FileObservationDirectoryLimitError) {
    return {
      name: error.name,
      message: error.message,
      root: error.root,
      limit: error.limit,
    };
  }
  if (!(error instanceof Error))
    return { name: "Error", message: String(error) };
  const code = (error as NodeJS.ErrnoException).code;
  return {
    name: error.name,
    message: error.message,
    ...(code ? { code } : {}),
  };
}

export function deserializeError(error: SerializedError): Error {
  if (
    error.name === "FileObservationDirectoryLimitError" &&
    error.root !== undefined &&
    error.limit !== undefined
  ) {
    return new FileObservationDirectoryLimitError(error.root, error.limit);
  }
  const result: NodeJS.ErrnoException = new Error(error.message);
  result.name = error.name;
  if (error.code) result.code = error.code;
  return result;
}
