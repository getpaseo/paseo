import { CreationSnapshotSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";

import type { DaemonDatabase, SchemaModule, WriteSql } from "../database/index.js";

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS creation_receipts (
  identity TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  in_flight TEXT,
  phase TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS creation_claims (
  claim_hash TEXT PRIMARY KEY,
  identity TEXT NOT NULL REFERENCES creation_receipts(identity) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS creation_store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_creation_receipts_prune
  ON creation_receipts (updated_at_ms)
  WHERE in_flight IS NULL AND phase IN ('completed', 'failed');

CREATE INDEX IF NOT EXISTS idx_creation_claims_identity
  ON creation_claims (identity);
`;

export const creationStoreSchema: SchemaModule = {
  name: "creations",
  migrations: [{ up: (sql) => sql.exec(SCHEMA_V1) }],
};

/** Also the shape of the JSON file each receipt had before `paseo.db`. */
export const CreationReceiptSchema = z.object({
  fingerprint: z.string(),
  snapshot: CreationSnapshotSchema,
  inFlight: z.enum(["workspace", "agent", "prompt"]).nullable(),
});

export type CreationReceipt = z.infer<typeof CreationReceiptSchema>;

/** Only a finished receipt expires; one still in flight holds an outcome nothing else records. */
export function isFinishedReceipt({ inFlight, snapshot }: CreationReceipt): boolean {
  return inFlight === null && (snapshot.phase === "completed" || snapshot.phase === "failed");
}

export interface ImportedReceipt {
  identity: string;
  receipt: CreationReceipt;
  updatedAtMs: number;
}

export interface ResourceClaim {
  claimHash: string;
  identity: string;
}

/** Creation receipts, and the resource IDs each one holds, as rows of `paseo.db`. */
export class CreationReceiptsTable {
  constructor(private readonly database: DaemonDatabase) {}

  get(identity: string): CreationReceipt | null {
    const row = this.database.read((sql) =>
      sql.get<{ fingerprint: string; inFlight: string | null; snapshot: string }>(
        "SELECT fingerprint, in_flight AS inFlight, snapshot_json AS snapshot " +
          "FROM creation_receipts WHERE identity = ?",
        identity,
      ),
    );
    if (!row) return null;
    return CreationReceiptSchema.parse({ ...row, snapshot: JSON.parse(row.snapshot) });
  }

  claimOwner(claimHash: string): string | null {
    const row = this.database.read((sql) =>
      sql.get<{ identity: string }>(
        "SELECT identity FROM creation_claims WHERE claim_hash = ?",
        claimHash,
      ),
    );
    return row?.identity ?? null;
  }

  /** Writes the receipt, and any claims it newly holds, in one transaction. */
  save(identity: string, receipt: CreationReceipt, newClaimHashes: readonly string[] = []): void {
    this.database.write((sql) => {
      insertReceipt(
        sql,
        { identity, receipt, updatedAtMs: Date.now() },
        "ON CONFLICT (identity) DO UPDATE SET fingerprint = excluded.fingerprint, " +
          "in_flight = excluded.in_flight, phase = excluded.phase, " +
          "snapshot_json = excluded.snapshot_json, updated_at_ms = excluded.updated_at_ms",
      );
      for (const claimHash of newClaimHashes) {
        sql.run(
          "INSERT INTO creation_claims (claim_hash, identity) VALUES (?, ?)",
          claimHash,
          identity,
        );
      }
    });
  }

  getMeta(key: string): string | null {
    const row = this.database.read((sql) =>
      sql.get<{ value: string }>("SELECT value FROM creation_store_meta WHERE key = ?", key),
    );
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.database.write((sql) => {
      sql.run(
        "INSERT INTO creation_store_meta (key, value) VALUES (?, ?) " +
          "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        key,
        value,
      );
    });
  }

  importReceipts(receipts: readonly ImportedReceipt[]): void {
    this.database.write((sql) => {
      for (const receipt of receipts) insertReceipt(sql, receipt, "ON CONFLICT DO NOTHING");
    });
  }

  importClaims(claims: readonly ResourceClaim[]): void {
    this.database.write((sql) => {
      for (const { claimHash, identity } of claims) {
        sql.run(
          "INSERT OR IGNORE INTO creation_claims (claim_hash, identity) VALUES (?, ?)",
          claimHash,
          identity,
        );
      }
    });
  }

  /** Deletes what `isFinishedReceipt` accepts, and with each receipt its claims. */
  pruneExpired(beforeMs: number, limit: number): number {
    return this.database.write(
      (sql) =>
        sql.run(
          "DELETE FROM creation_receipts WHERE identity IN (SELECT identity FROM creation_receipts " +
            "WHERE in_flight IS NULL AND phase IN ('completed', 'failed') AND updated_at_ms < ? " +
            "LIMIT ?)",
          beforeMs,
          limit,
        ).changes,
    );
  }
}

function insertReceipt(sql: WriteSql, row: ImportedReceipt, onConflict: string): void {
  const { identity, receipt, updatedAtMs } = row;
  sql.run(
    "INSERT INTO creation_receipts (identity, kind, fingerprint, in_flight, phase, " +
      `snapshot_json, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ${onConflict}`,
    identity,
    receipt.snapshot.kind,
    receipt.fingerprint,
    receipt.inFlight,
    receipt.snapshot.phase,
    JSON.stringify(receipt.snapshot),
    updatedAtMs,
    updatedAtMs,
  );
}
