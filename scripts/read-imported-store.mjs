import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * Runs `read` over a home's `paseo.db`, read-only so a running daemon is not disturbed. Returns
 * null unless the store that owns `metaTable` has imported its JSON: the daemon records that in the
 * same transaction as the last imported rows.
 */
export function readImportedStore(databasePath, metaTable, read) {
  if (!existsSync(databasePath)) {
    return null;
  }

  const database = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
  try {
    return hasImported(database, metaTable) ? read(database) : null;
  } finally {
    database.close();
  }
}

function hasImported(database, metaTable) {
  const table = database.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(metaTable);
  if (!table) {
    return false;
  }

  const marker = database
    .prepare(`SELECT 1 FROM ${metaTable} WHERE key = 'legacy_json_import_v1'`)
    .get();
  return marker !== undefined;
}
