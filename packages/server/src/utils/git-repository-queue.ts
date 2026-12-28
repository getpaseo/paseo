import { realpath } from "node:fs/promises";
import { resolveGitDirsFromAncestors } from "../git-metadata/index.js";

export class GitRepositoryBusyError extends Error {
  constructor() {
    super("Another Git operation is still running in this repository. Try again when it finishes.");
  }
}

export interface GitRepositoryQueue {
  /**
   * Runs `operation` after every operation submitted earlier for the repository containing `cwd`,
   * whether that one succeeded or failed. Checkouts sharing a Git common directory are one
   * repository. An operation must not call `run` for its own repository: it would wait on itself.
   *
   * With `startWithinMs`, an operation still waiting after that long rejects with
   * `GitRepositoryBusyError` and never runs.
   */
  run<T>(
    cwd: string,
    operation: () => Promise<T>,
    options?: { startWithinMs?: number },
  ): Promise<T>;
  /** Repositories with an operation running or waiting. */
  pendingRepositoryCount(): number;
}

async function resolveRepositoryKey(cwd: string): Promise<string> {
  const dirs = await resolveGitDirsFromAncestors(cwd);
  const directory = dirs?.commonDir ?? cwd;
  return realpath(directory).catch(() => directory);
}

function ignore(): void {}

function limitWait(startWithinMs: number | undefined) {
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_resolve, reject) => {
    if (startWithinMs === undefined) return;
    timer = setTimeout(() => {
      expired = true;
      reject(new GitRepositoryBusyError());
    }, startWithinMs);
  });
  return {
    start<T>(operation: () => Promise<T>): Promise<T> {
      clearTimeout(timer);
      if (expired) throw new GitRepositoryBusyError();
      return operation();
    },
    orExpire: <T>(result: Promise<T>): Promise<T> => Promise.race([result, expiry]),
  };
}

export function createGitRepositoryQueue(): GitRepositoryQueue {
  const tails = new Map<string, Promise<void>>();
  let admission: Promise<void> = Promise.resolve();

  function enqueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = tails.get(key) ?? Promise.resolve();
    const result = previous.then(operation);
    const release = () => {
      if (tails.get(key) === tail) tails.delete(key);
    };
    const tail: Promise<void> = result.then(release, release);
    tails.set(key, tail);
    return tail.then(() => result);
  }

  return {
    run<T>(
      cwd: string,
      operation: () => Promise<T>,
      options?: { startWithinMs?: number },
    ): Promise<T> {
      const wait = limitWait(options?.startWithinMs);
      // Resolving the key is asynchronous; admitting one caller at a time keeps submission order.
      const key = resolveRepositoryKey(cwd);
      const admitted = admission.then(async () => {
        const repository = await key;
        return { result: enqueue(repository, () => wait.start(operation)) };
      });
      admission = admitted.then(ignore, ignore);
      return wait.orExpire(admitted.then(({ result }) => result));
    },
    pendingRepositoryCount: () => tails.size,
  };
}

// One queue per process: the repository on disk is the shared resource, so every writer in the
// daemon has to line up in the same place.
const processQueue = createGitRepositoryQueue();

// Long enough to sit behind an ordinary fetch or push, and well before the first client gives up:
// some requests, and all of an older client's, wait only 60 seconds. Running a discard or merge
// after that would act on work done since.
const USER_OPERATION_START_LIMIT_MS = 30_000;

/** Serializes a Git write or remote operation that someone is waiting on. */
export function runGitRepositoryOperation<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
  return processQueue.run(cwd, operation, { startWithinMs: USER_OPERATION_START_LIMIT_MS });
}

/** Serializes passive Git work, which waits as long as it takes. */
export function runBackgroundGitRepositoryOperation<T>(
  cwd: string,
  operation: () => Promise<T>,
): Promise<T> {
  return processQueue.run(cwd, operation);
}
