import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { storedSecret } from "./fields.js";
import { writePrivateFileAtomic } from "../../../private-files.js";

const SecretsFileSchema = z.object({
  version: z.literal(1),
  instances: z.record(z.string(), z.record(z.string(), z.string())),
  /** The provider each instance ID was last used with. Its secrets are only ever shown to it. */
  owners: z.record(z.string(), z.string()).default({}),
  /** IDs whose directory could not be deleted: whoever claims one next removes it first. */
  pendingDeletion: z.array(z.string()).optional(),
});

type SecretsFile = z.infer<typeof SecretsFileSchema>;

export interface InstanceSecrets {
  get(id: string): Promise<Record<string, string>>;
  /** A string stores a secret, null clears it, and keys left out stay as they are. */
  set(id: string, updates: Readonly<Record<string, string | null>>): Promise<void>;
  /** Drops the instance's secrets, its recorded owner and any pending deletion. */
  deleteInstance(id: string): Promise<void>;
  /**
   * Drops the instance's secrets and owner and records that its directory still has to be
   * deleted, so whoever claims the ID next removes it first, even after a daemon restart.
   */
  abandon(id: string): Promise<void>;
  /** Whether a failed directory deletion is still waiting to be redone for this ID. */
  hasPendingDeletion(id: string): Promise<boolean>;
  /** The base provider this ID was last used with, or undefined when it never was. */
  owner(id: string): Promise<string | undefined>;
  setOwner(id: string, baseProvider: string): Promise<void>;
  /** Whether each of `keys` has a stored value. Never returns a value. */
  secretStatus(id: string, keys: readonly string[]): Promise<Record<string, boolean>>;
}

/** The saved secrets of one instance; own keys only, so an ID like `constructor` finds nothing. */
function instanceSecrets(file: SecretsFile, id: string): Record<string, string> {
  return Object.hasOwn(file.instances, id) ? file.instances[id] : {};
}

export function createInstanceSecrets(paseoHome: string): InstanceSecrets {
  const filePath = path.join(paseoHome, "provider-secrets.json");
  // Updates read the whole file and write it back, so they run one at a time.
  let queue: Promise<unknown> = Promise.resolve();

  function serialized<T>(task: () => Promise<T>): Promise<T> {
    const run = queue.then(task, task);
    queue = run.catch(() => {});
    return run;
  }

  async function read(): Promise<SecretsFile> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { version: 1, instances: {}, owners: {} };
      }
      throw error;
    }
    // A file we cannot read is never replaced: writing over it would destroy the user's secrets.
    // The parser's own message can echo a fragment of the file, so it is left out of the error.
    try {
      return SecretsFileSchema.parse(JSON.parse(raw));
    } catch {
      throw new Error(`Cannot read ${filePath} (provider-secrets): the file is not valid.`);
    }
  }

  function write(file: SecretsFile): Promise<void> {
    const { pendingDeletion, ...rest } = file;
    const saved = pendingDeletion?.length ? file : rest;
    return writePrivateFileAtomic(filePath, `${JSON.stringify(saved, null, 2)}\n`);
  }

  return {
    get: (id) => serialized(async () => ({ ...instanceSecrets(await read(), id) })),
    set: (id, updates) =>
      serialized(async () => {
        const file = await read();
        const next = { ...instanceSecrets(file, id) };
        for (const [key, value] of Object.entries(updates)) {
          if (value === null) {
            delete next[key];
          } else {
            next[key] = value;
          }
        }
        const { [id]: _previous, ...others } = file.instances;
        await write({
          ...file,
          instances: Object.keys(next).length > 0 ? { ...others, [id]: next } : others,
        });
      }),
    deleteInstance: (id) =>
      serialized(async () => {
        const file = await read();
        const pending = file.pendingDeletion ?? [];
        if (
          !Object.hasOwn(file.instances, id) &&
          !Object.hasOwn(file.owners, id) &&
          !pending.includes(id)
        ) {
          return;
        }
        const { [id]: _secrets, ...instances } = file.instances;
        const { [id]: _owner, ...owners } = file.owners;
        await write({
          version: 1,
          instances,
          owners,
          pendingDeletion: pending.filter((pendingId) => pendingId !== id),
        });
      }),
    abandon: (id) =>
      serialized(async () => {
        const file = await read();
        const { [id]: _secrets, ...instances } = file.instances;
        const { [id]: _owner, ...owners } = file.owners;
        const pending = file.pendingDeletion ?? [];
        await write({
          version: 1,
          instances,
          owners,
          pendingDeletion: pending.includes(id) ? pending : [...pending, id],
        });
      }),
    hasPendingDeletion: (id) =>
      serialized(async () => ((await read()).pendingDeletion ?? []).includes(id)),
    owner: (id) =>
      serialized(async () => {
        const { owners } = await read();
        return Object.hasOwn(owners, id) ? owners[id] : undefined;
      }),
    setOwner: (id, baseProvider) =>
      serialized(async () => {
        const file = await read();
        await write({ ...file, owners: { ...file.owners, [id]: baseProvider } });
      }),
    secretStatus: (id, keys) =>
      serialized(async () => {
        const stored = instanceSecrets(await read(), id);
        return Object.fromEntries(
          keys.map((key) => [key, storedSecret(stored, key) !== undefined]),
        );
      }),
  };
}
