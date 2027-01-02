import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTempDirSync } from "./temp-dir.js";

export interface RemoteWithClones {
  root: string;
  remote: string;
  /** The checkout under test, on `main`, which tracks origin/main. */
  mine: string;
  /** Someone else's clone of the same remote. */
  theirs: string;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function clone(remote: string, path: string): string {
  execFileSync("git", ["clone", "-q", remote, path], { stdio: "pipe" });
  git(path, "config", "user.email", "test@test.com");
  git(path, "config", "user.name", "Test");
  git(path, "config", "commit.gpgsign", "false");
  return path;
}

/** Writes and commits one file, and returns the new commit. */
export function commit(cwd: string, file: string, content: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", `write ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

export function commitAndPush(cwd: string, file: string, content: string): string {
  const sha = commit(cwd, file, content);
  git(cwd, "push", "-q");
  return sha;
}

/** A bare remote with one commit of shared.txt on `main`, cloned twice. */
export function createRemoteWithClones(): RemoteWithClones {
  const root = createTempDirSync("git-clones-");
  const remote = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { stdio: "pipe" });
  const mine = clone(remote, join(root, "mine"));
  git(mine, "switch", "-qc", "main");
  commit(mine, "shared.txt", "base\n");
  git(mine, "push", "-qu", "origin", "main");
  const theirs = clone(remote, join(root, "theirs"));
  return { root, remote, mine, theirs };
}
