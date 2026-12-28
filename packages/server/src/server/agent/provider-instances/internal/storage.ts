import type { DaemonDatabase } from "../../../database/index.js";
import { ProviderInstanceConfigurationError } from "./hook-adapter.js";
import { createInstanceDirectories, type InstanceDirectories } from "./directories.js";
import { createInstanceSecrets, type InstanceSecrets } from "./secrets.js";

/** What the removal of an instance may read while it runs. */
export interface OwnedInstanceAccess {
  ownsDirectory(): Promise<boolean>;
  /**
   * The instance's stored secrets, or undefined when the state on disk does not belong to this
   * instance's provider: another provider used the ID last, or nothing was ever saved under it.
   */
  readSecrets(): Promise<Record<string, string> | undefined>;
}

/**
 * The saved state of one instance as one provider sees it. Asking storage for the same ID again
 * replaces the earlier state: only the newest one can be used or retired. Every operation first waits for any
 * removal of the ID, refuses after a failed one, and takes the ID over from another provider, so
 * a caller cannot read or write state that belongs to someone else.
 */
export interface InstanceState {
  /**
   * Register work that uses this state, such as a launch running provider hooks. Retiring the
   * ID, and a newer state for it taking the ID over, wait for the work to settle first, so a
   * hook that already holds the directory never writes into state that was handed to someone else.
   */
  track<T>(work: Promise<T>): Promise<T>;
  /** Whether this state was retired or replaced by a newer one for the same ID. Neither accepts further use. */
  isRetired(): boolean;
  /** Create the directory (mode 0700) if needed and return its path. */
  ensureDirectory(): Promise<string>;
  /** Everything stored for the instance. */
  readSecrets(): Promise<Record<string, string>>;
  /** A string stores a secret, null clears it, and keys left out stay as they are. */
  setSecrets(updates: Readonly<Record<string, string | null>>): Promise<void>;
  /** Whether each of `keys` has a stored value. Never returns a value. */
  secretStatus(keys: readonly string[]): Promise<Record<string, boolean>>;
  /**
   * End the instance: run `work` while its state still exists, then delete the directory and the
   * secrets. A new instance with the same ID waits for it. An error from `work` is reported after
   * the deletion and does not block the ID. A deletion that fails leaves the ID marked, so
   * whichever provider claims it next deletes what remains first and is refused until that works.
   * A directory left behind stays marked after a daemon restart.
   */
  retire(work: (owned: OwnedInstanceAccess) => Promise<void>): Promise<void>;
}

/** The daemon-home state instances own: `providers/<id>/` and rows in `paseo.db`. */
export interface ProviderInstanceStorage {
  /** The state of instance `id` when it runs as `baseProvider`. Throws on an invalid ID. */
  forInstance(id: string, baseProvider: string): InstanceState;
  /** The directory of instance `id`, without claiming its state. Throws on an invalid ID. */
  directoryPath(id: string): string;
}

