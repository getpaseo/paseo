import path from "node:path";
import type { Logger } from "pino";

import { readStoredWorkspaceJson } from "../../../../../scripts/copy-stored-workspaces.mjs";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  openDaemonDatabase,
  type DaemonDatabase,
  type ReadSql,
  type SqlValue,
  type WriteSql,
} from "../database/index.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "../sqlite-workspace-registry.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";

/** In memory unless `databasePath` is given. A file database must be closed by the test. */
export function openTestWorkspaceDatabase(databasePath = ":memory:"): DaemonDatabase {
  return openDaemonDatabase({
    path: databasePath,
    modules: [workspaceRegistrySchema],
    logger: createTestLogger(),
  });
}

/** Two registries given one `database` behave like one home before and after a restart. */
export function createTestWorkspaceRegistry(options: {
  paseoHome: string;
  logger?: Logger;
  database?: DaemonDatabase;
}): SqliteWorkspaceRegistry {
  return new SqliteWorkspaceRegistry({
    paseoHome: options.paseoHome,
    logger: options.logger ?? createTestLogger(),
    database: options.database ?? openTestWorkspaceDatabase(),
  });
}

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

/** The steps of a recorded query's plan that walk the whole workspaces table, and all its steps. */
export function explainQuery(
  database: DaemonDatabase,
  { sql, params }: RecordedQuery,
): { steps: string[]; tableScans: string[] } {
  const steps = database
    .read((reader) => reader.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params))
    .map((row) => row.detail);
  return { steps, tableScans: steps.filter((step) => /^SCAN workspaces(?! USING)/.test(step)) };
}

/** The workspaces a daemon has stored in `paseoHome`, read without disturbing it. */
export function readStoredWorkspaces(paseoHome: string): PersistedWorkspaceRecord[] {
  const databasePath = path.join(paseoHome, "paseo.db");
  const records = readStoredWorkspaceJson(databasePath);
  if (!records) throw new Error(`No stored workspaces at ${databasePath}`);
  return records.map((record) => JSON.parse(record));
}
