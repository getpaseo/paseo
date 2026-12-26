import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { expect, test } from "vitest";
import { getPaseoWorktreesRoot } from "../utils/worktree.js";
import { writePaseoWorktreeMetadata } from "../utils/worktree-metadata.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worktree-list-")));
  const repo = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "-m",
    "initial",
  );
  const service = new WorkspaceGitServiceImpl({
    logger: pino({ enabled: false }),
    paseoHome: home,
  });
  return { root, repo, home, git, service };
}
const normalize = (p: string) => realpathSync.native(p).replace(/\\/g, "/");

test("worktree list reflects a git worktree add and remove made outside Paseo", async () => {
  const { root, repo, home, git, service } = await fixture();
  try {
    const worktreesRoot = await getPaseoWorktreesRoot(await service.resolveRepoRoot(repo), home);
    mkdirSync(worktreesRoot, { recursive: true });
    const path = join(worktreesRoot, "topic");
    expect(await service.listWorktrees(repo)).toEqual([]);
    git("worktree", "add", "-b", "topic", path);
    expect((await service.listWorktrees(repo)).map((item) => normalize(item.path))).toContain(
      normalize(path),
    );
    git("worktree", "remove", path);
    expect(await service.listWorktrees(repo)).toEqual([]);
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a worktree outside the Paseo worktrees root without metadata is not listed", async () => {
  const { root, repo, git, service } = await fixture();
  try {
    git("worktree", "add", "-b", "external", join(root, "external"));
    expect(await service.listWorktrees(repo)).toEqual([]);
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a worktree outside the Paseo worktrees root is listed once its Paseo metadata is written", async () => {
  const { root, repo, git, service } = await fixture();
  try {
    const path = join(root, "external");
    git("worktree", "add", "-b", "external", path);
    expect(await service.listWorktrees(repo)).toEqual([]);
    await writePaseoWorktreeMetadata(path, { baseRefName: "main" });
    expect((await service.listWorktrees(repo)).map((item) => normalize(item.path))).toContain(
      normalize(path),
    );
  } finally {
    await service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
