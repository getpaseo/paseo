import { areEquivalentPaths } from "../../utils/path.js";
import type {
  ArchivedWorkspaceQuery,
  ArchivedWorkspaceRecord,
  PersistedWorkspaceRecord,
  WorkspaceRegistry,
} from "../workspace-registry.js";

type ListingRegistry = Pick<WorkspaceRegistry, "listAll">;

function isArchivedWorkspace(record: PersistedWorkspaceRecord): record is ArchivedWorkspaceRecord {
  return record.archivedAt !== null;
}

/** The order `listArchived` promises: latest archive first, then by workspace ID. */
function inArchiveOrder(
  left: { archivedAt: string; workspaceId: string },
  right: { archivedAt: string; workspaceId: string },
): number {
  if (left.archivedAt !== right.archivedAt) return left.archivedAt < right.archivedAt ? 1 : -1;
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
  async listArchived(this: ListingRegistry, query: ArchivedWorkspaceQuery) {
    const { background, workspaceId, before, limit } = query;
    return (await this.listAll())
      .filter(isArchivedWorkspace)
      .filter(
        (record) =>
          (background === undefined || record.background === background) &&
          (workspaceId === undefined || record.workspaceId === workspaceId) &&
          (!before || inArchiveOrder(before, record) < 0),
      )
      .sort(inArchiveOrder)
      .slice(0, limit);
  },
  async listUntrusted(this: ListingRegistry) {
    return (await this.listAll()).filter((record) => record.untrustedSource);
  },
  async listByDirectories(this: ListingRegistry, directories: readonly string[]) {
    return (await this.listAll()).filter((record) =>
      directories.some(
        (directory) =>
          areEquivalentPaths(record.cwd, directory) ||
          (record.worktreeRoot !== null && areEquivalentPaths(record.worktreeRoot, directory)),
      ),
    );
  },
};
