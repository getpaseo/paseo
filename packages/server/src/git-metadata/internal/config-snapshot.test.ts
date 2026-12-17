import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  normalizeGitConfigKey,
  parseGitConfigListWithOriginZ,
  parseGitConfigListZ,
} from "./config-snapshot.js";

describe("config-snapshot parser internals", () => {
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

  it("parses --show-origin -z records, include/includeIf targets, onbranch flags, and non-file origins", () => {
    const cwd = resolve("/tmp/repo");
    const home = resolve("/home/user");
    const raw = [
      "file:.git/config",
      "remote.origin.url\nhttps://example.com/repo.git",
      "file:.git/config",
      "include.path\nextra.conf",
      "file:.git/config",
      "includeif.onbranch:main.path\n~/branch-main.conf",
      "command line:",
      "user.name\nOverride",
    ].join("\0");

    const parsed = parseGitConfigListWithOriginZ(`${raw}\0`, cwd, home);
    expect(parsed.snapshot.get("remote.origin.url")).toBe("https://example.com/repo.git");
    expect(parsed.snapshot.get("user.name")).toBe("Override");
    expect(parsed.originFiles).toEqual([resolve(cwd, ".git/config")]);
    expect(parsed.includeTargets).toEqual([resolve(cwd, ".git", "extra.conf")]);
    expect(parsed.conditionalIncludeTargets).toEqual([resolve(home, "branch-main.conf")]);
    expect(parsed.hasConditionalInclude).toBe(true);
    expect(parsed.hasOnBranchInclude).toBe(true);
    expect(parsed.hasNonFileOrigin).toBe(true);
    expect(parsed.hasUnsupportedInclude).toBe(false);
  });
});
