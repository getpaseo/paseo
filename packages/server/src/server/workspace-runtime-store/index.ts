import { resolve } from "node:path";
import type { WorkspaceGitRuntimeSnapshot } from "../workspace-git-service.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";

export interface WorkspaceRuntimeStore {
  get(cwd: string): WorkspaceGitRuntimeSnapshot | null;
  set(snapshot: WorkspaceGitRuntimeSnapshot): void;
  remove(cwd: string): void;
}

export function createWorkspaceRuntimeStore(): WorkspaceRuntimeStore {
  const snapshots = new Map<string, WorkspaceGitRuntimeSnapshot>();
  return {
    get(cwd) {
      return snapshots.get(resolve(cwd)) ?? null;
    },
    set(snapshot) {
      snapshots.set(resolve(snapshot.cwd), snapshot);
    },
    remove(cwd) {
      snapshots.delete(resolve(cwd));
    },
  };
}

/**
 * Drops a directory's snapshot once its last active workspace is archived or removed. Workspaces
 * can share a directory, so archiving one keeps the snapshot for the others.
 */
export function retainSnapshotsForActiveWorkspaces(input: {
  store: WorkspaceRuntimeStore;
  workspaceRegistry: Pick<WorkspaceRegistry, "listActive"> &
    Required<Pick<WorkspaceRegistry, "subscribeToMutations">>;
}): () => void {
  const { store, workspaceRegistry } = input;
  return workspaceRegistry.subscribeToMutations(async (mutation) => {
    if (mutation.kind === "upsert" || !mutation.workspace) {
      return;
    }
    const cwd = resolve(mutation.workspace.cwd);
    const workspaces = await workspaceRegistry.listActive();
    const hasActiveWorkspace = workspaces.some(
      (workspace) => !workspace.archivedAt && resolve(workspace.cwd) === cwd,
    );
    if (!hasActiveWorkspace) {
      store.remove(cwd);
    }
  });
}
