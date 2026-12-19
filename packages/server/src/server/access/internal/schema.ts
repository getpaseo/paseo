import type { SchemaModule } from "../../database/index.js";
import { OWNER_PERMISSIONS } from "../../authorization/index.js";

const SCHEMA_V1 = `
CREATE TABLE access_policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  mode TEXT NOT NULL CHECK (mode IN ('open', 'protected')),
  relay_requires_auth INTEGER NOT NULL DEFAULT 0 CHECK (relay_requires_auth IN (0, 1)),
  updated_at TEXT NOT NULL
);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('owner', 'user', 'service')),
  label TEXT NOT NULL,
  avatar_revision TEXT,
  permissions_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE TABLE device_credentials (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  alg TEXT NOT NULL CHECK (alg IN ('ed25519')),
  public_key_b64 TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  client_type TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX idx_device_credentials_account
  ON device_credentials (account_id);

CREATE TABLE pairing_invitations (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('existing_account', 'new_account')),
  target_account_id TEXT REFERENCES accounts(id),
  target_label TEXT,
  target_permissions_json TEXT,
  expires_at TEXT NOT NULL,
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at TEXT NOT NULL,
  consumed_at TEXT
);

CREATE INDEX idx_pairing_invitations_expires
  ON pairing_invitations (expires_at);
`;

/** The daemon access, accounts, device credentials, and pairing invitations schema. */
export const accessSchema: SchemaModule = {
  name: "access",
  migrations: [
    {
      up: (sql) => {
        sql.exec(SCHEMA_V1);
        const nowIso = new Date().toISOString();
        sql.run(
          "INSERT OR IGNORE INTO access_policy (id, mode, relay_requires_auth, updated_at) VALUES (1, 'open', 0, ?)",
          nowIso,
        );
        sql.run(
          "INSERT OR IGNORE INTO accounts (id, kind, label, avatar_revision, permissions_json, created_at, revoked_at) VALUES ('owner', 'owner', 'Owner', NULL, ?, ?, NULL)",
          JSON.stringify(OWNER_PERMISSIONS),
          nowIso,
        );
      },
    },
  ],
};
