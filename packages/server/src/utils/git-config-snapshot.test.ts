import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  hasLegacyGitRemotesDir,
  normalizeGitConfigKey,
  parseGitConfigListZ,
  readGitConfigSnapshot,
} from "./git-config-snapshot.js";
import { runGitCommand } from "./run-git-command.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

describe("GitConfigSnapshot", () => {
  it("normalizes section and variable casing while preserving case-sensitive subsections", () => {
    expect(normalizeGitConfigKey("branch.MyBranch.pushRemote")).toBe("branch.MyBranch.pushremote");
    expect(normalizeGitConfigKey("REMOTE.Team/Company.URL")).toBe("remote.Team/Company.url");
    expect(normalizeGitConfigKey("Remote.PushDefault")).toBe("remote.pushdefault");
  });

  it("parses last-value-wins, valueless booleans, multiline values, and longest-first remotes", () => {
    const raw = [
      "remote.team.url\nhttps://example.com/team.git",
      "remote.team/company.url\nhttps://example.com/team-company.git",
      "remote.with.dot.url\nhttps://example.com/dot.git",
      "remote.origin.url\nhttps://example.com/first.git",
      "remote.origin.url\nhttps://example.com/second.git",
      "branch.MyBranch.pushremote\nteam/company",
      "remote.pushdefault\norigin",
      "test.valueless",
      "test.empty\n",
      "test.multiline\nline1\nline2",
    ].join("\0");

    const snapshot = parseGitConfigListZ(`${raw}\0`);
    expect(snapshot.get("remote.origin.url")).toBe("https://example.com/second.git");
    expect(snapshot.get("branch.MyBranch.pushRemote")).toBe("team/company");
    expect(snapshot.get("branch.mybranch.pushRemote")).toBeNull();
    expect(snapshot.get("remote.pushDefault")).toBe("origin");
    expect(snapshot.has("test.valueless")).toBe(true);
    expect(snapshot.get("test.valueless")).toBeNull();
    expect(snapshot.has("test.empty")).toBe(true);
    expect(snapshot.get("test.empty")).toBeNull();
    expect(snapshot.get("test.multiline")).toBe("line1\nline2");
    expect(snapshot.getRemotes()).toEqual(["team/company", "with.dot", "origin", "team"]);
  });

  it("respects extensions.worktreeConfig and detects legacy .git/remotes directories", async () => {
    const tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "paseo-git-config-snap-")));
    try {
      const remoteDir = join(tempDir, "repo-remote.git");
      const repoDir = join(tempDir, "repo");
      mkdirSync(remoteDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      git(remoteDir, "init", "--bare", "-b", "main");
      git(repoDir, "init", "-b", "main");
      git(repoDir, "config", "user.email", "test@test.com");
      git(repoDir, "config", "user.name", "Test");
      writeFileSync(join(repoDir, "README.md"), "initial\n");
      git(repoDir, "add", ".");
      git(repoDir, "commit", "-m", "initial");
      git(repoDir, "remote", "add", "origin", remoteDir);
      git(repoDir, "push", "-u", "origin", "main");

      const wtDir = join(tempDir, "wt");
      git(repoDir, "worktree", "add", "-b", "wt-branch", wtDir);
      git(repoDir, "config", "extensions.worktreeConfig", "true");
      git(wtDir, "config", "--worktree", "branch.wt-branch.pushRemote", "custom");
      git(wtDir, "config", "--worktree", "remote.custom.url", "https://example.com/custom.git");

      const snapshot = await readGitConfigSnapshot(wtDir, runGitCommand);
      expect(snapshot?.get("branch.wt-branch.pushRemote")).toBe("custom");
      expect(snapshot?.getRemotes()).toContain("custom");

      const commonDir = join(repoDir, ".git");
      expect(await hasLegacyGitRemotesDir(commonDir)).toBe(false);

      mkdirSync(join(commonDir, "remotes"), { recursive: true });
      writeFileSync(join(commonDir, "remotes", "legacy"), "URL: https://example.com/legacy.git\n");
      expect(await hasLegacyGitRemotesDir(commonDir)).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
