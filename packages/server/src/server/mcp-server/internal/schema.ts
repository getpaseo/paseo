import type { SchemaModule } from "../../database/index.js";

/**
 * Bearer tokens the owner created. `secret_hash` is the SHA-256 hex of the secret, so reading the
 * table does not reveal a usable token. `permissions_json` is a JSON array of daemon permissions.
 */
const SCHEMA_V1 = `
CREATE TABLE mcp_server_credentials (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  permissions_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  expires_at TEXT
);
`;

/**
 * OAuth sign-in. `auth_kind` tells a token the owner created (`token`) from one issued to an app
 * the owner approved (`oauth`), and `redirect_host` records where that app's browser returned.
 * The single row of `mcp_server_oauth_keys` holds the base64url HMAC key that signs OAuth client
 * IDs, so registered apps keep working across restarts.
 */
const SCHEMA_V2 = `
ALTER TABLE mcp_server_credentials ADD COLUMN auth_kind TEXT NOT NULL DEFAULT 'token';
ALTER TABLE mcp_server_credentials ADD COLUMN redirect_host TEXT;
CREATE TABLE mcp_server_oauth_keys (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  signing_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

/** The MCP Server's schema in the daemon database. */
export const mcpServerSchema: SchemaModule = {
  name: "mcp_server",
  migrations: [{ up: (sql) => sql.exec(SCHEMA_V1) }, { up: (sql) => sql.exec(SCHEMA_V2) }],
};
