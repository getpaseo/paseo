import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { afterEach, expect, test, vi } from "vitest";
import { readWorktreeAdminStamp, worktreeListCacheKey } from "./worktree-admin-stamp.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, stat: vi.fn(actual.stat), readdir: vi.fn(actual.readdir) };
});
vi.mock("./worktree-admin-stamp.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./worktree-admin-stamp.js")>();
  return { ...actual, readWorktreeAdminStamp: vi.fn(actual.readWorktreeAdminStamp) };
});

const roots: string[] = [];
function temp() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "admin-stamp-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  vi.mocked(stat).mockReset();
  vi.mocked(readdir).mockReset();
  vi.mocked(readWorktreeAdminStamp).mockReset();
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
test("stat EACCES yields null", async () => {
  vi.mocked(stat).mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
  expect(await readWorktreeAdminStamp(temp())).toBeNull();
});
test("readdir EPERM yields null", async () => {
  const root = temp();
  mkdirSync(join(root, "worktrees"));
  vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EPERM" }));
  expect(await readWorktreeAdminStamp(root)).toBeNull();
});
test("readdir EIO yields null", async () => {
  const root = temp();
  mkdirSync(join(root, "worktrees"));
  vi.mocked(readdir).mockRejectedValueOnce(Object.assign(new Error("io"), { code: "EIO" }));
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
test("unchanged child names produce equal stamps regardless of enumeration order", async () => {
  const root = temp();
  mkdirSync(join(root, "worktrees", "a"), { recursive: true });
  mkdirSync(join(root, "worktrees", "b"));
  const first = await readWorktreeAdminStamp(root);
  vi.mocked(readdir).mockResolvedValueOnce(["b", "a"] as never);
  expect(await readWorktreeAdminStamp(root)).toBe(first);
  expect(await readWorktreeAdminStamp(root)).toBe(first);
});
test("metadata creation changes the stamp", async () => {
  const root = temp();
  const dir = join(root, "worktrees", "x", "paseo");
  mkdirSync(dir, { recursive: true });
  const before = await readWorktreeAdminStamp(root);
  writeFileSync(join(dir, "worktree.json"), "{}");
  expect(await readWorktreeAdminStamp(root)).not.toBe(before);
});
test("metadata EACCES yields null", async () => {
  const root = temp();
  mkdirSync(join(root, "worktrees", "x"), { recursive: true });
  vi.mocked(stat).mockImplementationOnce(async (...args) => {
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    return actual.stat(...args);
  });
  vi.mocked(stat).mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
  expect(await readWorktreeAdminStamp(root)).toBeNull();
});
test("a null stamp preserves the old cache key", () => {
  expect(worktreeListCacheKey("repo", null)).toBe(JSON.stringify(["worktrees", "repo"]));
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
    vi.mocked(readWorktreeAdminStamp).mockRejectedValueOnce(new Error("unexpected"));
    expect(await service.listWorktrees(root)).toEqual(entries);
    expect(list).toHaveBeenCalledTimes(2);
  } finally {
    await service.dispose();
  }
});
