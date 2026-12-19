import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  changedBranchSections,
  parseGitConfigSections,
  readSharedGitConfig,
} from "./git-config-sections.js";

const BASE = `[core]
\trepositoryformatversion = 0
\tbare = false
[remote "origin"]
\turl = git@github.com:acme/app.git
\tfetch = +refs/heads/*:refs/remotes/origin/*
[branch "main"]
\tremote = origin
\tmerge = refs/heads/main
`;

function change(before: string, after: string): Set<string> | null {
  const previous = parseGitConfigSections(before);
  const next = parseGitConfigSections(after);
  expect(previous).not.toBeNull();
  expect(next).not.toBeNull();
  return changedBranchSections(previous!, next!);
}

describe("changedBranchSections", () => {
  test("names the branch a `git push -u` adds tracking for", () => {
    const after = `${BASE}[branch "feat/x"]\n\tremote = origin\n\tmerge = refs/heads/feat/x\n`;
    expect(change(BASE, after)).toEqual(new Set(["feat/x"]));
  });

  test("names the branch whose section a `git branch -d` removes", () => {
    const before = `${BASE}[branch "old"]\n\tremote = origin\n`;
    expect(change(before, BASE)).toEqual(new Set(["old"]));
  });

  test("an identical rewrite changes nothing", () => {
    expect(change(BASE, BASE)).toEqual(new Set());
  });

  test("a change outside branch sections is a change to everything", () => {
    expect(
      change(BASE, BASE.replace("bare = false", "bare = false\n\texcludesFile = ~/.ignore")),
    ).toBeNull();
    expect(change(BASE, `${BASE}[remote "fork"]\n\turl = x\n`)).toBeNull();
    expect(change(BASE, `${BASE}[branch]\n\tautoSetupMerge = false\n`)).toBeNull();
    expect(change(BASE, `${BASE}[branch.legacy]\n\tremote = origin\n`)).toBeNull();
  });

  test("a repeated section header and an escaped quote parse as one branch", () => {
    const after = `${BASE}[branch "a\\"b"]\n\tremote = origin\n[branch "a\\"b"]\n\tmerge = refs/heads/a\n`;
    expect(change(BASE, after)).toEqual(new Set(['a"b']));
  });

  test("moving an include or includeIf relative to another setting triggers a full refresh", () => {
    const before = `[core]\n\texcludesFile = ~/.a\n[include]\n\tpath = ~/.other\n`;
    const after = `[include]\n\tpath = ~/.other\n[core]\n\texcludesFile = ~/.a\n`;
    expect(change(before, after)).toBeNull();

    const beforeIf = `[core]\n\texcludesFile = ~/.a\n[includeIf "gitdir:~/work/"]\n\tpath = ~/.work\n`;
    const afterIf = `[includeIf "gitdir:~/work/"]\n\tpath = ~/.work\n[core]\n\texcludesFile = ~/.a\n`;
    expect(change(beforeIf, afterIf)).toBeNull();
  });

  test("moving a branch section across an include boundary reports that branch as changed", () => {
    const before = `[branch "feat"]\n\tremote = origin\n[include]\n\tpath = ~/.other\n`;
    const after = `[include]\n\tpath = ~/.other\n[branch "feat"]\n\tremote = origin\n`;
    expect(change(before, after)).toEqual(new Set(["feat"]));
  });

  test("reordering repeated non-branch or branch sections preserves precedence", () => {
    const beforeCore = `[core]\n\texcludesFile = ~/.a\n[core]\n\texcludesFile = ~/.b\n`;
    const afterCore = `[core]\n\texcludesFile = ~/.b\n[core]\n\texcludesFile = ~/.a\n`;
    expect(change(beforeCore, afterCore)).toBeNull();

    const beforeBranch = `${BASE}[branch "feat"]\n\tremote = origin\n[branch "feat"]\n\tremote = upstream\n`;
    const afterBranch = `${BASE}[branch "feat"]\n\tremote = upstream\n[branch "feat"]\n\tremote = origin\n`;
    expect(change(beforeBranch, afterBranch)).toEqual(new Set(["feat"]));
  });

  test("adding a branch section after an unchanged include still scopes to that branch", () => {
    const before = `${BASE}[include]\n\tpath = ~/.extra\n`;
    const after = `${before}[branch "feat/x"]\n\tremote = origin\n\tmerge = refs/heads/feat/x\n`;
    expect(change(before, after)).toEqual(new Set(["feat/x"]));
  });

  test("multiline continuation preserves non-branch scope, and malformed syntax returns null from parse", () => {
    const before = `[core]\n\tnote = "hello \\\n[branch \\"spoof\\"]"\n`;
    const after = `[core]\n\tnote = "changed \\\n[branch \\"spoof\\"]"\n`;
    expect(change(before, after)).toBeNull();

    expect(parseGitConfigSections(`${BASE}[branch "unterminated\n\tremote = origin\n`)).toBeNull();
    expect(parseGitConfigSections(`${BASE}[branch "feat"]\n\tremote = "unclosed\n`)).toBeNull();
    expect(parseGitConfigSections(`orphan = true\n${BASE}`)).toBeNull();
  });
});

describe("readSharedGitConfig", () => {
  test("reads config asynchronously and returns null when missing or exceeding maxBytes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "paseo-git-config-sections-"));
    try {
      expect(await readSharedGitConfig(dir)).toBeNull();

      writeFileSync(path.join(dir, "config"), BASE, "utf8");
      const parsed = await readSharedGitConfig(dir);
      expect(parsed).not.toBeNull();
      expect(changedBranchSections(parsed!, parsed!)).toEqual(new Set());

      expect(await readSharedGitConfig(dir, { maxBytes: 16 })).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
