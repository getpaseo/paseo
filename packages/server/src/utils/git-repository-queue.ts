import { realpath } from "node:fs/promises";
import { resolveGitDirsFromAncestors } from "../git-metadata/index.js";

export interface GitRepositoryQueue {
  /**
   * Runs `operation` after every operation submitted earlier for the repository containing `cwd`,
   * whether that one succeeded or failed. Checkouts sharing a Git common directory are one
   * repository. An operation must not call `run` for its own repository: it would wait on itself.
   */
  run<T>(cwd: string, operation: () => Promise<T>): Promise<T>;
  /** Repositories with an operation running or waiting. */
  pendingRepositoryCount(): number;
}

async function resolveRepositoryKey(cwd: string): Promise<string> {
  const dirs = await resolveGitDirsFromAncestors(cwd);
  const directory = dirs?.commonDir ?? cwd;
  return realpath(directory).catch(() => directory);
}

function ignore(): void {}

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
    run<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
      // Resolving the key is asynchronous; admitting one caller at a time keeps submission order.
      const key = resolveRepositoryKey(cwd);
      const admitted = admission.then(async () => {
        const repository = await key;
        return { result: enqueue(repository, operation) };
      });
      admission = admitted.then(ignore, ignore);
      return admitted.then(({ result }) => result);
    },
    pendingRepositoryCount: () => tails.size,
  };
}

// One queue per process: the repository on disk is the shared resource, so every writer in the
// daemon has to line up in the same place.
const processQueue = createGitRepositoryQueue();

/** Serializes a Git operation that writes to a repository or talks to its remotes. */
export function runGitRepositoryOperation<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
  return processQueue.run(cwd, operation);
}
