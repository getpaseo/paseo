import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Completes a copy of a Paseo home's JSON metadata. A daemon that has moved workspaces into
 * `paseo.db` leaves only a placeholder in their JSON file, so the copy is given the stored records
 * as the file the target daemon imports. Leaves the copy alone if the source has not moved them.
 *
 * COMPAT(workspaceRegistryJsonImport): added in v0.23.0, remove after 2027-06-22. Without the import,
 * the target's `paseo.db` has to be given the rows directly.
 */
export function copyStoredWorkspaces(sourceHome, targetHome) {
  const records = readStoredWorkspaceJson(join(sourceHome, "paseo.db"));
  if (records === null) {
    return;
  }

  mkdirSync(join(targetHome, "projects"), { recursive: true });
  writeFileSync(join(targetHome, "projects", "workspaces.v2.json"), `[${records.join(",")}]`);
}

/**
 * The stored records as JSON texts in registry order, read without disturbing a running daemon.
 * Null if the database is missing or has not taken over the workspaces.
 */
export function readStoredWorkspaceJson(databasePath) {
  if (!existsSync(databasePath)) {
    return null;
  }

  const database = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
  try {
    if (!holdsWorkspaces(database)) {
      return null;
    }

    return database
      .prepare("SELECT record_json FROM workspaces ORDER BY rowid")
      .all()
      .map((row) => row.record_json);
  } finally {
    database.close();
  }
}

/** The daemon records its import in the same transaction as the imported rows. */
function holdsWorkspaces(database) {
  const table = database
    .prepare("SELECT 1 FROM sqlite_master WHERE name = 'workspace_registry_meta'")
    .get();
  if (!table) {
    return false;
  }

  const marker = database
    .prepare("SELECT 1 FROM workspace_registry_meta WHERE key = 'legacy_json_import_v1'")
    .get();
  return marker !== undefined;
}
