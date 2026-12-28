import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import pLimit from "p-limit";

import type { StoredAgentRecord } from "./agent-storage.js";
import type { AgentLegacyImport, AgentStorageTable } from "./agent-storage-table.js";

const IMPORT_BATCH_SIZE = 2000;
const READ_CONCURRENCY = 64;

/**
 * Imports the JSON records agents lived in before `paseo.db`: `<id>.json` in the directory or one
 * directory below it. A file that does not parse is skipped; a file that cannot be read throws, so
 * the import is retried instead of leaving the agent out for good. Renaming the directory, skipped
 * files included, is the caller's step, once the marker says it is `pending`.
 */
// COMPAT(agentStorageJsonImport): added in v0.23.0, remove after 2027-06-22 once no host
// upgrades from a daemon that kept agents in JSON.
export async function importLegacyAgentRecords(input: {
  directory: string;
  table: AgentStorageTable;
  parse: (value: unknown) => StoredAgentRecord;
  logger: Logger;
}): Promise<AgentLegacyImport> {
  const { directory, table, parse, logger } = input;
  const files = await listRecordFiles(directory);
  if (files.length === 0) {
    const marker: AgentLegacyImport = { importedCount: 0, skippedCount: 0, legacyDir: "retired" };
    table.markLegacyImport(marker);
    return marker;
  }

  const found = new Map<string, string>();
  let skippedCount = 0;
  async function readRecord(filePath: string): Promise<StoredAgentRecord[]> {
    const content = await fs.readFile(filePath, "utf8");
    try {
      const record = parse(JSON.parse(content));
      const other = found.get(record.id);
      if (other) {
        logger.warn(
          { agentId: record.id, filePaths: [other, filePath] },
          "Agent has two records; keeping the newer one",
        );
      }
      found.set(record.id, filePath);
      // An archived agent owes no resume, and startup does not read it to say so.
      const stale = record.archivedAt && record.resumeOnStartup;
      return [stale ? { ...record, resumeOnStartup: false } : record];
    } catch (error) {
      skippedCount += 1;
      logger.error({ err: error, filePath }, "Skipping invalid agent record");
      return [];
    }
  }

  const limit = pLimit(READ_CONCURRENCY);
  async function readBatch(start: number): Promise<StoredAgentRecord[]> {
    const batch = files.slice(start, start + IMPORT_BATCH_SIZE);
    const records = await Promise.all(batch.map((file) => limit(() => readRecord(file))));
    return records.flat();
  }

  let start = 0;
  for (; start + IMPORT_BATCH_SIZE < files.length; start += IMPORT_BATCH_SIZE) {
    table.importLegacy(await readBatch(start));
  }
  const last = await readBatch(start);
  const marker: AgentLegacyImport = {
    importedCount: found.size,
    skippedCount,
    legacyDir: "pending",
  };
  table.importLegacy(last, marker);
  logger.info(
    { records: found.size, skipped: skippedCount },
    "Imported agent records into paseo.db",
  );
  return marker;
}

/** Sorted, so that of two equally new records for one agent the same one wins every time. */
async function listRecordFiles(directory: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readEntries(directory)) {
    const entryPath = path.join(directory, entry.name);
    if (isRecordFile(entry)) files.push(entryPath);
    if (!entry.isDirectory()) continue;
    for (const child of await readEntries(entryPath)) {
      if (isRecordFile(child)) files.push(path.join(entryPath, child.name));
    }
  }
  return files.sort();
}

function isRecordFile(entry: Dirent): boolean {
  return entry.isFile() && entry.name.endsWith(".json") && !entry.name.startsWith(".");
}

async function readEntries(directory: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
