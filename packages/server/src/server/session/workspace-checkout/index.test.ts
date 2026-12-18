import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAsyncPathVariantResolver } from "../../../utils/path.js";
import { expect, test } from "vitest";

import { findCheckoutMatchingWorkspace, syncCheckoutWorktreeManager } from "./index.js";
import {
  createPersistedWorkspaceRecord,
  type WorkspaceRegistry,
} from "../../workspace-registry.js";

function workspace(id: string) {
  const timestamp = "2026-03-01T12:00:00.000Z";
  return createPersistedWorkspaceRecord({
    workspaceId: id,
    projectId: "project",
    cwd: join(tmpdir(), id),
    kind: "worktree",
    displayName: id,
    worktreeManagerPluginId: "previous",
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: timestamp,
  });
}

const first = workspace("first");
test("an exact checkout skips later archived paths", async () => {
  const reads: string[] = [];
  const resolver = createAsyncPathVariantResolver({
    resolveRealpath: async (path) => {
      reads.push(path);
      return path;
    },
  });
  const found = await findCheckoutMatchingWorkspace(
    [first, workspace("other")],
    first.cwd,
    resolver,
  );
  expect(found).toBe(first);
  expect(reads).toEqual([]);
});

test("restoring a checkout preserves a sibling edit made after listing", async () => {
  let current = first;
  const registry: Pick<WorkspaceRegistry, "listAll" | "update"> = {
    async listAll() {
      const snapshot = current;
      current = { ...current, metadata: { note: "edited" } };
      return [snapshot];
    },
    async update(_id, patch) {
      current = patch(current);
      return current;
    },
  };
  await syncCheckoutWorktreeManager(registry, {
    worktreeRoot: first.cwd,
    worktreeManagerPluginId: null,
    excludeWorkspaceId: "restored",
  });
  expect(current.worktreeManagerPluginId).toBeUndefined();
  expect(current.metadata).toEqual({ note: "edited" });
});
