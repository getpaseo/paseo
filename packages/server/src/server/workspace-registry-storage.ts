import fs from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

import { writeJsonFileAtomic } from "./atomic-file.js";

/**
 * The JSON files the workspace registry lived in before `paseo.db`.
 *
 * The first start with `paseo.db` imports `workspaces.v2.json`, or `workspaces.json` when a home
 * has no v2 file, renames what it read to `*.migrated`, and leaves a tombstone object at
 * `workspaces.v2.json`. A daemon from before the move expects a list there, so it refuses to
 * start instead of showing an empty host and writing a second registry beside this one.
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
  | "already_migrated";

export class WorkspaceRegistryStorageError extends Error {
  constructor(
    readonly filePath: string,
    readonly problem: WorkspaceRegistryStorageProblem,
    options?: { cause: unknown },
  ) {
    super(describeStorageProblem(filePath, problem), options);
    this.name = "WorkspaceRegistryStorageError";
  }
}

function describeStorageProblem(
  filePath: string,
  problem: WorkspaceRegistryStorageProblem,
): string {
  if (problem === "unreadable") {
    return `Workspace registry ${filePath} cannot be read. No records were changed. Fix or remove the file, then restart the daemon.`;
  }
  if (problem === "migration_failed") {
    return `Workspace registry ${filePath} could not be imported into paseo.db. No records were changed. Fix or remove the file, then restart the daemon.`;
  }
  return `Workspace registry ${filePath} was already moved into paseo.db, but this paseo.db does not hold it. Restore the paseo.db that goes with this home, or copy ${filePath}.migrated over ${filePath} to import the records as they were before the move, then restart the daemon.`;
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

const TombstoneSchema = z.object({ migratedToSqlite: z.literal(true) });

export async function isMigratedWorkspaceRegistry(filePath: string): Promise<boolean> {
  try {
    return TombstoneSchema.safeParse(JSON.parse(await fs.readFile(filePath, "utf8"))).success;
  } catch {
    return false;
  }
}

/**
 * Renames the imported files to `*.migrated` and writes the tombstone. Safe to repeat after a
 * crash at any step. A backup that already exists is never overwritten: the file that would
 * replace it stays where it is.
 */
export async function retireLegacyWorkspaceRegistry(
  files: WorkspaceRegistryFiles,
  logger: Logger,
): Promise<void> {
  if (!(await isMigratedWorkspaceRegistry(files.filePath))) {
    await renameToBackup(files.filePath, logger);
  }
  await renameToBackup(files.legacyFilePath, logger);
  if (await exists(files.filePath)) return;

  const backupFile = (await exists(backupPath(files.filePath)))
    ? "workspaces.v2.json.migrated"
    : "workspaces.json.migrated";
  await writeJsonFileAtomic(files.filePath, {
    migratedToSqlite: true,
    database: "paseo.db",
    backupFile,
    migratedAt: new Date().toISOString(),
    message: "Workspaces are stored in paseo.db. Update Paseo to open this home.",
  });
}

function backupPath(filePath: string): string {
  return `${filePath}.migrated`;
}

async function renameToBackup(filePath: string, logger: Logger): Promise<void> {
  if (!(await exists(filePath))) return;
  const backup = backupPath(filePath);
  if (await exists(backup)) {
    logger.warn({ filePath, backup }, "Kept a legacy workspace registry file: its backup exists");
    return;
  }
  await fs.rename(filePath, backup);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}
