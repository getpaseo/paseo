import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

import { findCheckoutMatchingWorkspace } from "./index.js";

test("the first matching directory wins, even through a symlink and ahead of a literal match", async () => {
  const root = await mkdtemp(join(tmpdir(), "checkout-"));
  try {
    const cwd = join(root, "project");
    const alias = join(root, "alias");
    await mkdir(cwd);
    await symlink(cwd, alias, "junction");
    const enclosing = { cwd: root, worktreeRoot: root };
    const first = { cwd: alias, worktreeRoot: null };
    const literal = { cwd, worktreeRoot: cwd };
    expect(
      await findCheckoutMatchingWorkspace({
        workspaces: [enclosing, first, literal],
        normalizedCwd: cwd,
      }),
    ).toBe(first);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a scan yields to pending callbacks and selects the deepest enclosing checkout", async () => {
  const root = join(tmpdir(), "checkout");
  const nested = join(root, "nested");
  const deepest = { cwd: nested, worktreeRoot: nested };
  const workspaces = Array.from({ length: 100 }, (_, i) => ({
    cwd: join(root, String(i)),
    worktreeRoot: root,
  }));
  let yielded = false;
  setImmediate(() => {
    yielded = true;
  });
  const result = await findCheckoutMatchingWorkspace({
    workspaces: [...workspaces, deepest],
    normalizedCwd: join(nested, "app"),
  });
  expect(result).toBe(deepest);
  expect(yielded).toBe(true);
});

test("repeated directories and checkout roots share one lookup per scan", async () => {
  const root = join(tmpdir(), "shared");
  const cwd = join(root, "other");
  const normalizedCwd = join(root, "app");
  const first = { cwd, worktreeRoot: root };
  const reads: string[] = [];
  const found = await findCheckoutMatchingWorkspace({
    normalizedCwd,
    workspaces: [first, { ...first }, { cwd: root, worktreeRoot: root }],
    async resolveRealpath(path) {
      reads.push(path);
      return path;
    },
  });
  expect(found).toBe(first);
  expect(reads.sort()).toEqual([root, cwd, normalizedCwd].sort());
});

test.skipIf(process.platform !== "linux")(
  "a saved alias beyond the native symlink limit still wins",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "checkout-"));
    try {
      let direct = root;
      let alias = root;
      for (let i = 0; i < 41; i++) {
        await mkdir(join(direct, "dir"));
        await symlink("dir", join(direct, "link"));
        direct = join(direct, "dir");
        alias = join(alias, "link");
      }
      const first = { cwd: alias, worktreeRoot: null };
      expect(
        await findCheckoutMatchingWorkspace({
          workspaces: [first, { cwd: direct, worktreeRoot: null }],
          normalizedCwd: direct,
        }),
      ).toBe(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
