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

test("distinct saved paths overlap without waiting for the whole registry", async () => {
  const workspaces = Array.from({ length: 100 }, (_, i) => ({
    cwd: join(tmpdir(), String(i)),
    worktreeRoot: null,
  }));
  let active = 0;
  let peak = 0;
  await findCheckoutMatchingWorkspace({
    workspaces,
    normalizedCwd: join(tmpdir(), "target"),
    async resolveRealpath(path) {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((done) => setImmediate(done));
      active--;
      return path;
    },
  });
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThan(workspaces.length);
});

test.skipIf(process.platform === "win32")(
  "ranking a saved Windows root never probes the local process directory",
  async () => {
    const workspace = { cwd: "C:/repo/other", worktreeRoot: "C:/repo" };
    const reads: string[] = [];
    const found = await findCheckoutMatchingWorkspace({
      workspaces: [workspace],
      normalizedCwd: "C:/repo/app",
      async resolveRealpath(path) {
        reads.push(path);
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      },
    });
    expect(found).toBe(workspace);
    expect(reads).not.toContain(".");
  },
);

test("an unreadable archived directory does not block a later exact match", async () => {
  const target = { cwd: join(tmpdir(), "available"), worktreeRoot: null };
  const unreadable = { cwd: join(tmpdir(), "blocked"), worktreeRoot: null };
  expect(
    await findCheckoutMatchingWorkspace({
      workspaces: [unreadable, target],
      normalizedCwd: target.cwd,
      async resolveRealpath(path) {
        if (path === unreadable.cwd) {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        return path;
      },
    }),
  ).toBe(target);
});

test("a literal directory match skips later archived mounts", async () => {
  const first = { cwd: join(tmpdir(), "local"), worktreeRoot: null };
  const later = { cwd: join(tmpdir(), "mount"), worktreeRoot: null };
  const reads: string[] = [];
  expect(
    await findCheckoutMatchingWorkspace({
      workspaces: [first, later],
      normalizedCwd: first.cwd,
      async resolveRealpath(path) {
        reads.push(path);
        return path;
      },
    }),
  ).toBe(first);
  expect(reads).not.toContain(later.cwd);
});
