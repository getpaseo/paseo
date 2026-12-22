import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Logger } from "pino";

import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  openDaemonDatabase,
  type DaemonDatabase,
  type ReadSql,
  type SqlValue,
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

/** The same database with its reads observed and its writes open to faults. */
export function interceptDatabase(
  database: DaemonDatabase,
  hooks: {
    /** Throwing leaves the write undone. */
    beforeWrite?: () => void;
    /** Throwing leaves the write committed, as a crash right after it would. */
    afterWrite?: () => void;
    onQuery?: (query: RecordedQuery) => void;
  },
): DaemonDatabase {
  function observe(sql: ReadSql): ReadSql {
    return {
      get: (query, ...params) => {
        hooks.onQuery?.({ sql: query, params });
        return sql.get(query, ...params);
      },
      all: (query, ...params) => {
        hooks.onQuery?.({ sql: query, params });
        return sql.all(query, ...params);
      },
      iterate: (query, ...params) => {
        hooks.onQuery?.({ sql: query, params });
        return sql.iterate(query, ...params);
      },
    };
  }
  return {
    write: (fn) => {
      hooks.beforeWrite?.();
      const result = database.write(fn);
      hooks.afterWrite?.();
      return result;
    },
    read: (fn) => database.read((sql) => fn(observe(sql))),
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
  const database = new DatabaseSync(path.join(paseoHome, "paseo.db"), {
    readOnly: true,
    // A running daemon holds the write lock for short stretches.
    timeout: 5000,
  });
  try {
    return database
      .prepare("SELECT record_json FROM workspaces ORDER BY rowid")
      .all()
      .map((row) => JSON.parse((row as { record_json: string }).record_json));
  } finally {
    database.close();
  }
}
