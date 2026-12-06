import { setImmediate } from "node:timers/promises";
import type { Logger } from "pino";
import type { DaemonDatabase, ReadSql, WriteSql } from "../../../database/index.js";
import { messageSearchBlocks } from "../../chat-search/index.js";
import { parseRow } from "./sqlite-backend.js";

/**
 * Bump to rebuild every index entry: a change to what is indexed, or to how it is tokenized.
 * The index is derived from the timeline tables and holds nothing else, so a rebuild loses
 * nothing.
 */
const INDEX_VERSION = 1;
/** Trigram tokens: a query word shorter than this cannot narrow the index. */
const MIN_INDEXED_WORD = 3;
/**
 * An entry's rowid is `scope_id * 2^32 + seq_start`, so a scope's entries are one rowid range
 * and a match names its scope without a lookup. A scope id past this stays unindexed: always a
 * candidate, read in full.
 */
const ROWID_SCOPE_FACTOR = 2 ** 32;
const MAX_INDEXED_SCOPE_ID = 2 ** 21;
/**
 * Indexing work per write transaction before it commits and yields to the event loop. Scopes
 * index in id order, so entries arrive in rowid order, which FTS5 builds fastest.
 */
const SLICE_MS = 15;

const STALE_SCOPES =
  "SELECT s.id FROM timeline_scopes s LEFT JOIN timeline_search_scopes i ON i.scope_id = s.id " +
  "WHERE s.subagent_id IS NULL AND s.id < " +
  MAX_INDEXED_SCOPE_ID +
  " AND (i.scope_id IS NULL OR i.epoch != s.epoch OR i.retirement_count != s.retirement_count " +
  "OR i.indexed_through != s.next_seq) ORDER BY s.id";

export interface MessageIndexAnswer {
  /** A superset of the agents the exact matcher matches, or null when the index cannot narrow. */
  candidates: Set<string> | null;
  /** The newest stored message of each agent the index is current on, in epoch milliseconds. */
  latestMessageAt: Map<string, number>;
  /** Agents the index is behind on: always candidates, with no known newest message. */
  unindexed: Set<string>;
}

/**
 * A full-text index over the stored user and assistant messages of root timelines, used to
 * narrow a message search to the agents that can match before the exact matcher reads them.
 *
 * It is derived data and never sits on the write path. When a search asks, it answers from what
 * it holds and catches up in the background from the timeline's own sequence numbers: a scope
 * whose `next_seq` advanced re-indexes the rows touched since (`seq_end` moves with every update
 * to a row, streamed chunks included), and a scope whose epoch or retirement count changed is
 * rebuilt. Until a scope is current it is a candidate, so a search is never wrong, only slower.
 * The tables are created on first use rather than by a schema migration, because SQLite builds
 * without FTS5 exist; there the index reports itself unavailable and search reads every history.
 */
export class SqliteTimelineMessageIndex {
  private availability: "unknown" | "ready" | "unavailable" = "unknown";
  private catchingUp: Promise<void> = Promise.resolve();
  /** A catch-up is between its first and last stale check. */
  private running = false;
  private stopped = false;
  private searches = 0;
  private searchesDone: (() => void) | null = null;

  constructor(
    private readonly database: DaemonDatabase,
    private readonly logger?: Logger,
  ) {}

  /** Root agents with stored history. */
  storedAgentIds(): Set<string> {
    return this.database.read(
      (sql) =>
        new Set(
          sql
            .all<{ agent_id: string }>(
              "SELECT agent_id FROM timeline_scopes WHERE subagent_id IS NULL",
            )
            .map((row) => row.agent_id),
        ),
    );
  }

  /**
   * Answers for `query` from what the index holds and starts bringing the rest up to date in the
   * background, so a search never waits for indexing.
   */
  prepare(query: string): MessageIndexAnswer {
    if (!this.ensureTables()) {
      return { candidates: null, latestMessageAt: new Map(), unindexed: new Set() };
    }
    if (!this.running && !this.stopped) {
      this.catchingUp = this.catchUp().catch((error: unknown) => {
        // Searches stay correct: what the index is behind on is read in full.
        this.logger?.warn({ err: error }, "Failed to bring the message search index up to date");
      });
    }
    return this.database.read((sql) => {
      const scopes = sql.all<{ agent_id: string; latest_at: number | null; current: number }>(
        "SELECT s.agent_id, i.latest_at, (i.scope_id IS NOT NULL AND i.epoch = s.epoch " +
          "AND i.retirement_count = s.retirement_count AND i.indexed_through = s.next_seq) " +
          "AS current FROM timeline_scopes s " +
          "LEFT JOIN timeline_search_scopes i ON i.scope_id = s.id WHERE s.subagent_id IS NULL",
      );
      const latestMessageAt = new Map<string, number>();
      const unindexed = new Set<string>();
      for (const scope of scopes) {
        if (scope.current) latestMessageAt.set(scope.agent_id, scope.latest_at ?? 0);
        else unindexed.add(scope.agent_id);
      }
      const matched = match(sql, query);
      const candidates = matched ? new Set([...matched, ...unindexed]) : null;
      return { candidates, latestMessageAt, unindexed };
    });
  }

