import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { writePrivateFileAtomic } from "../private-files.js";

export async function readInstructionFile<T>(
  file: string,
  parse: (value: unknown) => T,
  initial: T,
): Promise<T> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return initial;
    throw error;
  }
  return parse(JSON.parse(raw));
}

export class InstructionPersistenceError extends Error {
  constructor(cause: unknown) {
    super("Could not persist host instructions", { cause });
  }
}

/** Serialize snapshots in admission order. After a failed write, restart from disk. */
export class InstructionFileWriter {
  private tail = Promise.resolve();

  constructor(private readonly file: string) {}

  settled(): Promise<void> {
    return this.tail;
  }

  async readSettled<T>(read: () => T): Promise<T> {
    for (;;) {
      const tail = this.tail;
      await tail;
      // A commit can publish a new snapshot while this read is waiting.
      if (tail === this.tail) return read();
    }
  }

  async readWithFallback<T, R>({
    read,
    load,
    withValue,
  }: {
    read: () => T | undefined;
    load: () => Promise<T | null>;
    withValue: (value: T | null) => R;
  }): Promise<R> {
    for (;;) {
      const tail = this.tail;
      await tail;
      if (tail !== this.tail) continue;
      const value = read() ?? (await load());
      if (tail === this.tail) return withValue(value);
    }
  }

  persist(value: unknown, beforeWrite?: () => Promise<void>): Promise<void> {
    const snapshot = JSON.stringify(value);
    this.tail = this.tail
      .then(async () => {
        await beforeWrite?.();
        return writePrivateFileAtomic(this.file, snapshot);
      })
      .catch((error: unknown) => {
        if (error instanceof InstructionPersistenceError) throw error;
        throw new InstructionPersistenceError(error);
      });
    return this.tail;
  }
}

const RECENT_RECEIPTS = 100;

/** Keep older receipts addressable by ID without rewriting their bodies on every state change. */
export class InstructionReceiptArchive<T> {
  constructor(
    private readonly options: {
      directory: string;
      parse: (value: unknown) => T;
      key: (record: T) => string;
      isTerminal: (record: T) => boolean;
    },
  ) {}

  read(key: string) {
    return readInstructionFile(this.file(key), this.options.parse, null);
  }

  partition(records: T[]) {
    const { isTerminal } = this.options;
    let remaining = records.filter(isTerminal).length - RECENT_RECEIPTS;
    const archived: T[] = [];
    if (remaining <= 0) return { active: records, archived };
    const active = records.filter((record) => {
      if (remaining <= 0 || !isTerminal(record)) return true;
      remaining--;
      archived.push(record);
      return false;
    });
    return { active, archived };
  }

  async save(records: T[]) {
    // The snapshot may drop these rows only after the immutable copies exist.
    for (const record of records) {
      await writePrivateFileAtomic(this.file(this.options.key(record)), JSON.stringify(record));
    }
  }

  private file(key: string) {
    return path.join(
      this.options.directory,
      createHash("sha256").update(key).digest("hex") + ".json",
    );
  }
}
