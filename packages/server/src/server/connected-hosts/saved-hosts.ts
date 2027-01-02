import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HostMetadataSchema, HostSummarySchema } from "@getpaseo/protocol/hosts";
import { z } from "zod";
import type { DaemonDatabase, SchemaModule, WriteSql } from "../database/index.js";

const SCHEMA_V1 = `
-- terminal_error_*: why the daemon stopped dialing. An error it retries stays in memory.
CREATE TABLE connected_hosts (
  registration_id TEXT PRIMARY KEY,
  server_id TEXT,
  connection TEXT NOT NULL,
  label TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  source_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  target_description TEXT NOT NULL,
  last_online_at TEXT,
  terminal_error_code TEXT,
  terminal_error_message TEXT
);

CREATE TABLE connected_hosts_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const connectedHostsSchema: SchemaModule = {
  name: "connected_hosts",
  migrations: [{ up: (sql) => sql.exec(SCHEMA_V1) }],
};

/** A host this daemon dials. `connection` may hold a password or a pairing token. */
export const SavedHostSchema = HostSummarySchema.pick({
  registrationId: true,
  serverId: true,
  label: true,
  source: true,
  metadata: true,
  enabled: true,
  targetDescription: true,
  lastOnlineAt: true,
  error: true,
}).extend({ connection: z.string() });
export type SavedHost = z.infer<typeof SavedHostSchema>;

interface SavedHostRow {
  registration_id: string;
  server_id: string | null;
  connection: string;
  label: string | null;
  enabled: number;
  source_id: string;
  source_key: string;
  metadata_json: string;
  target_description: string;
  last_online_at: string | null;
  terminal_error_code: string | null;
  terminal_error_message: string | null;
}

const IMPORTED_KEY = "hosts_json_imported";

const TERMINAL_FAILURES = new Set([
  "server_id_mismatch",
  "self_host",
  "duplicate_host",
  "authentication_failed",
  "host_key_changed",
  "removed_by_peer",
]);

/** An error that dialing again cannot fix. Someone has to change the host's settings. */
export function isTerminalFailure(error: SavedHost["error"]): boolean {
  return error !== null && TERMINAL_FAILURES.has(error.code);
}

/** The hosts this daemon dials, as rows of `paseo.db`. */
export class SavedHosts {
  constructor(private readonly database: DaemonDatabase) {}

  /** Every saved host, oldest first. Takes over `hosts.json` the first time. */
  async load(home: string): Promise<SavedHost[]> {
    if (!this.hasImported()) {
      const hosts = await readHostsJson(home);
      this.database.write((sql) => {
        for (const host of hosts) insertHost(sql, host);
        sql.run(
          "INSERT INTO connected_hosts_meta (key, value) VALUES (?, ?)",
          IMPORTED_KEY,
          new Date().toISOString(),
        );
      });
    }
    return this.database
      .read((sql) => sql.all<SavedHostRow>("SELECT * FROM connected_hosts ORDER BY rowid"))
      .map(parseRow);
  }

  insert(host: SavedHost): void {
    this.database.write((sql) => insertHost(sql, host));
  }

  /** Does nothing for a host that was removed. */
  update(host: SavedHost): void {
    const row = toRow(host);
    this.database.write((sql) =>
      sql.run(
        `UPDATE connected_hosts SET server_id = ?, connection = ?, label = ?, enabled = ?,
           metadata_json = ?, target_description = ?, last_online_at = ?,
           terminal_error_code = ?, terminal_error_message = ?
         WHERE registration_id = ?`,
        row.server_id,
        row.connection,
        row.label,
        row.enabled,
        row.metadata_json,
        row.target_description,
        row.last_online_at,
        row.terminal_error_code,
        row.terminal_error_message,
        row.registration_id,
      ),
    );
  }

  remove(registrationId: string): void {
    this.database.write((sql) =>
      sql.run("DELETE FROM connected_hosts WHERE registration_id = ?", registrationId),
    );
  }

  private hasImported(): boolean {
    const marker = this.database.read((sql) =>
      sql.get("SELECT 1 FROM connected_hosts_meta WHERE key = ?", IMPORTED_KEY),
    );
    return marker !== undefined;
  }
}

/** Left in place, so that a daemon from before `paseo.db` held these still finds them. */
async function readHostsJson(home: string): Promise<SavedHost[]> {
  try {
    return z
      .array(SavedHostSchema)
      .parse(JSON.parse(await readFile(join(home, "hosts.json"), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Cannot read saved connected hosts", { cause: error });
  }
}

function insertHost(sql: WriteSql, host: SavedHost): void {
  const row = toRow(host);
  sql.run(
    `INSERT INTO connected_hosts (registration_id, server_id, connection, label, enabled,
       source_id, source_key, metadata_json, target_description, last_online_at,
       terminal_error_code, terminal_error_message)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.registration_id,
    row.server_id,
    row.connection,
    row.label,
    row.enabled,
    row.source_id,
    row.source_key,
    row.metadata_json,
    row.target_description,
    row.last_online_at,
    row.terminal_error_code,
    row.terminal_error_message,
  );
}

function toRow(host: SavedHost): SavedHostRow {
  const terminalError = isTerminalFailure(host.error) ? host.error : null;
  return {
    registration_id: host.registrationId,
    server_id: host.serverId,
    connection: host.connection,
    label: host.label,
    enabled: host.enabled ? 1 : 0,
    source_id: host.source.id,
    source_key: host.source.key,
    metadata_json: JSON.stringify(host.metadata),
    target_description: host.targetDescription,
    last_online_at: host.lastOnlineAt,
    terminal_error_code: terminalError?.code ?? null,
    terminal_error_message: terminalError?.message ?? null,
  };
}

function parseRow(row: SavedHostRow): SavedHost {
  return {
    registrationId: row.registration_id,
    serverId: row.server_id,
    connection: row.connection,
    label: row.label,
    enabled: row.enabled === 1,
    source: { id: row.source_id, key: row.source_key },
    metadata: HostMetadataSchema.parse(JSON.parse(row.metadata_json)),
    targetDescription: row.target_description,
    lastOnlineAt: row.last_online_at,
    error:
      row.terminal_error_code === null
        ? null
        : { code: row.terminal_error_code, message: row.terminal_error_message ?? "" },
  };
}
