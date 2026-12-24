import type { DaemonDatabase, ReadSql, SchemaModule } from "../../../database/index.js";
import { storedSecret } from "./fields.js";

const SCHEMA_V1 = `
CREATE TABLE provider_instances (
  instance_id TEXT PRIMARY KEY,
  owner_provider TEXT,
  owns_directory INTEGER NOT NULL DEFAULT 0 CHECK (owns_directory IN (0, 1)),
  deletion_pending INTEGER NOT NULL DEFAULT 0 CHECK (deletion_pending IN (0, 1))
);

CREATE TABLE provider_instance_secrets (
  instance_id TEXT NOT NULL REFERENCES provider_instances(instance_id) ON DELETE CASCADE,
  secret_key TEXT NOT NULL,
  secret_value TEXT NOT NULL,
  PRIMARY KEY (instance_id, secret_key)
);
`;

/** The provider instance ownership, managed-directory, pending-deletion, and secrets schema. */
export const providerInstancesSchema: SchemaModule = {
  name: "provider_instances",
  migrations: [{ up: (sql) => sql.exec(SCHEMA_V1) }],
};

export interface InstanceSecrets {
  get(id: string): Promise<Record<string, string>>;
  /** A string stores a secret, null clears it, and keys left out stay as they are. */
  set(id: string, updates: Readonly<Record<string, string | null>>): Promise<void>;
  /** Drops the instance's secrets, its recorded owner, managed-directory flag, and any pending deletion. */
  deleteInstance(id: string): Promise<void>;
  /**
   * Drops the instance's secrets and owner while keeping `owns_directory` and recording that its
   * directory still has to be deleted, so whoever claims the ID next removes it first, even after
   * a daemon restart.
   */
  abandon(id: string): Promise<void>;
  /** Whether a failed directory deletion is still waiting to be redone for this ID. */
  hasPendingDeletion(id: string): Promise<boolean>;
  ownsDirectory(id: string): Promise<boolean>;
  recordDirectory(id: string): Promise<void>;
  /** The base provider this ID was last used with, or undefined when it never was. */
  owner(id: string): Promise<string | undefined>;
  setOwner(id: string, baseProvider: string): Promise<void>;
  /** Whether each of `keys` has a stored value. Never returns a value. */
  secretStatus(id: string, keys: readonly string[]): Promise<Record<string, boolean>>;
}

interface SecretRow {
  secret_key: string;
  secret_value: string;
}

interface OwnerRow {
  owner_provider: string | null;
}

interface FlagRow {
  owns_directory?: number;
  deletion_pending?: number;
}

function readSecrets(sql: ReadSql, id: string): Record<string, string> {
  const rows = sql.all<SecretRow>(
    "SELECT secret_key, secret_value FROM provider_instance_secrets WHERE instance_id = ?",
    id,
  );
  return Object.fromEntries(rows.map((row) => [row.secret_key, row.secret_value]));
}

export function createInstanceSecrets(database: DaemonDatabase): InstanceSecrets {
  return {
    get: async (id) => database.read((sql) => readSecrets(sql, id)),
    set: async (id, updates) => {
      const entries = Object.entries(updates);
      if (entries.length === 0) return;
      database.write((sql) => {
        if (entries.some(([, value]) => value !== null)) {
          sql.run("INSERT OR IGNORE INTO provider_instances (instance_id) VALUES (?)", id);
        }
        for (const [key, value] of entries) {
          if (value === null) {
            sql.run(
              "DELETE FROM provider_instance_secrets WHERE instance_id = ? AND secret_key = ?",
              id,
              key,
            );
          } else {
            sql.run(
              "INSERT INTO provider_instance_secrets (instance_id, secret_key, secret_value) " +
                "VALUES (?, ?, ?) " +
                "ON CONFLICT (instance_id, secret_key) DO UPDATE SET secret_value = excluded.secret_value",
              id,
              key,
              value,
            );
          }
        }
      });
    },
    deleteInstance: async (id) => {
      database.write((sql) => {
        sql.run("DELETE FROM provider_instances WHERE instance_id = ?", id);
      });
    },
    abandon: async (id) => {
      database.write((sql) => {
        sql.run(
          "INSERT INTO provider_instances (instance_id, owner_provider, owns_directory, deletion_pending) " +
            "VALUES (?, NULL, 0, 1) " +
            "ON CONFLICT (instance_id) DO UPDATE SET owner_provider = NULL, deletion_pending = 1",
          id,
        );
        sql.run("DELETE FROM provider_instance_secrets WHERE instance_id = ?", id);
      });
    },
    hasPendingDeletion: async (id) =>
      database.read((sql) => {
        const row = sql.get<FlagRow>(
          "SELECT deletion_pending FROM provider_instances WHERE instance_id = ?",
          id,
        );
        return row?.deletion_pending === 1;
      }),
    ownsDirectory: async (id) =>
      database.read((sql) => {
        const row = sql.get<FlagRow>(
          "SELECT owns_directory FROM provider_instances WHERE instance_id = ?",
          id,
        );
        return row?.owns_directory === 1;
      }),
    recordDirectory: async (id) => {
      database.write((sql) => {
        sql.run(
          "INSERT INTO provider_instances (instance_id, owns_directory) VALUES (?, 1) " +
            "ON CONFLICT (instance_id) DO UPDATE SET owns_directory = 1",
          id,
        );
      });
    },
    owner: async (id) =>
      database.read((sql) => {
        const row = sql.get<OwnerRow>(
          "SELECT owner_provider FROM provider_instances WHERE instance_id = ?",
          id,
        );
        return row?.owner_provider ?? undefined;
      }),
    setOwner: async (id, baseProvider) => {
      database.write((sql) => {
        sql.run(
          "INSERT INTO provider_instances (instance_id, owner_provider) VALUES (?, ?) " +
            "ON CONFLICT (instance_id) DO UPDATE SET owner_provider = excluded.owner_provider",
          id,
          baseProvider,
        );
      });
    },
    secretStatus: async (id, keys) =>
      database.read((sql) => {
        const stored = readSecrets(sql, id);
        return Object.fromEntries(
          keys.map((key) => [key, storedSecret(stored, key) !== undefined]),
        );
      }),
  };
}
