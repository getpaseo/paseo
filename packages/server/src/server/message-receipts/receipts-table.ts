import { z } from "zod";

import type { DaemonDatabase, SchemaModule, WriteSql } from "../database/index.js";

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS message_receipts (
  receipt_key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS message_receipts_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_message_receipts_prune
  ON message_receipts (updated_at_ms)
  WHERE state = 'completed';
`;

export const messageReceiptsSchema: SchemaModule = {
  name: "message_receipts",
  migrations: [
    { up: (sql) => sql.exec(SCHEMA_V1) },
    {
      up: (sql) =>
        sql.exec(`
    CREATE TABLE message_receipts_failures (
      receipt_key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      outcome TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE INDEX idx_message_receipts_failure_prune ON message_receipts_failures (updated_at_ms);
  `),
    },
  ],
};

/** Also the shape of the JSON file each receipt had before `paseo.db`. */
export const MessageReceiptSchema = z.object({
  fingerprint: z.string(),
  state: z.enum(["pending", "completed"]),
  agentId: z.string(),
});

export type MessageReceipt = z.infer<typeof MessageReceiptSchema>;

/** A pending receipt never expires: its delivery is still unknown. */
export function isFinishedReceipt({ state }: MessageReceipt): boolean {
  return state === "completed";
}

export interface ImportedReceipt {
  key: string;
  receipt: MessageReceipt;
  updatedAtMs: number;
}

/** Message delivery receipts as rows of `paseo.db`. */
export class MessageReceiptsTable {
  constructor(private readonly database: DaemonDatabase) {}

  get(key: string): MessageReceipt | null {
    const row = this.database.read((sql) =>
      sql.get(
        "SELECT agent_id AS agentId, fingerprint, state FROM message_receipts " +
          "WHERE receipt_key = ?",
        key,
      ),
    );
    return row ? MessageReceiptSchema.parse(row) : null;
  }

  // Keep negative evidence separate so an older daemon can still read every receipt.
  failure(key: string) {
    return this.database.read((sql) =>
      sql.get<{ fingerprint: string; outcome: "not_submitted" | "rejected" }>(
        "SELECT fingerprint, outcome FROM message_receipts_failures WHERE receipt_key = ?",
        key,
      ),
    );
  }

  confirmPending(key: string, fingerprint: string) {
    this.database.write((sql) => {
      sql.run(
        "UPDATE message_receipts SET state = 'completed', updated_at_ms = ? WHERE receipt_key = ? AND fingerprint = ? AND state = 'pending'",
        Date.now(),
        key,
        fingerprint,
      );
    });
  }

  fail(key: string, fingerprint: string, outcome: "not_submitted" | "rejected"): void {
    this.database.write((sql) => {
      sql.run(
        "DELETE FROM message_receipts WHERE receipt_key = ? AND fingerprint = ? AND state = 'pending'",
        key,
        fingerprint,
      );
      sql.run(
        "INSERT OR REPLACE INTO message_receipts_failures (receipt_key, fingerprint, outcome, updated_at_ms) VALUES (?, ?, ?, ?)",
        key,
        fingerprint,
        outcome,
        Date.now(),
      );
    });
  }

  save(key: string, receipt: MessageReceipt): void {
    this.database.write((sql) => {
      sql.run("DELETE FROM message_receipts_failures WHERE receipt_key = ?", key);
      insertReceipt(
        sql,
        { key, receipt, updatedAtMs: Date.now() },
        "ON CONFLICT (receipt_key) DO UPDATE SET agent_id = excluded.agent_id, " +
          "fingerprint = excluded.fingerprint, state = excluded.state, " +
          "updated_at_ms = excluded.updated_at_ms",
      );
    });
  }

  getMeta(key: string): string | null {
    const row = this.database.read((sql) =>
      sql.get<{ value: string }>("SELECT value FROM message_receipts_meta WHERE key = ?", key),
    );
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.database.write((sql) => {
      sql.run(
        "INSERT INTO message_receipts_meta (key, value) VALUES (?, ?) " +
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

  /** Deletes what `isFinishedReceipt` accepts. */
  pruneCompleted(beforeMs: number, limit: number): number {
    return this.database.write((sql) => {
      const removed = sql.run(
        "DELETE FROM message_receipts WHERE receipt_key IN (SELECT receipt_key " +
          "FROM message_receipts WHERE state = 'completed' AND updated_at_ms < ? LIMIT ?)",
        beforeMs,
        limit,
      ).changes;
      if (removed === limit) return removed;
      return (
        removed +
        sql.run(
          "DELETE FROM message_receipts_failures WHERE receipt_key IN (SELECT receipt_key " +
            "FROM message_receipts_failures WHERE updated_at_ms < ? LIMIT ?)",
          beforeMs,
          limit - removed,
        ).changes
      );
    });
  }
}

function insertReceipt(sql: WriteSql, row: ImportedReceipt, onConflict: string): void {
  const { key, receipt, updatedAtMs } = row;
  sql.run(
    "INSERT INTO message_receipts (receipt_key, agent_id, fingerprint, state, updated_at_ms) " +
      `VALUES (?, ?, ?, ?, ?) ${onConflict}`,
    key,
    receipt.agentId,
    receipt.fingerprint,
    receipt.state,
    updatedAtMs,
  );
}
