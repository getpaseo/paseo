import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Logger } from "pino";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { areEquivalentPaths } from "../../utils/path.js";
import {
  openDaemonDatabase,
  type DaemonDatabase,
  type ReadSql,
  type SqlValue,
} from "../database/index.js";
import { SqliteWorkspaceRegistry, workspaceRegistrySchema } from "../sqlite-workspace-registry.js";
import type {
  ArchivedWorkspaceQuery,
  PersistedWorkspaceRecord,
  WorkspaceRegistry,
} from "../workspace-registry.js";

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

/** The workspaces a daemon has stored in `paseoHome`, read without disturbing it. */
export function readStoredWorkspaces(paseoHome: string): PersistedWorkspaceRecord[] {
  const database = new DatabaseSync(path.join(paseoHome, "paseo.db"), { readOnly: true });
  try {
    return database
      .prepare("SELECT record_json FROM workspaces ORDER BY rowid")
      .all()
      .map((row) => JSON.parse((row as { record_json: string }).record_json));
  } finally {
    database.close();
  }
}

type ListingRegistry = Pick<WorkspaceRegistry, "listAll">;

/** The order `listArchived` promises: latest archive first, then by workspace ID. */
function inArchiveOrder(
  left: { archivedAt: string | null; workspaceId: string },
  right: { archivedAt: string | null; workspaceId: string },
): number {
  if (left.archivedAt !== right.archivedAt) return left.archivedAt! < right.archivedAt! ? 1 : -1;
  if (left.workspaceId === right.workspaceId) return 0;
  return left.workspaceId < right.workspaceId ? -1 : 1;
}

/**
 * The narrow reads of a hand-written fake, answered from its own `listAll()` so that a test
 * replacing `listAll` changes what every read sees. Spread it into the fake.
 */
export const workspaceReadsFromListAll = {
  async countAll(this: ListingRegistry) {
    return (await this.listAll()).length;
  },
  async listArchived(this: ListingRegistry, { background, before, limit }: ArchivedWorkspaceQuery) {
    return (await this.listAll())
      .filter(
        (record) =>
          record.archivedAt !== null &&
          (background === undefined || record.background === background) &&
          (!before || inArchiveOrder(before, record) < 0),
      )
      .sort(inArchiveOrder)
      .slice(0, limit);
  },
  async listUntrusted(this: ListingRegistry) {
    return (await this.listAll()).filter((record) => record.untrustedSource);
  },
  async listByDirectory(this: ListingRegistry, directory: string) {
    return (await this.listAll()).filter(
      (record) =>
        areEquivalentPaths(record.cwd, directory) ||
        (record.worktreeRoot !== null && areEquivalentPaths(record.worktreeRoot, directory)),
    );
  },
  async listDirectories(this: ListingRegistry) {
    return this.listAll();
  },
};
