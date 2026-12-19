import fs from "node:fs/promises";
import { join } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

/**
 * The workspace registry's records on disk.
 *
 * `workspaces.v2.json` holds every workspace, with or without a project, and is the only file
 * this daemon writes. The first start after an upgrade copies `workspaces.json` into it once.
 * From then on `workspaces.json` is never read or written, even when `workspaces.v2.json` holds
 * no records. A daemon from before the upgrade keeps using `workspaces.json`, so after a
 * downgrade the two files diverge and the next upgrade keeps the v2 side.
 *
 * Why a new file instead of adding projectless records to `workspaces.json`: an older daemon
 * parses `projectId` as a required string. One `projectId: null` record makes it drop the whole
 * file and overwrite it on its next write. The cost is that a downgrade does not see changes
 * made after the upgrade, and changes it makes are not seen after the next upgrade.
 */

export function workspaceRegistryFiles(paseoHome: string): {
  filePath: string;
  legacyFilePath: string;
} {
  return {
    filePath: join(paseoHome, "projects", "workspaces.v2.json"),
    legacyFilePath: join(paseoHome, "projects", "workspaces.json"),
  };
}

export class WorkspaceRegistryStorageError extends Error {
  constructor(
    readonly filePath: string,
    readonly problem: "unreadable" | "migration_failed",
    options: { cause: unknown },
  ) {
    super(
      problem === "unreadable"
        ? `Workspace registry ${filePath} cannot be read. No records were changed. Fix or remove the file, then restart the daemon.`
        : `Workspace registry ${filePath} could not be created from the previous registry. No records were changed. Restart the daemon to retry.`,
      options,
    );
    this.name = "WorkspaceRegistryStorageError";
  }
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
  return readRecordsFile(filePath, schema);
}

async function readRecordsFile<TRecord>(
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

export async function existsWorkspaceRegistryOnDisk(input: {
  filePath: string;
  legacyFilePath: string | null;
}): Promise<boolean> {
  for (const filePath of [input.filePath, input.legacyFilePath]) {
    if (!filePath) continue;
    try {
      await fs.access(filePath);
      return true;
    } catch {
      // Not there.
    }
  }
  return false;
}

/**
 * The authoritative records. An unreadable `workspaces.v2.json` or `workspaces.json` throws
 * instead of loading empty, because the next write would replace what is on disk.
 */
export async function loadWorkspaceRecords<TRecord>(input: {
  filePath: string;
  legacyFilePath: string | null;
  schema: z.ZodType<TRecord, unknown>;
  writeRecords: (filePath: string, records: readonly TRecord[]) => Promise<void>;
  logger: Logger;
}): Promise<TRecord[]> {
  const current = await readRecordsFile(input.filePath, input.schema);
  if (current.found) return current.records;

  // COMPAT(workspaceRegistryV2): added in v0.22.0, remove after 2027-06-10 once no host
  // upgrades from a daemon older than v0.22.0.
  const legacy = input.legacyFilePath
    ? await readRecordsFile(input.legacyFilePath, input.schema)
    : ({ found: false } as const);
  if (!legacy.found) return [];
  try {
    await input.writeRecords(input.filePath, legacy.records);
  } catch (error) {
    throw new WorkspaceRegistryStorageError(input.filePath, "migration_failed", { cause: error });
  }
  input.logger.info(
    { from: input.legacyFilePath, to: input.filePath, records: legacy.records.length },
    "Migrated the workspace registry to its v2 file",
  );
  return legacy.records;
}
