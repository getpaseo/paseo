import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { Logger } from "pino";
import { z } from "zod";

import type { DaemonDatabase } from "./database/index.js";
import { moveToBackup } from "./file-backup.js";

/** How long a finished receipt still answers a retry. Unfinished receipts are kept for good. */
export const RECEIPT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const IMPORT_CHUNK_FILES = 2000;
const IMPORT_READ_CONCURRENCY = 32;
const LEGACY_IMPORT_KEY = "legacy_json_import_v1";

const LegacyImportSchema = z.object({
  importedCount: z.number(),
  skippedCount: z.number(),
  prunedOnImportCount: z.number(),
  /** `pending` until the imported directory is renamed to a backup. */
  legacyDir: z.enum(["pending", "retired"]),
});

type LegacyImport = z.infer<typeof LegacyImportSchema>;
export type LegacyImportCounts = Omit<LegacyImport, "legacyDir">;

export interface ReceiptLifecycleOptions {
  database: DaemonDatabase;
  /** The store's key/value table. */
  metaTable: "creation_store_meta" | "message_receipts_meta";
  /** Where the store kept one JSON file per receipt before `paseo.db`. */
  legacyDirectory: string;
  /** Copies `legacyDirectory` into the store. Must be safe to repeat after a crash. */
  importLegacy: (cutoffMs: number) => Promise<LegacyImportCounts>;
  /** Deletes up to `limit` finished receipts last written before `beforeMs`; returns how many. */
  prune: (beforeMs: number, limit: number) => number;
  pruneBatchSize: number;
  retentionMs?: number;
  logger: Logger;
}

/**
 * What a receipt store needs before and after serving requests: the one-time import of its JSON
 * directory, then pruning of expired receipts until `close`.
 */
export class ReceiptLifecycle {
  private starting: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly options: ReceiptLifecycleOptions) {}

  /** Resolves once the legacy receipts are readable. A failed import is retried by the next call. */
  ready(): Promise<void> {
    this.starting ??= this.start().catch((error) => {
      this.starting = null;
      throw error;
    });
    return this.starting;
  }

  /** Stops pruning, so the database can be closed. */
  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async start(): Promise<void> {
    const imported = this.readLegacyImport() ?? (await this.importOnce());
    if (imported.legacyDir === "pending") await this.retireLegacyDirectory(imported);
    await this.pruneExpired();
    if (this.closed) return;
    this.timer = setInterval(() => void this.pruneExpired(), PRUNE_INTERVAL_MS);
    this.timer.unref();
  }

  private async importOnce(): Promise<LegacyImport> {
    const { legacyDirectory, importLegacy, logger } = this.options;
    if (!(await isPresent(legacyDirectory))) {
      const nothing: LegacyImport = {
        importedCount: 0,
        skippedCount: 0,
        prunedOnImportCount: 0,
        legacyDir: "retired",
      };
      this.writeLegacyImport(nothing);
      return nothing;
    }
    const counts = await importLegacy(this.cutoff());
    const marker: LegacyImport = { ...counts, legacyDir: "pending" };
    this.writeLegacyImport(marker);
    logger.info({ ...counts, legacyDirectory }, "Imported receipts into paseo.db");
    return marker;
  }

  // The database is authoritative from the import on, so a failure here only delays the cleanup.
  private async retireLegacyDirectory(imported: LegacyImport): Promise<void> {
    const { legacyDirectory, logger } = this.options;
    try {
      await moveToBackup(legacyDirectory);
      this.writeLegacyImport({ ...imported, legacyDir: "retired" });
    } catch (err) {
      logger.warn(
        { err, legacyDirectory },
        "Failed to retire the imported receipt directory; retrying on the next start",
      );
    }
  }

  private async pruneExpired(): Promise<void> {
    const { prune, pruneBatchSize, logger } = this.options;
    const cutoff = this.cutoff();
    try {
      while (!this.closed && prune(cutoff, pruneBatchSize) === pruneBatchSize) {
        await yieldToEventLoop();
      }
    } catch (err) {
      // Runs from a timer: a failed delete must not take the daemon down.
      logger.warn({ err }, "Failed to prune expired receipts");
    }
  }

  private cutoff(): number {
    return Date.now() - (this.options.retentionMs ?? RECEIPT_RETENTION_MS);
  }

  private readLegacyImport(): LegacyImport | null {
    const row = this.options.database.read((sql) =>
      sql.get<{ value: string }>(
        `SELECT value FROM ${this.options.metaTable} WHERE key = ?`,
        LEGACY_IMPORT_KEY,
      ),
    );
    return row ? LegacyImportSchema.parse(JSON.parse(row.value)) : null;
  }

  private writeLegacyImport(marker: LegacyImport): void {
    this.options.database.write((sql) => {
      sql.run(
        `INSERT INTO ${this.options.metaTable} (key, value) VALUES (?, ?) ` +
          "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        LEGACY_IMPORT_KEY,
        JSON.stringify(marker),
      );
    });
  }
}

export interface LegacyFile {
  /** The file name without its suffix. */
  name: string;
  contents: string;
  mtimeMs: number;
}

/**
 * Feeds the files in `directory` ending in `suffix` to `insert`, a bounded chunk at a time. `read`
 * returns the row to insert, or null for a receipt that has expired. A file it cannot parse is
 * logged and skipped; it stays in the directory's backup.
 */
export async function importLegacyFiles<Row>(input: {
  directory: string;
  suffix: ".json" | ".claim";
  read: (file: LegacyFile) => Row | null;
  insert: (rows: Row[]) => void;
  logger: Logger;
}): Promise<LegacyImportCounts> {
  const { directory, suffix, read, insert, logger } = input;
  const names = (await readdir(directory)).filter((name) => name.endsWith(suffix));
  const counts = { importedCount: 0, skippedCount: 0, prunedOnImportCount: 0 };
  for (let start = 0; start < names.length; start += IMPORT_CHUNK_FILES) {
    const chunk = names.slice(start, start + IMPORT_CHUNK_FILES);
    const rows: Row[] = [];
    for (const file of await readFiles(directory, chunk, suffix)) {
      try {
        const row = read(file);
        if (row === null) counts.prunedOnImportCount += 1;
        else rows.push(row);
      } catch (err) {
        counts.skippedCount += 1;
        logger.error({ err, file: join(directory, file.name + suffix) }, "Skipped a receipt");
      }
    }
    insert(rows);
    counts.importedCount += rows.length;
  }
  return counts;
}

async function readFiles(
  directory: string,
  names: readonly string[],
  suffix: string,
): Promise<LegacyFile[]> {
  const files: LegacyFile[] = [];
  for (let start = 0; start < names.length; start += IMPORT_READ_CONCURRENCY) {
    const reads = names.slice(start, start + IMPORT_READ_CONCURRENCY).map(async (name) => {
      const file = join(directory, name);
      const [contents, { mtimeMs }] = await Promise.all([readFile(file, "utf8"), stat(file)]);
      return { name: name.slice(0, -suffix.length), contents, mtimeMs };
    });
    files.push(...(await Promise.all(reads)));
  }
  return files;
}

// Unlike `exists`, this throws when it cannot tell: taking that for absent skips the import for good.
async function isPresent(directory: string): Promise<boolean> {
  try {
    await stat(directory);
    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
}