  /** Runs a search with background indexing paused, so the two never share the event loop. */
  async searching<T>(search: () => Promise<T>): Promise<T> {
    this.searches += 1;
    try {
      return await search();
    } finally {
      this.searches -= 1;
      if (this.searches === 0) this.searchesDone?.();
    }
  }

  /** Waits for the background catch-up a `prepare` started, if one is running. */
  async settled(): Promise<void> {
    await this.catchingUp;
  }

  /** Stops background indexing; the database is about to close. */
  stop(): void {
    this.stopped = true;
    this.searchesDone?.();
  }

  private async catchUp(): Promise<void> {
    this.running = true;
    try {
      await this.indexStaleScopes();
    } finally {
      this.running = false;
    }
  }

  /**
   * Indexes stale scopes in time slices until nothing is stale, so writes that land while it
   * works are indexed by the same run.
   */
  private async indexStaleScopes(): Promise<void> {
    // A deleted agent's history leaves the index with it.
    this.database.write((sql) => {
      for (const { scope_id } of sql.all<{ scope_id: number }>(
        "SELECT scope_id FROM timeline_search_scopes WHERE scope_id NOT IN " +
          "(SELECT id FROM timeline_scopes WHERE subagent_id IS NULL)",
      )) {
        clearScope(sql, scope_id);
        sql.run("DELETE FROM timeline_search_scopes WHERE scope_id = ?", scope_id);
      }
    });
    for (;;) {
      const stale = this.database.read((sql) => sql.all<{ id: number }>(STALE_SCOPES));
      if (stale.length === 0) return;
      let next = 0;
      while (next < stale.length) {
        await setImmediate();
        while (this.searches > 0 && !this.stopped) {
          await new Promise<void>((resolve) => {
            this.searchesDone = resolve;
          });
          this.searchesDone = null;
        }
        if (this.stopped) return;
        this.database.write((sql) => {
          const deadline = performance.now() + SLICE_MS;
          do indexScope(sql, stale[next++]!.id);
          while (next < stale.length && performance.now() < deadline);
        });
      }
    }
  }

  private ensureTables(): boolean {
    if (this.availability !== "unknown") return this.availability === "ready";
    try {
      this.database.write((sql) => {
        sql.exec(
          "CREATE TABLE IF NOT EXISTS timeline_search_meta (version INTEGER NOT NULL); " +
            "CREATE VIRTUAL TABLE IF NOT EXISTS timeline_search_text " +
            "USING fts5(text, tokenize = 'trigram'); " +
            "CREATE TABLE IF NOT EXISTS timeline_search_scopes (scope_id INTEGER PRIMARY KEY, " +
            "epoch TEXT NOT NULL, retirement_count INTEGER NOT NULL, " +
            "indexed_through INTEGER NOT NULL, latest_at INTEGER NOT NULL);",
        );
        const version = sql.get<{ version: number }>("SELECT version FROM timeline_search_meta");
        if (version?.version === INDEX_VERSION) return;
        sql.exec(
          "DELETE FROM timeline_search_text; DELETE FROM timeline_search_scopes; " +
            "DELETE FROM timeline_search_meta;",
        );
        sql.run("INSERT INTO timeline_search_meta (version) VALUES (?)", INDEX_VERSION);
      });
      this.availability = "ready";
    } catch (error) {
      // This SQLite has no FTS5. Search reads every history instead.
      this.logger?.info({ err: error }, "Message search runs without a full-text index");
      this.availability = "unavailable";
    }
    return this.availability === "ready";
  }
}

