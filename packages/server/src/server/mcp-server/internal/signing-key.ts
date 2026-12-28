import { randomBytes } from "node:crypto";
import type { DaemonDatabase } from "../../database/index.js";

const KEY_BYTES = 32;

/** The stored key is unusable. OAuth stays off until the owner removes it. */
export class SigningKeyError extends Error {
  constructor() {
    super(
      "The stored OAuth signing key is damaged. Delete the mcp_server_oauth_keys row in paseo.db to create a new one; apps then sign in again.",
    );
    this.name = "SigningKeyError";
  }
}

interface KeyRow {
  signing_key: string;
}

/**
 * The key that signs OAuth client IDs, from the `mcp_server_oauth_keys` row in the daemon
 * database. The first call creates it. A new key signs every registered app out of the sign-in
 * flow, though not out of tokens already issued, so a damaged row throws instead of being replaced.
 */
export function loadSigningKey(database: DaemonDatabase, now: () => Date): Buffer {
  return database.write((sql) => {
    const row = sql.get<KeyRow>("SELECT signing_key FROM mcp_server_oauth_keys WHERE id = 1");
    if (row) {
      const stored = Buffer.from(row.signing_key, "base64url");
      if (stored.length !== KEY_BYTES || stored.toString("base64url") !== row.signing_key) {
        throw new SigningKeyError();
      }
      return stored;
    }
    const key = randomBytes(KEY_BYTES);
    sql.run(
      "INSERT INTO mcp_server_oauth_keys (id, signing_key, created_at) VALUES (1, ?, ?)",
      key.toString("base64url"),
      now().toISOString(),
    );
    return key;
  });
}
