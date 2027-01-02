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

// Accounts differ only in what they may do, so `kind` gives way to a flag for software accounts.
// Columns change in place: rebuilding the table would mean suspending the foreign keys that
// credentials and invitations hold on it, which SQLite cannot do inside the migration transaction.
const SCHEMA_V2 = `
ALTER TABLE accounts ADD COLUMN service INTEGER NOT NULL DEFAULT 0 CHECK (service IN (0, 1));
UPDATE accounts SET service = 1 WHERE kind = 'service';
ALTER TABLE accounts ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE accounts DROP COLUMN kind;
`;

const SCHEMA_V3 = `
ALTER TABLE accounts ADD COLUMN external_provider TEXT;
ALTER TABLE accounts ADD COLUMN external_subject TEXT;
CREATE UNIQUE INDEX idx_accounts_external_subject
  ON accounts (external_provider, external_subject)
  WHERE external_provider IS NOT NULL AND external_subject IS NOT NULL;
`;

// NULL never expires. A daemon that opens this store must refuse a sign-in past its expiry.
const SCHEMA_V4 = `
ALTER TABLE device_credentials ADD COLUMN expires_at TEXT;
`;

// A pairing is who a host is here: one key and one account, both gone with it. A token may outlive
// the pairings it made, so `paired_by_token_id` is a record and not a reference.
const SCHEMA_V5 = `
CREATE TABLE host_pairings (
  id TEXT PRIMARY KEY,
  peer_server_id TEXT NOT NULL UNIQUE,
  peer_signing_key_b64 TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id),
  label TEXT NOT NULL,
  paired_by_token_id TEXT,
  created_at TEXT NOT NULL
);

-- local_permissions_json: NULL waits for someone to choose, and '[]' grants nothing.
-- expires_at: NULL never expires.
-- seq: the order tokens were issued in.
CREATE TABLE host_pairing_tokens (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  name TEXT,
  local_permissions_json TEXT,
  reusable INTEGER NOT NULL DEFAULT 0 CHECK (reusable IN (0, 1)),
  uses_count INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_by_account_id TEXT NOT NULL REFERENCES accounts(id),
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  revoked_at TEXT
);

-- A removed host cannot use the tokens issued up to then.
CREATE TABLE host_removals (
  peer_signing_key_b64 TEXT PRIMARY KEY,
  last_token_seq INTEGER NOT NULL
);
`;

/** Accounts, their device credentials and invitations, and the hosts paired with this one. */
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
    {
      up: (sql) => sql.exec(SCHEMA_V2),
      breaking: true,
    },
    {
      up: (sql) => sql.exec(SCHEMA_V3),
    },
    {
      up: (sql) => sql.exec(SCHEMA_V4),
    },
    {
      up: (sql) => sql.exec(SCHEMA_V5),
    },
  ],
};
