import { createAsyncPathVariantResolver } from "../../../utils/path.js";
import type { PersistedWorkspaceRecord, WorkspaceRegistry } from "../../workspace-registry.js";

export async function findCheckoutMatchingWorkspace(
  workspaces: readonly PersistedWorkspaceRecord[],
  normalizedCwd: string,
  resolver = createAsyncPathVariantResolver(),
): Promise<PersistedWorkspaceRecord | undefined> {
  // An earlier alias wins over a later literal match. Stop before probing unrelated mounts.
  const seen = new Set<string>();
  const byRoot = new Map<string, PersistedWorkspaceRecord>();
  for (const workspace of workspaces) {
    if (!seen.has(workspace.cwd)) {
      if (await resolver.matches(normalizedCwd, workspace.cwd)) return workspace;
      seen.add(workspace.cwd);
    }
    if (workspace.worktreeRoot !== null && !byRoot.has(workspace.worktreeRoot)) {
      byRoot.set(workspace.worktreeRoot, workspace);
    }
  }

  const roots = [...byRoot.keys()];
  const depths = await Promise.all(
    roots.map(async (root) => {
      if (!(await resolver.isInsideRoot(root, normalizedCwd))) return -1;
      return (await resolver.normalizeIdentity(root)).length;
    }),
  );
  let bestDepth = -1;
  let bestWorkspace: PersistedWorkspaceRecord | undefined;
  for (const [index, depth] of depths.entries()) {
    if (depth > bestDepth) {
      bestDepth = depth;
      bestWorkspace = byRoot.get(roots[index]);
    }
  }
  return bestWorkspace;
}

export async function syncCheckoutWorktreeManager(
  registry: Pick<WorkspaceRegistry, "listAll" | "update">,
  {
    worktreeRoot,
    worktreeManagerPluginId,
    excludeWorkspaceId,
  }: {
    worktreeRoot: string;
    worktreeManagerPluginId: string | null;
    excludeWorkspaceId: string;
  },
): Promise<void> {
  const resolver = createAsyncPathVariantResolver();
  const workspaces = await registry.listAll();

  for (const candidate of workspaces) {
    if (candidate.workspaceId === excludeWorkspaceId) continue;
    if ((candidate.worktreeManagerPluginId ?? null) === worktreeManagerPluginId) continue;
    if (!(await resolver.matches(worktreeRoot, candidate.worktreeRoot ?? candidate.cwd))) {
      continue;
    }
    await registry.update(candidate.workspaceId, (current) => {
      if ((current.worktreeRoot ?? current.cwd) !== (candidate.worktreeRoot ?? candidate.cwd)) {
        return current;
      }
      const { worktreeManagerPluginId: _previous, ...withoutManager } = current;
      const updatedAt = new Date().toISOString();
      return worktreeManagerPluginId
        ? { ...withoutManager, worktreeManagerPluginId, updatedAt }
        : { ...withoutManager, updatedAt };
    });
  }
}
