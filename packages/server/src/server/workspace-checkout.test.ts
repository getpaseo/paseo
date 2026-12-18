import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { expect, test } from "vitest";
import { isCheckoutUntrusted } from "./workspace-automation-gate.js";
import {
  findCheckoutMatchingWorkspace,
  syncCheckoutWorktreeManager,
} from "./workspace-checkout.js";
import { createPersistedWorkspaceRecord, type WorkspaceRegistry } from "./workspace-registry.js";

function workspace(id: string) {
  const timestamp = "2026-03-01T12:00:00.000Z";
  return createPersistedWorkspaceRecord({
    workspaceId: id,
    projectId: "project",
    cwd: join(tmpdir(), id),
    kind: "worktree",
    displayName: id,
    worktreeManagerPluginId: "previous",
    untrustedSource: {
      kind: "change_request",
      forge: "github",
      number: 42,
      headRepository: "fork/repo",
    },
    createdAt: timestamp,
    updatedAt: timestamp,
    archivedAt: timestamp,
  });
}

const first = workspace("first");
const records = [first, ...Array.from({ length: 100 }, (_, i) => workspace(`other-${i}`))];

test("an exact checkout settles before unrelated archived paths need I/O", async () => {
  const found = findCheckoutMatchingWorkspace(records, first.cwd);
  expect(await Promise.race([found, setImmediate()])).toBe(first);
});

test("an untrusted checkout settles before unrelated archived paths need I/O", async () => {
  const untrusted = isCheckoutUntrusted({ listAll: async () => records }, first.cwd);
  expect(await Promise.race([untrusted, setImmediate()])).toBe(true);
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
