import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { readImportedStore } from "./read-imported-store.mjs";

/**
 * Gives a copy of a Paseo home a source daemon's agents as the JSON files the target daemon
 * imports: from `paseo.db`, or with `copyJsonDirectory` when the source still keeps them in JSON.
 * Returns what was copied, or what `copyJsonDirectory` returns.
 *
 * COMPAT(agentStorageJsonImport): added in v0.23.0, remove after 2027-06-22. Without the import,
 * the target's `paseo.db` has to be given the rows directly.
 */
export function copyStoredAgents(sourceHome, targetHome, copyJsonDirectory) {
  const stored = readImportedStore(join(sourceHome, "paseo.db"), "agent_storage_meta", (database) =>
    writeAgentFiles(database, join(targetHome, "agents")),
  );
  return stored ?? copyJsonDirectory(join(sourceHome, "agents"), join(targetHome, "agents"));
}

function writeAgentFiles(database, directory) {
  mkdirSync(directory, { recursive: true });
  const copied = { files: 0, bytes: 0, skippedMissing: [] };
  for (const row of database.prepare("SELECT id, record_json FROM agents").iterate()) {
    writeFileSync(join(directory, `${row.id}.json`), row.record_json);
    copied.files += 1;
    copied.bytes += Buffer.byteLength(row.record_json);
  }
  return copied;
}
