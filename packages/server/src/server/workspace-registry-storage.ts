import fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { z } from "zod";

import { renameWithWindowsRetry, writeJsonFileAtomic } from "./atomic-file.js";

/**
 * The JSON files the workspace registry lived in before `paseo.db`.
 *
 * The first start with `paseo.db` imports `workspaces.v2.json`, or `workspaces.json` when a home
 * has no v2 file, renames what it read to `*.migrated`, and leaves a tombstone object at
 * `workspaces.v2.json`. A home with no file to import gets the tombstone too. A daemon from before
 * the move expects a list there, so it refuses to start instead of showing an empty host and
 * writing a second registry beside this one.
 */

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
  return `${restore}, or copy ${backup} over ${filePath} to import the records as they were before the move, then restart the daemon.`;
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

const TombstoneSchema = z.object({
  migratedToSqlite: z.literal(true),
  /** The file the records were imported from, or null when there was none. */
  backupFile: z.string().nullable(),
});

export type WorkspaceRegistryTombstone = z.infer<typeof TombstoneSchema>;

/** The tombstone at `filePath`, or null when the file is missing or holds something else. */
export async function readWorkspaceRegistryTombstone(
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

/**
 * Renames the imported files to backups and writes the tombstone. Safe to repeat after a crash at
 * any step. A backup is never overwritten: a later one gets a number.
 */
export async function retireLegacyWorkspaceRegistry(files: WorkspaceRegistryFiles): Promise<void> {
  if (await readWorkspaceRegistryTombstone(files.filePath)) {
    await moveToBackup(files.legacyFilePath);
    return;
  }
  await moveToBackup(files.filePath);
  await moveToBackup(files.legacyFilePath);

  const backup =
    (await findBackups(files.filePath)).latest ?? (await findBackups(files.legacyFilePath)).latest;
  await writeJsonFileAtomic(files.filePath, describeTombstone(backup && basename(backup)));
}

function describeTombstone(backupFile: string | null) {
  const moved = "Workspaces are stored in paseo.db. Update Paseo to open this home.";
  const rollback = backupFile
    ? ` An older version starts only after ${backupFile} is copied over this file. It shows workspaces as they were at the move, and updating again returns to paseo.db, ignoring changes made in between.`
    : "";
  return {
    migratedToSqlite: true,
    database: "paseo.db",
    backupFile,
    migratedAt: new Date().toISOString(),
    message: `${moved}${rollback}`,
  };
}

/** `*.migrated`, then `*.migrated-2` and so on. */
async function findBackups(filePath: string): Promise<{ latest: string | null; next: string }> {
  let latest: string | null = null;
  let next = `${filePath}.migrated`;
  for (let number = 2; await exists(next); number += 1) {
    latest = next;
    next = `${filePath}.migrated-${number}`;
  }
  return { latest, next };
}

async function moveToBackup(filePath: string): Promise<void> {
  if (!(await exists(filePath))) return;
  await renameWithWindowsRetry(filePath, (await findBackups(filePath)).next);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
