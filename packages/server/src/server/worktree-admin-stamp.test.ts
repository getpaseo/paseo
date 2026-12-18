import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import { readWorktreeAdminStamp } from "./worktree-admin-stamp.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";

const roots: string[] = [];
function temp() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "admin-stamp-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("missing worktrees directory has the none stamp", async () => {
  expect(await readWorktreeAdminStamp(temp())).toBe("none");
});
test("a worktrees file yields null", async () => {
  const root = temp();
  writeFileSync(join(root, "worktrees"), "file");
  expect(await readWorktreeAdminStamp(root)).toBeNull();
});
test("adding and removing a child changes the stamp", async () => {
  const root = temp();
  mkdirSync(join(root, "worktrees"));
  const before = await readWorktreeAdminStamp(root);
  mkdirSync(join(root, "worktrees", "x"));
  const added = await readWorktreeAdminStamp(root);
  rmSync(join(root, "worktrees", "x"), { recursive: true });
  const removed = await readWorktreeAdminStamp(root);
  expect(added).not.toBe(before);
  expect(removed).not.toBe(added);
});
test("metadata creation changes the stamp", async () => {
  const root = temp();
  const dir = join(root, "worktrees", "x", "paseo");
  mkdirSync(dir, { recursive: true });
  const before = await readWorktreeAdminStamp(root);
  writeFileSync(join(dir, "worktree.json"), "{}");
  expect(await readWorktreeAdminStamp(root)).not.toBe(before);
});
test("repairing a blocked metadata directory changes the stamp", async () => {
  const root = temp();
  mkdirSync(join(root, "worktrees", "x"), { recursive: true });
  const dir = join(root, "worktrees", "x", "paseo");
  writeFileSync(dir, "file");
  const blocked = await readWorktreeAdminStamp(root);
  rmSync(dir);
  mkdirSync(dir);
  writeFileSync(join(dir, "worktree.json"), "{}");
  const repaired = await readWorktreeAdminStamp(root);
  expect(repaired).not.toBeNull();
  expect(repaired).not.toBe(blocked);
});
test("listWorktrees falls back to the 15 second cache when the stamp cannot be read", async () => {
  const root = temp();
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "pipe" });
  writeFileSync(join(root, ".git", "worktrees"), "file");
  let now = 0;
  const entries = [
    { path: join(root, "worktree"), branchName: "topic", createdAt: "2026-01-01T00:00:00.000Z" },
  ];
  const list = vi.fn(async () => entries);
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: join(root, "home"),
    deps: { listPaseoWorktrees: list, now: () => new Date(now) },
  });
  try {
    expect(await service.listWorktrees(root)).toEqual(entries);
    expect(await service.listWorktrees(root)).toEqual(entries);
    expect(list).toHaveBeenCalledTimes(1);
    now = 16_000;
    expect(await service.listWorktrees(root)).toEqual(entries);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    await service.dispose();
  }
});
