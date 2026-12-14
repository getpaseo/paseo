import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mergeChanges, type TimelineRow, type TimelineStore } from "./timeline.js";

// Kept apart from ./timeline.ts so suites that run where `node:sqlite` cannot load (the app's
// jsdom tests) can still use the memory store.

/** A timeline in SQLite. Opening the same file again resumes the same epoch and sequence. */
export function openSqliteTimelineStore(path: string): TimelineStore {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS rows (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      text TEXT NOT NULL,
      updated_seq INTEGER NOT NULL,
      retired_seq INTEGER
    );
    CREATE TABLE IF NOT EXISTS retirements (seq INTEGER PRIMARY KEY, from_seq INTEGER NOT NULL);
  `);
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('epoch', ?), ('head', '0')").run(
    randomUUID(),
  );
  const readMeta = db.prepare("SELECT value FROM meta WHERE key = ?");
  const epoch = String((readMeta.get("epoch") as { value: string }).value);
  const headSeq = () => Number((readMeta.get("head") as { value: string }).value);
  const advance = () => {
    const next = headSeq() + 1;
    db.prepare("UPDATE meta SET value = ? WHERE key = 'head'").run(String(next));
    return next;
  };
  const toRow = (row: Record<string, unknown>): TimelineRow => ({
    seq: Number(row.seq),
    id: String(row.id),
    text: String(row.text),
    updatedSeq: Number(row.updated_seq),
  });
  const transaction = <T>(run: () => T): T => {
    db.exec("BEGIN");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };

  return {
    epoch,
    headSeq,
    append: (id, text) =>
      transaction(() => {
        const seq = advance();
        db.prepare("INSERT INTO rows (seq, id, text, updated_seq) VALUES (?, ?, ?, ?)").run(
          seq,
          id,
          text,
          seq,
        );
        return { seq, id, text, updatedSeq: seq };
      }),
    update: (id, text) =>
      transaction(() => {
        const existing = db
          .prepare("SELECT seq FROM rows WHERE id = ? AND retired_seq IS NULL")
          .get(id) as { seq: number } | undefined;
        if (!existing) throw new Error(`No live row ${id}`);
        const updatedSeq = advance();
        db.prepare("UPDATE rows SET text = ?, updated_seq = ? WHERE id = ?").run(
          text,
          updatedSeq,
          id,
        );
        return { seq: Number(existing.seq), id, text, updatedSeq };
      }),
    retire: (fromSeq) =>
      transaction(() => {
        const seq = advance();
        db.prepare(
          "UPDATE rows SET retired_seq = ? WHERE retired_seq IS NULL AND seq >= ? AND seq < ?",
        ).run(seq, fromSeq, seq);
        db.prepare("INSERT INTO retirements (seq, from_seq) VALUES (?, ?)").run(seq, fromSeq);
        return { fromSeq, seq };
      }),
    page({ before, limit }) {
      const rows = db
        .prepare(
          `SELECT seq, id, text, updated_seq FROM rows
           WHERE retired_seq IS NULL AND seq < ? ORDER BY seq DESC LIMIT ?`,
        )
        .all(before ?? Number.MAX_SAFE_INTEGER, limit + 1)
        .map(toRow);
      return { rows: rows.slice(0, limit).toReversed(), hasOlder: rows.length > limit };
    },
    changesAfter(afterSeq, limit) {
      return mergeChanges({
        rows: db
          .prepare(
            `SELECT seq, id, text, updated_seq FROM rows
             WHERE retired_seq IS NULL AND updated_seq > ? ORDER BY updated_seq LIMIT ?`,
          )
          .all(afterSeq, limit + 1)
          .map(toRow),
        retirements: db
          .prepare("SELECT seq, from_seq FROM retirements WHERE seq > ? ORDER BY seq LIMIT ?")
          .all(afterSeq, limit + 1)
          .map((row) => ({ fromSeq: Number(row.from_seq), seq: Number(row.seq) })),
        limit,
        headSeq: headSeq(),
      });
    },
    close: () => {
      if (db.isOpen) db.close();
    },
  };
}
