import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectDevWorktreeName } from "./dev-worktree";

let root: string;
let mainCheckout: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: "pipe" });
}

/** Real git, started from `launchDirectory` the way the app is, keeping each argument list. */
function gitFrom(launchDirectory: string) {
  const calls: string[][] = [];
  const runGit = (args: string[], cwd = launchDirectory) => {
    calls.push(args);
    return git(cwd, ...args);
  };
  return { calls, runGit };
}

function nestedDirectory(checkout: string): string {
  const directory = path.join(checkout, "packages", "desktop");
  mkdirSync(directory, { recursive: true });
  return directory;
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "paseo-dev-worktree-")));
  mainCheckout = path.join(root, "paseo");
  mkdirSync(mainCheckout);
  git(mainCheckout, "init", "-b", "main");
  git(mainCheckout, "config", "user.name", "Test");
  git(mainCheckout, "config", "user.email", "test@example.com");
  git(mainCheckout, "config", "commit.gpgsign", "false");
  git(mainCheckout, "commit", "--allow-empty", "-m", "initial");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("detectDevWorktreeName", () => {
  it("disables repository-configured helpers and implicit bare repositories", () => {
    const { calls, runGit } = gitFrom(mainCheckout);

    detectDevWorktreeName(runGit);

    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      const options = args.slice(0, args.indexOf("rev-parse"));
      const settings = options.filter((_, index) => options[index - 1] === "-c");
      expect(settings).toContain("core.fsmonitor=false");
      expect(settings).toContain("safe.bareRepository=explicit");
    }
  });

  it("names a linked worktree", () => {
    const worktree = path.join(root, "fix-branch");
    git(mainCheckout, "worktree", "add", "-b", "fix-branch", worktree);

    expect(detectDevWorktreeName(gitFrom(nestedDirectory(worktree)).runGit)).toBe("fix-branch");
  });

  it("leaves the main checkout unnamed when launched from a nested directory", () => {
    expect(detectDevWorktreeName(gitFrom(nestedDirectory(mainCheckout)).runGit)).toBeNull();
  });

  it("returns no name outside a repository", () => {
    expect(detectDevWorktreeName(gitFrom(root).runGit)).toBeNull();
  });
});