/** Agents whose indexed messages hold every word long enough for a trigram. */
function match(sql: ReadSql, query: string): Set<string> | null {
  // SQLite reads a string only up to a NUL, so a pasted one would cut the FTS5 phrase short.
  const words = query
    .replaceAll("\u0000", " ")
    .trim()
    .split(/\s+/)
    .filter((word) => [...word].length >= MIN_INDEXED_WORD);
  if (words.length === 0) return null;
  let matched: string[] | null = null;
  for (const word of words) {
    // A phrase of one word: trigram matching finds it anywhere, case-insensitively.
    const agents = new Set(
      sql
        .all<{ agent_id: string }>(
          "SELECT s.agent_id FROM timeline_scopes s WHERE s.id IN " +
            `(SELECT DISTINCT rowid / ${ROWID_SCOPE_FACTOR} FROM timeline_search_text ` +
            "WHERE timeline_search_text MATCH ?)",
          `"${word.replace(/"/g, '""')}"`,
        )
        .map((row) => row.agent_id),
    );
    matched = matched === null ? [...agents] : matched.filter((agentId) => agents.has(agentId));
    if (matched.length === 0) break;
  }
  return new Set(matched ?? []);
}

function clearScope(sql: WriteSql, scopeId: number): void {
  sql.run(
    "DELETE FROM timeline_search_text WHERE rowid >= ? AND rowid < ?",
    scopeId * ROWID_SCOPE_FACTOR,
    (scopeId + 1) * ROWID_SCOPE_FACTOR,
  );
}

interface IndexedScope {
  epoch: string;
  retirement_count: number;
  indexed_through: number;
  latest_at: number;
}

/** Indexes one scope's message rows changed since it was last indexed, or all of them. */
function indexScope(sql: WriteSql, scopeId: number): void {
  const scope = sql.get<{ epoch: string; next_seq: number; retirement_count: number }>(
    "SELECT epoch, next_seq, retirement_count FROM timeline_scopes WHERE id = ?",
    scopeId,
  );
  if (!scope) return;
  const indexed = sql.get<IndexedScope>(
    "SELECT epoch, retirement_count, indexed_through, latest_at FROM timeline_search_scopes " +
      "WHERE scope_id = ?",
    scopeId,
  );
  const incremental =
    indexed?.epoch === scope.epoch && indexed.retirement_count === scope.retirement_count;
  // A scope never indexed has no entries: a deleted scope's are cleared before its id is reused.
  if (indexed && !incremental) clearScope(sql, scopeId);
  const fromSeq = incremental ? indexed.indexed_through : 0;
  let latestAt = incremental ? indexed.latest_at : 0;
  const rows = sql.all<{ seq_start: number; item_type: string; row: string }>(
    "SELECT seq_start, item_type, row FROM timeline_rows WHERE scope_id = ? " +
      "AND retired_by IS NULL AND item_type IN ('user_message', 'assistant_message') " +
      "AND seq_end >= ? ORDER BY seq_start",
    scopeId,
    fromSeq,
  );
  // A streamed reply keeps its text in chunks beside its row; read them for the scope at once.
  const chunks = new Map<number, string[]>();
  for (const chunk of sql.iterate<{ seq_start: number; text_json: string }>(
    "SELECT t.seq_start, t.text_json FROM timeline_text t JOIN timeline_rows r " +
      "ON r.scope_id = t.scope_id AND r.seq_start = t.seq_start WHERE t.scope_id = ? " +
      "AND r.retired_by IS NULL AND r.item_type = 'assistant_message' AND r.seq_end >= ? " +
      "ORDER BY t.seq_start, t.seq",
    scopeId,
    fromSeq,
  )) {
    const parts = chunks.get(chunk.seq_start) ?? [];
    parts.push(JSON.parse(chunk.text_json) as string);
    chunks.set(chunk.seq_start, parts);
  }
  for (const record of rows) {
    const row = parseRow(record);
    if (row.item.type !== "user_message" && row.item.type !== "assistant_message") continue;
    const text =
      row.item.type === "assistant_message"
        ? (chunks.get(record.seq_start)?.join("") ?? row.item.text ?? "")
        : row.item.text;
    latestAt = Math.max(latestAt, Date.parse(row.timestamp) || 0);
    const rowid = scopeId * ROWID_SCOPE_FACTOR + record.seq_start;
    if (incremental) sql.run("DELETE FROM timeline_search_text WHERE rowid = ?", rowid);
    sql.run(
      "INSERT INTO timeline_search_text (rowid, text) VALUES (?, ?)",
      rowid,
      messageSearchBlocks({ type: row.item.type, text }).join("\n"),
    );
  }
  sql.run(
    "INSERT INTO timeline_search_scopes " +
      "(scope_id, epoch, retirement_count, indexed_through, latest_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (scope_id) DO UPDATE SET epoch = excluded.epoch, " +
      "retirement_count = excluded.retirement_count, " +
      "indexed_through = excluded.indexed_through, latest_at = excluded.latest_at",
    scopeId,
    scope.epoch,
    scope.retirement_count,
    scope.next_seq,
    latestAt,
  );
}
