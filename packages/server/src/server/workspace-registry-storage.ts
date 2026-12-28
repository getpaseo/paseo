import fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { writeJsonFileAtomic } from "./atomic-file.js";
import { exists, findBackups, moveToBackup } from "./file-backup.js";

// Keep the marker out of both legacy array files and the *.json metadata copied to dev homes.
function markerPath(filePath: string): string {
  return `${filePath}.sqlite-migrated`;
}

export interface WorkspaceRegistryFiles {
  filePath: string;
  legacyFilePath: string;
}

export function workspaceRegistryFiles(paseoHome: string): WorkspaceRegistryFiles {
  return {
    filePath: join(paseoHome, "projects", "workspaces.v2.json"),
    legacyFilePath: join(paseoHome, "projects", "workspaces.json"),
  };
}

export type WorkspaceRegistryStorageProblem =
  | "unreadable"
  | "migration_failed"
  | "write_failed"
  | "already_migrated";

export class WorkspaceRegistryStorageError extends Error {
  constructor(
    readonly filePath: string,
    readonly problem: WorkspaceRegistryStorageProblem,
    options: { cause?: unknown; backupFile?: string | null } = {},
  ) {
    super(describeStorageProblem(filePath, problem, options.backupFile ?? null), options);
    this.name = "WorkspaceRegistryStorageError";
  }
}

function describeStorageProblem(
  filePath: string,
  problem: WorkspaceRegistryStorageProblem,
  backupFile: string | null,
): string {
  if (problem === "unreadable") {
    return `Workspace registry ${filePath} cannot be read. No records were changed. Fix or remove the file, then restart the daemon.`;
  }
  if (problem === "migration_failed") {
    return `Workspace registry ${filePath} could not be imported into paseo.db. No records were changed. Fix or remove the file, then restart the daemon.`;
  }
  if (problem === "write_failed") {
    return `The workspace registry could not be written to paseo.db. The JSON files in ${dirname(filePath)} were not changed and still hold the workspaces. Keep them, fix the storage problem, then restart the daemon.`;
  }
  const restore = `Workspace registry ${filePath} was already moved into paseo.db, but this paseo.db does not hold it. Restore the paseo.db that goes with this home`;
  if (backupFile === null) return `${restore}, then restart the daemon.`;
  const backup = join(dirname(filePath), backupFile);
  return `${restore}, or copy ${backup} over ${filePath} and remove ${markerPath(filePath)} if present to import the records as they were before the move, then restart the daemon.`;
}

type StoredFile<TRecord> = { found: false } | { found: true; records: TRecord[] };

/**
 * The one strict single-file reader both registries share. A missing file is
 * `found: false` (callers decide empty vs legacy fallback); any other read,
 * parse, or schema failure throws instead of loading empty, because the next
 * write would replace what is on disk.
 */
export async function readRegistryRecordsFile<TRecord>(
  filePath: string,
  schema: z.ZodType<TRecord, unknown>,
): Promise<StoredFile<TRecord>> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { found: false };
    throw new WorkspaceRegistryStorageError(filePath, "unreadable", { cause: error });
  }
  try {
    return { found: true, records: z.array(schema).parse(JSON.parse(raw)) };
  } catch (error) {
    throw new WorkspaceRegistryStorageError(filePath, "unreadable", { cause: error });
  }
}

export async function existsLegacyWorkspaceRegistry(
  files: WorkspaceRegistryFiles,
): Promise<boolean> {
  return (await exists(files.filePath)) || (await exists(files.legacyFilePath));
}

/**
 * The records to import. An unreadable file throws instead of importing nothing, and a v2 file
 * that exists is authoritative even when it holds no records.
 */
export async function loadWorkspaceRecords<TRecord>(
  input: WorkspaceRegistryFiles & { schema: z.ZodType<TRecord, unknown> },
): Promise<StoredFile<TRecord>> {
  const current = await readRegistryRecordsFile(input.filePath, input.schema);
  if (current.found) return current;

  // COMPAT(workspaceRegistryV2): added in v0.22.0, remove after 2027-06-10 once no host
  // upgrades from a daemon older than v0.22.0.
  try {
    return await readRegistryRecordsFile(input.legacyFilePath, input.schema);
  } catch (error) {
    throw new WorkspaceRegistryStorageError(input.legacyFilePath, "migration_failed", {
      cause: error,
    });
  }
}

const TombstoneSchema = z.strictObject({
  migratedToSqlite: z.literal(true),
  /** The file the records were imported from, or null when there was none. */
  backupFile: z
    .string()
    .regex(/^workspaces(\.v2)?\.json\.migrated(-\d+)?$/)
    .nullable()
    .optional(),
  database: z.literal("paseo.db").optional(),
  migratedAt: z.string().optional(),
  message: z.string().optional(),
});

type WorkspaceRegistryTombstone = z.infer<typeof TombstoneSchema>;

/** The tombstone at `filePath`, or null when the file is missing or holds something else. */
async function readWorkspaceRegistryTombstone(
  filePath: string,
): Promise<WorkspaceRegistryTombstone | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    // A registry is a list, so only an object is worth parsing.
    if (!raw.trimStart().startsWith("{")) return null;
    return TombstoneSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

export async function assertWorkspaceRegistryNotMigrated(filePath: string): Promise<void> {
  const marker = markerPath(filePath);
  const tombstone = (await exists(marker))
    ? ((await readWorkspaceRegistryTombstone(marker)) ?? {})
    : await readWorkspaceRegistryTombstone(filePath);
  if (tombstone) {
    throw new WorkspaceRegistryStorageError(filePath, "already_migrated", tombstone);
  }
}

/** Safe to repeat if the daemon stops between the import commit and retirement. */
export async function retireLegacyWorkspaceRegistry(
  files: WorkspaceRegistryFiles,
  state: "pending" | "retired",
): Promise<void> {
  const marker = markerPath(files.filePath);

  // Early Nightlies marked the import retired with the marker in the legacy array file.
  const tombstone = await readWorkspaceRegistryTombstone(files.filePath);
  if (tombstone) {
    // The old message says to copy a backup over "this file", which is now the marker.
    await writeJsonFileAtomic(marker, { ...tombstone, message: undefined });
    await fs.unlink(files.filePath);
    return;
  }
  if (state === "retired" || (await exists(marker))) return;

  await moveToBackup(files.filePath);
  await moveToBackup(files.legacyFilePath);

  const backup =
    (await findBackups(files.filePath)).latest ?? (await findBackups(files.legacyFilePath)).latest;
  await writeJsonFileAtomic(marker, {
    migratedToSqlite: true,
    database: "paseo.db",
    backupFile: backup && basename(backup),
    migratedAt: new Date().toISOString(),
  });
}
