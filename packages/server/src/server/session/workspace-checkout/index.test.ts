import { tmpdir } from "node:os";
import { join } from "node:path";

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
test.skipIf(process.platform === "win32")(
  "an inaccessible archived path does not hide a later checkout or prevent manager sync",
  async () => {
    const inaccessible = workspace("x".repeat(5000));
    const records = [inaccessible, first];
    expect(
      await findCheckoutMatchingWorkspace({ workspaces: records, normalizedCwd: first.cwd }),
    ).toBe(first);
    let current = first;
    await syncCheckoutWorktreeManager(
      {
        listAll: async () => records,
        update: async (_, apply) => (current = apply(current)),
      },
      { worktreeRoot: first.cwd, worktreeManagerPluginId: null, excludeWorkspaceId: "restored" },
    );
    expect(current.worktreeManagerPluginId).toBeUndefined();
  },
);

test("an exact checkout skips later archived paths", async () => {
  const reads: string[] = [];
  const found = await findCheckoutMatchingWorkspace({
    workspaces: [first, workspace("other")],
    normalizedCwd: first.cwd,
    resolveRealpath: async (path) => {
      reads.push(path);
      return path;
    },
  });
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