export function createProviderInstanceStorage(options: {
  paseoHome: string;
  /** Daemon database opened with `providerInstancesSchema`. */
  database: DaemonDatabase;
  /** How instance directories are created and removed. Defaults to `providers/<id>/` under the home. */
  directories?: InstanceDirectories;
  /** Where secrets and owners are kept. Defaults to SQLite tables in `database`. */
  secrets?: InstanceSecrets;
}): ProviderInstanceStorage {
  const queues = new Map<string, Promise<void>>();
  // The one state per ID that may be used. Asking for another supersedes the earlier one.
  const current = new Map<string, number>();
  let generations = 0;
  // Work each state registered with `track`, so removal and takeover wait for it to settle.
  const running = new Map<string, Set<{ generation: number; settled: Promise<void> }>>();

  /** Wait for the work of every state of `id` up to `generation`; newer states wait on us. */
  async function settleWork(id: string, generation: number): Promise<void> {
    const waits = [...(running.get(id) ?? [])]
      .filter((entry) => entry.generation <= generation)
      .map((entry) => entry.settled);
    await Promise.all(waits);
  }

  // IDs whose removal failed in this process: the next claim of one removes it first.
  const failed = new Set<string>();
  const directories = options.directories ?? createInstanceDirectories(options.paseoHome);
  const secrets = options.secrets ?? createInstanceSecrets(options.database);

  // Everything that deletes an ID's state runs here, one at a time per ID, so a claim and a
  // retirement of the same ID never interleave.
  function enqueue<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(id) ?? Promise.resolve();
    const run = previous.then(work);
    const settled: Promise<void> = run
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (queues.get(id) === settled) queues.delete(id);
      });
    queues.set(id, settled);
    return run;
  }

  async function removeOwnedDirectory(id: string): Promise<void> {
    if (await secrets.ownsDirectory(id)) await directories.remove(id);
  }

  /** Delete both even when the first fails, so one stuck file never keeps the keys. */
  async function removeState(id: string): Promise<void> {
    const failures: unknown[] = [];
    let directoryRemoved = true;
    try {
      await removeOwnedDirectory(id);
    } catch (error) {
      directoryRemoved = false;
      failures.push(error);
    }
    try {
      await (directoryRemoved ? secrets.deleteInstance(id) : secrets.abandon(id));
    } catch (error) {
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, `Removing provider instance "${id}" failed.`);
    }
  }

  return {
    directoryPath: (id) => directories.pathFor(id),
    forInstance(id, baseProvider) {
      // An invalid ID never reaches the secrets file or the filesystem.
      directories.pathFor(id);
      generations += 1;
      const generation = generations;
      current.set(id, generation);
      let retired = false;
      let claimed: Promise<void> | undefined;
      let ensuring: Promise<string> | undefined;

      const isSuperseded = () => current.get(id) !== generation;

      function assertNotRetired(): void {
        if (retired || isSuperseded()) {
          throw new ProviderInstanceConfigurationError(`Provider "${id}" was removed.`);
        }
      }

      async function claim(): Promise<void> {
        const owner = await secrets.owner(id);
        const deletionPending = failed.has(id) || (await secrets.hasPendingDeletion(id));
        if (owner === baseProvider && !deletionPending) return;
        if (owner !== undefined || deletionPending) await removePrevious();
        await secrets.setOwner(id, baseProvider);
      }

      /** Nothing is handed to this state while anything of the previous one may remain. */
      async function removePrevious(): Promise<void> {
        try {
          await removeOwnedDirectory(id);
          await secrets.deleteInstance(id);
        } catch (error) {
          throw new ProviderInstanceConfigurationError(
            `Provider "${id}" cannot start: removing the previous instance with this ID failed, so its files or keys may remain.`,
            { cause: error },
          );
        }
        failed.delete(id);
      }

      async function open(): Promise<void> {
        assertNotRetired();
        await (queues.get(id) ?? Promise.resolve());
        assertNotRetired();
        claimed ??= enqueue(id, async () => {
          assertNotRetired();
          // A hook of the state this one replaced may still be using the directory.
          await settleWork(id, generation - 1);
          await claim();
        }).catch((error: unknown) => {
          claimed = undefined;
          throw error;
        });
        await claimed;
        assertNotRetired();
      }

      async function createOrOpenDirectory(): Promise<string> {
        const owned = await secrets.ownsDirectory(id);
        return directories.ensure(id, {
          recordOwnership: owned ? undefined : () => secrets.recordDirectory(id),
        });
      }

      return {
        track(work) {
          const entry = {
            generation,
            settled: work
              .then(
                () => undefined,
                () => undefined,
              )
              .finally(() => running.get(id)?.delete(entry)),
          };
          running.set(id, (running.get(id) ?? new Set()).add(entry));
          return work;
        },
        isRetired: () => retired || isSuperseded(),
        async ensureDirectory() {
          await open();
          // Between creating the directory and recording it, it looks like a folder the user owns.
          ensuring ??= createOrOpenDirectory().finally(() => {
            ensuring = undefined;
          });
          return ensuring;
        },
        async readSecrets() {
          await open();
          return secrets.get(id);
        },
        async setSecrets(updates) {
          await open();
          await secrets.set(id, updates);
        },
        async secretStatus(keys) {
          await open();
          return secrets.secretStatus(id, keys);
        },
        retire(beforeRemoval) {
          // A state that was replaced must not delete what its replacement saved.
          if (isSuperseded()) {
            return Promise.reject(
              new ProviderInstanceConfigurationError(`Provider "${id}" was replaced.`),
            );
          }
          retired = true;
          return enqueue(id, async () => {
            let workFailure: { error: unknown } | undefined;
            try {
              await settleWork(id, generation);
              await beforeRemoval({
                ownsDirectory: () => secrets.ownsDirectory(id),
                async readSecrets() {
                  return (await secrets.owner(id)) === baseProvider ? secrets.get(id) : undefined;
                },
              });
            } catch (error) {
              workFailure = { error };
            }
            try {
              await removeState(id);
              failed.delete(id);
            } catch (error) {
              failed.add(id);
              throw error;
            }
            if (workFailure) throw workFailure.error;
          });
        },
      };
    },
  };
}
