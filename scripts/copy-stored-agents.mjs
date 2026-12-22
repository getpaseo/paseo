import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Gives a copy of a Paseo home the agents a source daemon keeps in `paseo.db`, as the JSON files
 * the target daemon imports. Returns null, writing nothing, when the source still keeps its agents
 * in JSON.
 *
 * COMPAT(agentStorageJsonImport): added in v0.23.0, remove after 2027-06-22. Without the import,
 * the target's `paseo.db` has to be given the rows directly.
 *
 * @returns {{ files: number, bytes: number } | null}
 */
export function copyStoredAgents(sourceHome, targetHome) {
  const databasePath = join(sourceHome, "paseo.db");
  if (!existsSync(databasePath)) {
    return null;
  }

  // Read-only, so a running daemon is not disturbed.
  const database = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
  try {
    if (!holdsAgents(database)) {
      return null;
    }

    const directory = join(targetHome, "agents");
    mkdirSync(directory, { recursive: true });
    const copied = { files: 0, bytes: 0 };
    for (const row of database.prepare("SELECT id, record_json FROM agents").iterate()) {
      writeFileSync(join(directory, `${row.id}.json`), row.record_json);
      copied.files += 1;
      copied.bytes += Buffer.byteLength(row.record_json);
    }
    return copied;
  } finally {
    database.close();
  }
}

/** The daemon records its import in the same transaction as the last imported rows. */
function holdsAgents(database) {
  const table = database
    .prepare("SELECT 1 FROM sqlite_master WHERE name = 'agent_storage_meta'")
    .get();
  if (!table) {
    return false;
  }

  const marker = database
    .prepare("SELECT 1 FROM agent_storage_meta WHERE key = 'legacy_json_import_v1'")
    .get();
  return marker !== undefined;
}
