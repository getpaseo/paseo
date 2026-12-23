import type { DaemonDatabase, ReadSql, SqlValue, WriteSql } from "../database/index.js";

export interface RecordedQuery {
  sql: string;
  params: SqlValue[];
}

/** The same database with its statements observed and its writes open to faults. */
export function interceptDatabase(
  database: DaemonDatabase,
  hooks: {
    /** Throwing leaves the write undone. */
    beforeWrite?: () => void;
    /** Throwing leaves the write committed, as a crash right after it would. */
    afterWrite?: () => void;
    onQuery?: (query: RecordedQuery) => void;
    /** Each statement inside a write. Throwing rolls that write back. */
    onWriteStatement?: (query: RecordedQuery) => void;
  },
): DaemonDatabase {
  function observe(sql: ReadSql, report: typeof hooks.onQuery): ReadSql {
    return {
      get: (query, ...params) => {
        report?.({ sql: query, params });
        return sql.get(query, ...params);
      },
      all: (query, ...params) => {
        report?.({ sql: query, params });
        return sql.all(query, ...params);
      },
      iterate: (query, ...params) => {
        report?.({ sql: query, params });
        return sql.iterate(query, ...params);
      },
    };
  }
  function observeWrite(sql: WriteSql): WriteSql {
    return {
      ...observe(sql, hooks.onWriteStatement),
      run: (query, ...params) => {
        hooks.onWriteStatement?.({ sql: query, params });
        return sql.run(query, ...params);
      },
      exec: (query) => {
        hooks.onWriteStatement?.({ sql: query, params: [] });
        sql.exec(query);
      },
    };
  }
  return {
    write: (fn) => {
      hooks.beforeWrite?.();
      const result = database.write((sql) => fn(observeWrite(sql)));
      hooks.afterWrite?.();
      return result;
    },
    read: (fn) => database.read((sql) => fn(observe(sql, hooks.onQuery))),
    close: () => database.close(),
  };
}

/** The steps SQLite would take to run a recorded statement. */
export function queryPlan(database: DaemonDatabase, { sql, params }: RecordedQuery): string[] {
  return database
    .read((reader) => reader.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params))
    .map((row) => row.detail);
}
