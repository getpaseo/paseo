import { openDaemonDatabase } from "../database/index.js";
import { WorkspaceRegistryTable, workspaceRegistrySchema } from "../workspace-registry-table.js";
import type {
  ArchivedWorkspaceQuery,
  WorkspaceIdFilter,
  WorkspaceRegistry,
} from "../workspace-registry.js";

type ListingRegistry = Pick<WorkspaceRegistry, "listAll">;

// Not the test logger: this module is bundled into probe processes, which cannot load pino.
const silentLogger = {
  child: () => silentLogger,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
} as unknown as Parameters<typeof openDaemonDatabase>[0]["logger"];

/** Runs `query` on a throwaway table holding what the fake lists now. */
async function queryListed<T>(
  registry: ListingRegistry,
  query: (table: WorkspaceRegistryTable) => T,
): Promise<T> {
  const records = await registry.listAll();
  const database = openDaemonDatabase({
    path: ":memory:",
    modules: [workspaceRegistrySchema],
    logger: silentLogger,
  });
  try {
    const table = new WorkspaceRegistryTable(database);
    table.write(records);
    return query(table);
  } finally {
    database.close();
  }
}

/**
 * The narrow reads of a hand-written fake, answered from its own `listAll()` so that a test
 * replacing `listAll` changes what every read sees. Spread it into the fake.
 */
export const workspaceReadsFromListAll = {
  async countAll(this: ListingRegistry) {
    return (await this.listAll()).length;
  },
  async listArchived(this: ListingRegistry, query: ArchivedWorkspaceQuery) {
    return queryListed(this, (table) => table.readArchived(query));
  },
  async listMetadataByIds(this: ListingRegistry, workspaceIds: readonly string[]) {
    return queryListed(this, (table) => table.readMetadataByIds(workspaceIds));
  },
  async listWorkspaceIdsByFilter(this: ListingRegistry, filter: WorkspaceIdFilter) {
    return queryListed(this, (table) => table.readWorkspaceIdsByFilter(filter));
  },
  async listUntrusted(this: ListingRegistry) {
    return queryListed(this, (table) => table.readUntrusted());
  },
  async listByDirectories(this: ListingRegistry, directories: readonly string[]) {
    return queryListed(this, (table) => table.readByDirectories(directories));
  },
  async listNearDirectories(
    this: ListingRegistry,
    directories: readonly string[],
    options?: { oldestPerPlace?: boolean },
  ) {
    return queryListed(this, (table) => table.readNearDirectories(directories, options));
  },
  // A fake's `listAll` cannot answer synchronously, so a scoped session denies what needs this.
  peekNearDirectories: () => undefined,
};
