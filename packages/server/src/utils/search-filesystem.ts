import { Worker } from "node:worker_threads";
import pLimit from "p-limit";

// The filesystem as directory search sees it. Search walks folders nobody chose, and a call on a
// dead network mount never returns, cannot be cancelled, and holds its thread while it hangs. The
// daemon's own pool has four threads, so search makes its calls synchronously on worker threads: a
// stuck call costs one worker, and the next call gets another.
const MAX_WORKERS = 32;
// Searches pile up while the user types, so they take turns.
const CONCURRENT_CALLS = 2;
const DEFAULT_TIMEOUT_MS = 2_000;

export interface FilesystemEntry {
  name: string;
  kind: "file" | "directory" | "symlink" | "other";
}

export interface FilesystemInfo {
  kind: FilesystemEntry["kind"];
  mtimeMs: number;
  ctimeMs: number;
}

export type ReadDirectory = (directory: string) => Promise<FilesystemEntry[]>;

// No answer yet. The path is skipped until the call that is stuck on it returns.
export class StalledFilesystemCallError extends Error {
  constructor(public readonly target: string) {
    super(`Filesystem call on ${target} is stalled`);
    this.name = "StalledFilesystemCallError";
  }
}

export class FilesystemWorkerError extends Error {
  constructor(reason: string) {
    super(`Directory search worker failed: ${reason}`);
    this.name = "FilesystemWorkerError";
  }
}

const WORKER_SOURCE = `
const fs = require("node:fs");
const { parentPort } = require("node:worker_threads");
function kindOf(item) {
  if (item.isDirectory()) return "directory";
  if (item.isFile()) return "file";
  return item.isSymbolicLink() ? "symlink" : "other";
}
function info(stats) {
  return { kind: kindOf(stats), mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs };
}
const operations = {
  readdir: (target) =>
    fs.readdirSync(target, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      kind: kindOf(entry),
    })),
  stat: (target) => info(fs.statSync(target)),
  lstat: (target) => info(fs.lstatSync(target)),
  // The native form resolves like fs.promises.realpath, including the spelling on disk.
  realpath: (target) => fs.realpathSync.native(target),
};
parentPort.on("message", ({ operation, target }) => {
  try {
    parentPort.postMessage({ value: operations[operation](target) });
  } catch (error) {
    parentPort.postMessage({ error: error.message });
  }
});
`;

type Operation = "readdir" | "stat" | "lstat" | "realpath";

interface Reply {
  value?: unknown;
  error?: string;
}

interface SearchWorker {
  thread: Worker;
  request: { resolve: (value: unknown) => void; reject: (error: Error) => void } | null;
}

const workers = new Set<SearchWorker>();
const idleWorkers: SearchWorker[] = [];

function startWorker(): SearchWorker {
  // The source is plain CommonJS, so it takes none of the parent's flags: --input-type would
  // change how it is read.
  const thread = new Worker(WORKER_SOURCE, { eval: true, execArgv: [] });
  const worker: SearchWorker = { thread, request: null };
  workers.add(worker);

  function retire(reason: string): void {
    workers.delete(worker);
    const index = idleWorkers.indexOf(worker);
    if (index >= 0) idleWorkers.splice(index, 1);
    worker.request?.reject(new FilesystemWorkerError(reason));
    worker.request = null;
  }
  worker.thread.on("message", (reply: Reply) => {
    const { request } = worker;
    worker.request = null;
    // Workers started to get past stuck calls are not kept once the calls return.
    if (idleWorkers.length < CONCURRENT_CALLS) idleWorkers.push(worker);
    else void worker.thread.terminate();
    if (reply.error === undefined) request?.resolve(reply.value);
    else request?.reject(new Error(reply.error));
  });
  worker.thread.on("error", (error) => retire(error.message));
  worker.thread.on("exit", (code) => retire(`exited with ${code}`));
  worker.thread.unref();
  return worker;
}

async function askWorker(operation: Operation, target: string): Promise<unknown> {
  const worker = idleWorkers.pop() ?? (workers.size < MAX_WORKERS ? startWorker() : null);
  // Every worker is stuck.
  if (!worker) throw new StalledFilesystemCallError(target);
  return new Promise((resolve, reject) => {
    worker.request = { resolve, reject };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- not a window
    worker.thread.postMessage({ operation, target });
  });
}

const slots = pLimit(CONCURRENT_CALLS);
const pendingCalls = new Map<string, Promise<unknown>>();
const stalledPaths = new Set<string>();

interface SharedCall<T> {
  operation: Operation;
  target: string;
  call?: () => Promise<T>;
  timeoutMs?: number;
}

// Callers asking the same question share one call. A call that outlives its timeout gives up its
// slot, so the calls behind it run.
function sharedCall<T>({
  operation,
  target,
  call = () => askWorker(operation, target) as Promise<T>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}: SharedCall<T>): Promise<T> {
  if (stalledPaths.has(target)) return Promise.reject(new StalledFilesystemCallError(target));
  const key = `${operation}:${target}`;
  const pending = pendingCalls.get(key);
  if (pending) return pending as Promise<T>;
  const started = slots(
    () =>
      new Promise<T>((resolve, reject) => {
        let stalled = false;
        const stallTimer = setTimeout(() => {
          stalled = true;
          stalledPaths.add(target);
          reject(new StalledFilesystemCallError(target));
        }, timeoutMs);
        void call()
          .finally(() => {
            clearTimeout(stallTimer);
            if (stalled) stalledPaths.delete(target);
          })
          .then(resolve, reject);
      }),
  ).finally(() => pendingCalls.delete(key));
  pendingCalls.set(key, started);
  return started;
}

export function readdir(
  directory: string,
  options: { read?: ReadDirectory; timeoutMs?: number } = {},
): Promise<FilesystemEntry[]> {
  const { read, timeoutMs } = options;
  return sharedCall({
    operation: "readdir",
    target: directory,
    call: read && (() => read(directory)),
    timeoutMs,
  });
}

export function stat(target: string): Promise<FilesystemInfo> {
  return sharedCall({ operation: "stat", target });
}

export function lstat(target: string): Promise<FilesystemInfo> {
  return sharedCall({ operation: "lstat", target });
}

export function realpath(target: string): Promise<string> {
  return sharedCall({ operation: "realpath", target });
}
