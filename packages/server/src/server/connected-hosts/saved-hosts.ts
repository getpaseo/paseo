import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HostSummarySchema } from "@getpaseo/protocol/hosts";
import { z } from "zod";
import type { DaemonDatabase, SchemaModule, WriteSql } from "../database/index.js";

const SCHEMA_V1 = `
CREATE TABLE connected_hosts (
  registration_id TEXT PRIMARY KEY,
  record_json TEXT NOT NULL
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

const IMPORTED_KEY = "hosts_json_imported";

/**
 * What the daemon keeps about a host it dials. `connection` may hold a password. Connection status
 * is not part of it: parsing drops every field not listed here.
 */
const SavedHostSchema = HostSummarySchema.pick({
  registrationId: true,
  serverId: true,
  label: true,
  source: true,
  metadata: true,
  enabled: true,
  targetDescription: true,
  lastOnlineAt: true,
}).extend({ connection: z.string() });
export type SavedHost = z.infer<typeof SavedHostSchema>;

/** The hosts this daemon dials, as rows of `paseo.db`. */
export class SavedHosts {
  private readonly database: DaemonDatabase;
  private readonly home: string;

  constructor(options: { database: DaemonDatabase; home: string }) {
    this.database = options.database;
    this.home = options.home;
  }

  /** Every saved host, oldest first. The first call for a `paseo.db` imports `hosts.json`. */
  async load(): Promise<SavedHost[]> {
    await this.importHostsJson();
    return this.database
      .read((sql) =>
        sql.all<{ record_json: string }>("SELECT record_json FROM connected_hosts ORDER BY rowid"),
      )
      .map((row) => SavedHostSchema.parse(JSON.parse(row.record_json)));
  }

  /** Adds the host, or replaces the one with the same `registrationId`. */
  save(host: SavedHost): void {
    this.database.write((sql) => writeHost(sql, host));
  }

  remove(registrationId: string): void {
    this.database.write((sql) =>
      sql.run("DELETE FROM connected_hosts WHERE registration_id = ?", registrationId),
    );
  }

  /**
   * Imports once, so a removed host does not come back from the file. The file stays, because a
   * downgraded daemon reads only the file.
   */
  private async importHostsJson(): Promise<void> {
    const imported = this.database.read((sql) =>
      sql.get("SELECT 1 FROM connected_hosts_meta WHERE key = ?", IMPORTED_KEY),
    );
    if (imported) return;
    const hosts = await readHostsJson(this.home);
    this.database.write((sql) => {
      for (const host of hosts) writeHost(sql, host);
      sql.run(
        "INSERT INTO connected_hosts_meta (key, value) VALUES (?, ?)",
        IMPORTED_KEY,
        new Date().toISOString(),
      );
    });
  }
}

async function readHostsJson(home: string): Promise<SavedHost[]> {
  try {
    const text = await readFile(join(home, "hosts.json"), "utf8");
    return z.array(SavedHostSchema).parse(JSON.parse(text));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error("Cannot read saved connected hosts", { cause: error });
  }
}

function writeHost(sql: WriteSql, host: SavedHost): void {
  sql.run(
    "INSERT INTO connected_hosts (registration_id, record_json) VALUES (?, ?) " +
      "ON CONFLICT (registration_id) DO UPDATE SET record_json = excluded.record_json",
    host.registrationId,
    JSON.stringify(SavedHostSchema.parse(host)),
  );
}
