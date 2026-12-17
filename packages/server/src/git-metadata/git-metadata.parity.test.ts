import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isGitVersionAtLeast, parseGitVersion } from "../utils/git-version.js";
import { isolateTestGitEnv } from "../utils/git-test-env.js";
import { areEquivalentPaths } from "../utils/path.js";
import {
  runGitCommand,
  startGitCommandMetrics,
  stopGitCommandMetrics,
  type RunGitCommand,
} from "../utils/run-git-command.js";
import {
  createGitMetadataReader,
  readRebaseHeadBranch,
  readValidatedHeadState,
  readValidatedRefOid,
  resolveGitCommonDir,
  resolveGitDirsFromAncestors,
  resolveGitDirsFromWorktreeRoot,
} from "./index.js";

function requireDefined<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function expectSamePath(actual: string | null | undefined, expected: string): void {
  expect(actual ? areEquivalentPaths(actual, expected) : false).toBe(true);
}

function countRevParseCommands(metrics: ReturnType<typeof stopGitCommandMetrics>): number {
  return metrics.commands.filter((command) => command.args[0] === "rev-parse").length;
}

function makeUnreadableRestorer(filePath: string): () => void {
  return () => chmodSync(filePath, 0o644);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initCommitRepo(dir: string, branch = "main"): { headOid: string } {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", branch);
  git(dir, "config", "user.email", "test@test.com");
  git(dir, "config", "user.name", "Test");
  writeFileSync(join(dir, "README.md"), "initial\n");
  git(dir, "add", ".");
  git(dir, "commit", "-m", "initial");
  return { headOid: git(dir, "rev-parse", "HEAD").trim() };
}

function readGitCliHead(cwd: string): {
  kind: "branch" | "unborn" | "detached";
  branch: string | null;
  oid: string | null;
} {
  let symref: string | null = null;
  try {
    symref = git(cwd, "symbolic-ref", "--quiet", "HEAD").replace(/\r?\n$/, "");
  } catch {
    symref = null;
  }
  let oid: string | null = null;
  try {
    oid = git(cwd, "rev-parse", "--verify", "--quiet", "HEAD").trim();
  } catch {
    oid = null;
  }
  if (symref?.startsWith("refs/heads/")) {
    const branch = symref.slice("refs/heads/".length);
    return oid ? { kind: "branch", branch, oid } : { kind: "unborn", branch, oid: null };
  }
  return { kind: "detached", branch: null, oid };
}

const INSTALLED_GIT_VERSION = parseGitVersion(
  execFileSync("git", ["--version"], { encoding: "utf8" }),
);
const SUPPORTS_REFTABLE = isGitVersionAtLeast(INSTALLED_GIT_VERSION, [2, 45]);
const IS_POSIX = process.platform !== "win32";
const IS_ROOT_USER = IS_POSIX && typeof process.getuid === "function" && process.getuid() === 0;

describe("git-metadata parity matrix", () => {
  let tempDir: string;
  let restoreAmbientGitEnv: (() => void) | null = null;
  const chmodRestores: Array<() => void> = [];

  beforeEach(() => {
    tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), "paseo-git-metadata-parity-")));
    restoreAmbientGitEnv = isolateTestGitEnv();
  });

  afterEach(() => {
    stopGitCommandMetrics();
    for (const restore of chmodRestores.splice(0).toReversed()) {
      restore();
    }
    restoreAmbientGitEnv?.();
    restoreAmbientGitEnv = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe("1. Standard checkout (loose, packed, shadowed, peeled tags, CRLF)", () => {
    it("matches git CLI for loose, packed, shadowed, peeled-tag, and CRLF refs", async () => {
      const repoDir = join(tempDir, "standard");
      const { headOid: firstOid } = initCommitRepo(repoDir, "main");
      const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "dirs");
      expectSamePath(dirs.gitDir, join(repoDir, ".git"));
      expectSamePath(dirs.commonDir, join(repoDir, ".git"));

      // Loose branch ref
      const looseHead = await readValidatedHeadState(dirs);
      expect(looseHead).toEqual({
        kind: "branch",
        branch: "main",
        ref: "refs/heads/main",
        headOid: firstOid,
      });
      expect(readGitCliHead(repoDir)).toEqual({ kind: "branch", branch: "main", oid: firstOid });

      // Annotated tag (produces `^peeled` lines in packed-refs) + pack-refs --all
      git(repoDir, "tag", "-a", "v1.0", "-m", "release v1.0");
      git(repoDir, "pack-refs", "--all");
      const packedHead = await readValidatedHeadState(dirs);
      expect(packedHead).toEqual({
        kind: "branch",
        branch: "main",
        ref: "refs/heads/main",
        headOid: firstOid,
      });
      expect(await readValidatedRefOid(dirs, "refs/tags/v1.0")).toEqual({
        kind: "oid",
        oid: git(repoDir, "rev-parse", "refs/tags/v1.0").trim(),
      });

      // Loose ref shadowing packed-refs after a new commit
      writeFileSync(join(repoDir, "next.txt"), "v2\n");
      git(repoDir, "add", "next.txt");
      git(repoDir, "commit", "-m", "second");
      const secondOid = git(repoDir, "rev-parse", "HEAD").trim();
      expect(secondOid).not.toBe(firstOid);
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "branch",
        branch: "main",
        ref: "refs/heads/main",
        headOid: secondOid,
      });

      // Re-pack and verify CRLF line endings in HEAD and packed-refs
      git(repoDir, "pack-refs", "--all");
      const packedPath = join(dirs.commonDir, "packed-refs");
      const packedContent = readFileSync(packedPath, "utf8");
      writeFileSync(packedPath, packedContent.replace(/\r?\n/g, "\r\n"));
      writeFileSync(join(dirs.gitDir, "HEAD"), "ref: refs/heads/main\r\n");
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "branch",
        branch: "main",
        ref: "refs/heads/main",
        headOid: secondOid,
      });
    });
  });

  describe("2-4. Linked worktrees (absolute & relative gitdir, nested cwd), bare + linked worktree, submodules", () => {
    it("resolves absolute and relative linked worktrees + nested cwd and isolates sibling branch switches", async () => {
      const repoDir = join(tempDir, "main-repo");
      initCommitRepo(repoDir, "main");
      const wtA = join(tempDir, "wt-a");
      const wtB = join(tempDir, "wt-b");
      git(repoDir, "worktree", "add", "-b", "branch-a", wtA);
      git(repoDir, "worktree", "add", "-b", "branch-b", wtB);

      // Rewrite wtB's .git to use a relative gitdir pointer (Git 2.48+ style).
      // Unlink first because Git marks `.git` with FILE_ATTRIBUTE_HIDDEN on Windows,
      // which causes Node's open(O_WRONLY|O_TRUNC) to fail with EPERM.
      const wtBDirsAbs = requireDefined(await resolveGitDirsFromWorktreeRoot(wtB), "wtBDirsAbs");
      const relGitDir = relative(wtB, wtBDirsAbs.gitDir).replaceAll("\\", "/");
      rmSync(join(wtB, ".git"), { force: true });
      writeFileSync(join(wtB, ".git"), `gitdir: ${relGitDir}\n`);

      const nestedDir = join(wtB, "packages", "nested");
      mkdirSync(nestedDir, { recursive: true });

      const fromNested = requireDefined(await resolveGitDirsFromAncestors(nestedDir), "fromNested");
      expectSamePath(fromNested.worktreeRoot, wtB);
      expectSamePath(fromNested.gitDir, wtBDirsAbs.gitDir);
      expectSamePath(fromNested.commonDir, join(repoDir, ".git"));

      const reader = createGitMetadataReader();
      const topoA = requireDefined(
        await reader.readTopology(wtA, { runGit: runGitCommand }),
        "topoA",
      );
      const topoB = requireDefined(
        await reader.readTopology(nestedDir, { runGit: runGitCommand }),
        "topoB",
      );

      // Switch branch in wtA; wtB stays unaffected
      git(wtA, "checkout", "-b", "branch-a-2");
      const headA = await reader.readHead(wtA, topoA, { runGit: runGitCommand });
      const headB = await reader.readHead(nestedDir, topoB, { runGit: runGitCommand });
      expect(headA).toMatchObject({ kind: "branch", branch: "branch-a-2" });
      expect(headB).toMatchObject({ kind: "branch", branch: "branch-b" });
    });

    it.skipIf(!IS_POSIX)(
      "resolves linked worktrees whose base repo path contains embedded newlines or trailing spaces",
      async () => {
        for (const [slug, baseName] of [
          ["nl", "base\ncheckout"],
          ["sp", "base "],
        ] as const) {
          const baseDir = join(tempDir, baseName);
          const { headOid } = initCommitRepo(baseDir, "main");
          const wtDir = join(tempDir, `wt-${slug}`);
          git(baseDir, "worktree", "add", "-b", `feat-${slug}`, wtDir);

          const fsDirs = requireDefined(
            await resolveGitDirsFromWorktreeRoot(wtDir),
            `fsDirs-${slug}`,
          );
          expectSamePath(fsDirs.commonDir, join(baseDir, ".git"));

          const reader = createGitMetadataReader();
          const topo = requireDefined(
            await reader.readTopology(wtDir, { runGit: runGitCommand }),
            `topo-${slug}`,
          );
          expectSamePath(topo.worktreeRoot, wtDir);
          expectSamePath(topo.gitDir, fsDirs.gitDir);
          expectSamePath(topo.commonDir, join(baseDir, ".git"));

          const head = await reader.readHead(wtDir, topo, { runGit: runGitCommand });
          expect(head).toEqual({
            kind: "branch",
            branch: `feat-${slug}`,
            ref: `refs/heads/feat-${slug}`,
            headOid,
          });
        }
      },
    );

    it("resolves linked worktree off a bare repository", async () => {
      const seedDir = join(tempDir, "seed");
      const { headOid } = initCommitRepo(seedDir, "main");
      const bareDir = join(tempDir, "bare.git");
      git(tempDir, "clone", "--bare", seedDir, bareDir);

      const wtDir = join(tempDir, "bare-wt");
      git(bareDir, "worktree", "add", "-b", "bare-feat", wtDir, "main");

      const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(wtDir), "bare wt dirs");
      expectSamePath(dirs.commonDir, bareDir);
      expectSamePath(await resolveGitCommonDir(dirs.gitDir), bareDir);

      const head = await readValidatedHeadState(dirs);
      expect(head).toEqual({
        kind: "branch",
        branch: "bare-feat",
        ref: "refs/heads/bare-feat",
        headOid,
      });
    });

    it("resolves submodule checkout (.git file pointing to ../.git/modules/<name>, no commondir)", async () => {
      const subOrigin = join(tempDir, "sub-origin");
      const { headOid: subOid } = initCommitRepo(subOrigin, "main");
      const parentRepo = join(tempDir, "parent-repo");
      initCommitRepo(parentRepo, "main");

      git(
        parentRepo,
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subOrigin,
        "deps/sub",
      );
      git(parentRepo, "commit", "-m", "add submodule");

      const subWorktree = join(parentRepo, "deps", "sub");
      const dirs = requireDefined(
        await resolveGitDirsFromWorktreeRoot(subWorktree),
        "submodule dirs",
      );
      expectSamePath(dirs.gitDir, dirs.commonDir);
      expect(dirs.gitDir.replaceAll("\\", "/")).toContain(".git/modules");

      const head = await readValidatedHeadState(dirs);
      expect(head).toEqual({
        kind: "branch",
        branch: "main",
        ref: "refs/heads/main",
        headOid: subOid,
      });
    });
  });

  describe("5-7. Detached/mid-rebase/NBSP, unborn + dir collision, ambiguous branch+tag", () => {
    it("handles detached HEAD, rebase-merge, rebase-apply, and trailing NBSP branch names", async () => {
      const repoDir = join(tempDir, "detached-rebase");
      const { headOid } = initCommitRepo(repoDir, "main");
      const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "detached dirs");

      // Plain detached HEAD
      git(repoDir, "checkout", "--detach", "HEAD");
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "detached",
        headOid,
        rebaseBranch: null,
      });

      // Interactive rebase (`rebase-merge/head-name`) with trailing NBSP preserved
      const nbspBranch = "feat/nbsp\u00a0";
      mkdirSync(join(dirs.gitDir, "rebase-merge"), { recursive: true });
      writeFileSync(join(dirs.gitDir, "rebase-merge", "head-name"), `refs/heads/${nbspBranch}\n`);
      expect(await readRebaseHeadBranch(dirs.gitDir)).toBe(nbspBranch);
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "detached",
        headOid,
        rebaseBranch: nbspBranch,
      });
      rmSync(join(dirs.gitDir, "rebase-merge"), { recursive: true, force: true });

      // `git am` / apply rebase (`rebase-apply/head-name`)
      mkdirSync(join(dirs.gitDir, "rebase-apply"), { recursive: true });
      writeFileSync(join(dirs.gitDir, "rebase-apply", "head-name"), "refs/heads/apply-branch\r\n");
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "detached",
        headOid,
        rebaseBranch: "apply-branch",
      });
      rmSync(join(dirs.gitDir, "rebase-apply"), { recursive: true, force: true });

      // Attached branch ending in NBSP
      git(repoDir, "checkout", "-b", nbspBranch);
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "branch",
        branch: nbspBranch,
        ref: `refs/heads/${nbspBranch}`,
        headOid,
      });
    });

    it("returns unborn union variant on 0-commit repo and survives refs/heads/<branch>/ dir collision", async () => {
      const repoDir = join(tempDir, "unborn-repo");
      mkdirSync(repoDir, { recursive: true });
      git(repoDir, "init", "-b", "feat");
      const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "detached dirs");

      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "unborn",
        branch: "feat",
        ref: "refs/heads/feat",
        headOid: null,
      });
      expect(readGitCliHead(repoDir)).toEqual({ kind: "unborn", branch: "feat", oid: null });

      // Directory collision: `refs/heads/feat/` exists beside unborn `feat`
      mkdirSync(join(dirs.commonDir, "refs", "heads", "feat"), { recursive: true });
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "unborn",
        branch: "feat",
        ref: "refs/heads/feat",
        headOid: null,
      });
    });

    it("resolves ambiguous branch + tag with 0 git spawns", async () => {
      const repoDir = join(tempDir, "ambiguous-repo");
      initCommitRepo(repoDir, "main");
      git(repoDir, "checkout", "-b", "v1");
      git(repoDir, "tag", "v1");
      writeFileSync(join(repoDir, "more.txt"), "more\n");
      git(repoDir, "add", "more.txt");
      git(repoDir, "commit", "-m", "branch ahead of tag");
      const branchOid = git(repoDir, "rev-parse", "refs/heads/v1").trim();

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "ambiguous dirs",
      );

      startGitCommandMetrics();
      const head = await reader.readHead(repoDir, dirs, { runGit: runGitCommand });
      const metrics = stopGitCommandMetrics();

      expect(head).toEqual({
        kind: "branch",
        branch: "v1",
        ref: "refs/heads/v1",
        headOid: branchOid,
      });
      expect(metrics.commands).toHaveLength(0);
    });
  });

  describe.skipIf(!SUPPORTS_REFTABLE)("8. reftable backend (Git 2.45+)", () => {
    it("fails closed with reason 'reftable' and falls back to git CLI in readHead", async () => {
      const repoDir = join(tempDir, "reftable-repo");
      mkdirSync(repoDir, { recursive: true });
      git(repoDir, "init", "--ref-format=reftable", "-b", "main");
      git(repoDir, "config", "user.email", "test@test.com");
      git(repoDir, "config", "user.name", "Test");
      writeFileSync(join(repoDir, "README.md"), "reftable\n");
      git(repoDir, "add", ".");
      git(repoDir, "commit", "-m", "initial");
      const headOid = git(repoDir, "rev-parse", "HEAD").trim();

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "reftable dirs",
      );

      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "fallback",
        reason: "reftable",
      });
      expect(await readValidatedRefOid(dirs, "refs/heads/main")).toEqual({
        kind: "fallback",
        reason: "reftable",
      });

      const resolved = await reader.readHead(repoDir, dirs, { runGit: runGitCommand });
      expect(resolved).toEqual({
        kind: "branch",
        branch: "main",
        ref: "refs/heads/main",
        headOid,
      });
    });
  });

  describe("11. Security, fault injection, topology cache invalidation, and multi-instance isolation", () => {
    it("rejects path traversal and unsafe ref names with unsafe_ref", async () => {
      const repoDir = join(tempDir, "unsafe-ref-repo");
      initCommitRepo(repoDir, "main");
      const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "detached dirs");

      for (const badRef of [
        "refs/heads/../../../etc/passwd",
        "refs/heads/a\\b",
        "refs/heads/a:b",
        "refs/heads//main",
        "refs/heads/a\0b",
        "/etc/passwd",
      ]) {
        expect(await readValidatedRefOid(dirs, badRef)).toEqual({
          kind: "fallback",
          reason: "unsafe_ref",
        });
      }

      writeFileSync(join(dirs.gitDir, "HEAD"), "ref: refs/heads/../../../etc/passwd\n");
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "fallback",
        reason: "unsafe_ref",
      });
    });

    it.skipIf(!IS_POSIX)(
      "does not hang on direct POSIX FIFO or symlink-to-FIFO at HEAD (O_NONBLOCK)",
      async () => {
        const repoDir = join(tempDir, "fifo-repo");
        initCommitRepo(repoDir, "main");
        const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "detached dirs");

        const headPath = join(dirs.gitDir, "HEAD");
        unlinkSync(headPath);
        execFileSync("mkfifo", [headPath]);
        const directResult = await readValidatedHeadState(dirs);
        expect(directResult).toEqual({ kind: "fallback", reason: "unreadable" });

        // Symlink pointing to a FIFO
        const fifoPath = join(tempDir, "target.fifo");
        execFileSync("mkfifo", [fifoPath]);
        unlinkSync(headPath);
        symlinkSync(fifoPath, headPath);
        const linkResult = await readValidatedHeadState(dirs);
        expect(linkResult).toEqual({ kind: "fallback", reason: "symlink_ref" });
      },
      5_000,
    );

    it.skipIf(!IS_POSIX)(
      "detects symlinked HEAD (symlink_ref) and resolves accurately via readHead git CLI fallback",
      async () => {
        const repoDir = join(tempDir, "symlink-head-repo");
        const { headOid } = initCommitRepo(repoDir, "main");
        const reader = createGitMetadataReader();
        const dirs = requireDefined(
          await reader.readTopology(repoDir, { runGit: runGitCommand }),
          "symlink head dirs",
        );

        const headPath = join(dirs.gitDir, "HEAD");
        unlinkSync(headPath);
        symlinkSync("refs/heads/main", headPath);

        expect(await readValidatedHeadState(dirs)).toEqual({
          kind: "fallback",
          reason: "symlink_ref",
        });
        expect(await reader.readHead(repoDir, dirs, { runGit: runGitCommand })).toEqual({
          kind: "branch",
          branch: "main",
          ref: "refs/heads/main",
          headOid,
        });
      },
    );

    it("follows <= 5 chained symrefs and returns symref_depth for >5 hops or cycles", async () => {
      const repoDir = join(tempDir, "symref-chain-repo");
      const { headOid } = initCommitRepo(repoDir, "main");
      const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "detached dirs");

      // 5 hops: HEAD -> h1 -> h2 -> h3 -> h4 -> main (valid: 5 hops)
      writeFileSync(join(dirs.commonDir, "refs", "heads", "h4"), "ref: refs/heads/main\n");
      writeFileSync(join(dirs.commonDir, "refs", "heads", "h3"), "ref: refs/heads/h4\n");
      writeFileSync(join(dirs.commonDir, "refs", "heads", "h2"), "ref: refs/heads/h3\n");
      writeFileSync(join(dirs.commonDir, "refs", "heads", "h1"), "ref: refs/heads/h2\n");
      writeFileSync(join(dirs.gitDir, "HEAD"), "ref: refs/heads/h1\n");
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "branch",
        branch: "main",
        ref: "refs/heads/main",
        headOid,
      });

      // 6 hops: HEAD -> h0 -> h1 -> h2 -> h3 -> h4 -> main -> symref_depth
      writeFileSync(join(dirs.commonDir, "refs", "heads", "h0"), "ref: refs/heads/h1\n");
      writeFileSync(join(dirs.gitDir, "HEAD"), "ref: refs/heads/h0\n");
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "fallback",
        reason: "symref_depth",
      });

      // Cycle: HEAD -> cycA -> cycB -> cycA -> symref_depth
      writeFileSync(join(dirs.commonDir, "refs", "heads", "cycA"), "ref: refs/heads/cycB\n");
      writeFileSync(join(dirs.commonDir, "refs", "heads", "cycB"), "ref: refs/heads/cycA\n");
      writeFileSync(join(dirs.gitDir, "HEAD"), "ref: refs/heads/cycA\n");
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "fallback",
        reason: "symref_depth",
      });
    });

    it.skipIf(!IS_POSIX || IS_ROOT_USER)(
      "treats EACCES on HEAD or packed-refs as unreadable (never unborn or missing)",
      async () => {
        const repoDir = join(tempDir, "eacces-repo");
        initCommitRepo(repoDir, "main");
        const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "detached dirs");

        const headPath = join(dirs.gitDir, "HEAD");
        chmodSync(headPath, 0o000);
        chmodRestores.push(makeUnreadableRestorer(headPath));
        expect(await readValidatedHeadState(dirs)).toEqual({
          kind: "fallback",
          reason: "unreadable",
        });
        chmodSync(headPath, 0o644);

        git(repoDir, "pack-refs", "--all");
        const packedPath = join(dirs.commonDir, "packed-refs");
        chmodSync(packedPath, 0o000);
        chmodRestores.push(makeUnreadableRestorer(packedPath));
        expect(await readValidatedHeadState(dirs)).toEqual({
          kind: "fallback",
          reason: "unreadable",
        });
      },
    );

    it("fails closed with relocating_env when GIT_DIR is set", async () => {
      const repoDir = join(tempDir, "relocating-env-repo");
      initCommitRepo(repoDir, "main");
      const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "detached dirs");

      expect(await readValidatedHeadState(dirs, { env: { GIT_DIR: "/other/.git" } })).toEqual({
        kind: "fallback",
        reason: "relocating_env",
      });
    });

    it("respects safe.directory on cold readTopology and invalidates immediately when GIT_CONFIG_GLOBAL changes", async () => {
      const repoDir = join(tempDir, "safe-dir-repo");
      initCommitRepo(repoDir, "main");
      const globalConfigPath = join(tempDir, "global.gitconfig");
      writeFileSync(globalConfigPath, "");

      const testEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
        GIT_CONFIG_GLOBAL: globalConfigPath,
        GIT_CONFIG_NOSYSTEM: "1",
      };
      const runWithTestEnv: RunGitCommand = (args, opts) =>
        runGitCommand(args, {
          ...opts,
          envOverlay: {
            ...opts.envOverlay,
            GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
            GIT_CONFIG_GLOBAL: globalConfigPath,
            GIT_CONFIG_NOSYSTEM: "1",
          },
        });

      const reader = createGitMetadataReader({ env: testEnv });

      // Untrusted repo: cold readTopology must refuse it (returns null).
      expect(await reader.readTopology(repoDir, { runGit: runWithTestEnv })).toBeNull();

      // Add safe.directory to GIT_CONFIG_GLOBAL -> cold readTopology succeeds and caches.
      writeFileSync(globalConfigPath, `[safe]\n\tdirectory = ${repoDir.replaceAll("\\", "/")}\n`);
      startGitCommandMetrics();
      const first = await reader.readTopology(repoDir, { runGit: runWithTestEnv });
      const second = await reader.readTopology(repoDir, { runGit: runWithTestEnv });
      const warmMetrics = stopGitCommandMetrics();

      expect(first).not.toBeNull();
      expect(second).toEqual(first);
      expect(countRevParseCommands(warmMetrics)).toBe(1);

      // Remove safe.directory immediately (<50ms later, inside 2s racy window) -> cache invalidates immediately!
      writeFileSync(globalConfigPath, "");
      const afterRevoke = await reader.readTopology(repoDir, { runGit: runWithTestEnv });
      expect(afterRevoke).toBeNull();

      // [include] inside GIT_CONFIG_GLOBAL: editing the included file also invalidates immediately!
      const includedConfigPath = join(tempDir, "included-safe.gitconfig");
      writeFileSync(includedConfigPath, `[safe]\n\tdirectory = ${repoDir.replaceAll("\\", "/")}\n`);
      writeFileSync(
        globalConfigPath,
        `[include]\n\tpath = ${includedConfigPath.replaceAll("\\", "/")}\n`,
      );
      const viaInclude = await reader.readTopology(repoDir, { runGit: runWithTestEnv });
      expectSamePath(viaInclude?.worktreeRoot, repoDir);

      writeFileSync(includedConfigPath, "");
      const afterIncludeRevoke = await reader.readTopology(repoDir, { runGit: runWithTestEnv });
      expect(afterIncludeRevoke).toBeNull();
    });

    it("coalesces concurrent cold readTopology calls to 1 rev-parse spawn and resolves per-worktree refs from gitDir", async () => {
      const repoDir = join(tempDir, "single-flight-repo");
      const { headOid } = initCommitRepo(repoDir, "main");
      const wtDir = join(tempDir, "single-flight-wt");
      git(repoDir, "worktree", "add", "-b", "wt-feat", wtDir);

      const reader = createGitMetadataReader();
      startGitCommandMetrics();
      const results = await Promise.all([
        reader.readTopology(wtDir, { runGit: runGitCommand }),
        reader.readTopology(wtDir, { runGit: runGitCommand }),
        reader.readTopology(wtDir, { runGit: runGitCommand }),
        reader.readTopology(wtDir, { runGit: runGitCommand }),
      ]);
      const metrics = stopGitCommandMetrics();
      expect(countRevParseCommands(metrics)).toBe(1);
      for (const res of results) {
        expect(res).toEqual(results[0]);
      }

      // Per-worktree ref (`refs/worktree/custom`) lives in gitDir, not commonDir.
      const dirs = requireDefined(results[0], "single-flight dirs");
      mkdirSync(join(dirs.gitDir, "refs", "worktree"), { recursive: true });
      writeFileSync(join(dirs.gitDir, "refs", "worktree", "custom"), `${headOid}\n`);
      expect(await readValidatedRefOid(dirs, "refs/worktree/custom")).toEqual({
        kind: "oid",
        oid: headOid,
      });
    });

    it.skipIf(!IS_POSIX)(
      "resolves relative gitdir: through a symlinked worktree root via realpath fallback",
      async () => {
        const repoDir = join(tempDir, "symwt-main");
        initCommitRepo(repoDir, "main");
        const nestedParent = join(tempDir, "deep", "container");
        mkdirSync(nestedParent, { recursive: true });
        const wtDir = join(nestedParent, "wt-rel");
        git(repoDir, "worktree", "add", "-b", "rel-branch", wtDir);

        const actualDirs = requireDefined(
          await resolveGitDirsFromWorktreeRoot(wtDir),
          "actualDirs",
        );
        const relPointer = relative(wtDir, actualDirs.gitDir);
        writeFileSync(join(wtDir, ".git"), `gitdir: ${relPointer}\n`);

        const linkToWt = join(tempDir, "wt-link");
        symlinkSync(wtDir, linkToWt);

        const resolvedFromLink = await resolveGitDirsFromWorktreeRoot(linkToWt);
        expect(resolvedFromLink).toEqual(actualDirs);
      },
    );

    it("invalidates cached topology immediately when a nested .git is created in an intervening parent directory", async () => {
      const outerRepo = join(tempDir, "outer-repo");
      initCommitRepo(outerRepo, "main");
      const middleDir = join(outerRepo, "packages");
      const leafDir = join(middleDir, "app");
      mkdirSync(leafDir, { recursive: true });

      const reader = createGitMetadataReader();

      startGitCommandMetrics();
      const first = await reader.readTopology(leafDir, { runGit: runGitCommand });
      const cached = await reader.readTopology(leafDir, { runGit: runGitCommand });
      const warmMetrics = stopGitCommandMetrics();
      expectSamePath(first?.worktreeRoot, outerRepo);
      expect(cached).toEqual(first);
      expect(countRevParseCommands(warmMetrics)).toBe(1);

      // Initialize a nested bare repo in an intervening directory -> invalidates cached topology.
      const bareMiddle = join(outerRepo, "bare-mid");
      const bareLeaf = join(bareMiddle, "sub");
      mkdirSync(bareLeaf, { recursive: true });
      const beforeBare = await reader.readTopology(bareLeaf, { runGit: runGitCommand });
      expectSamePath(beforeBare?.worktreeRoot, outerRepo);
      git(bareMiddle, "init", "--bare");
      const afterBare = await reader.readTopology(bareLeaf, { runGit: runGitCommand });
      expect(afterBare).toBeNull();

      // Initialize a nested git repo in the intervening `packages/` directory.
      initCommitRepo(middleDir, "nested");
      const afterNested = await reader.readTopology(leafDir, { runGit: runGitCommand });
      expectSamePath(afterNested?.worktreeRoot, middleDir);
    });

    it("enforces managed workspace ceiling and keeps multiple reader instances completely isolated", async () => {
      const outerRepo = join(tempDir, "outer-managed");
      initCommitRepo(outerRepo, "main");
      const paseoHomeA = join(outerRepo, ".paseo-a");
      const paseoHomeB = join(outerRepo, ".paseo-b");
      const managedWsA = join(paseoHomeA, "workspaces", "wks_aaaaaaaaaaaaaaaa");
      const repoB = join(tempDir, "repo-b");
      mkdirSync(managedWsA, { recursive: true });
      initCommitRepo(repoB, "main");

      const readerA = createGitMetadataReader({ paseoHome: paseoHomeA });
      const readerB = createGitMetadataReader({ paseoHome: paseoHomeB });

      // Managed workspace under outerRepo must not discover outerRepo.
      expect(await readerA.readTopology(managedWsA, { runGit: runGitCommand })).toBeNull();

      // readerB caches repoB; clearing readerA must NOT evict readerB's cache.
      const b1 = await readerB.readTopology(repoB, { runGit: runGitCommand });
      expectSamePath(b1?.worktreeRoot, repoB);
      readerA.clear();

      startGitCommandMetrics();
      const b2 = await readerB.readTopology(repoB, { runGit: runGitCommand });
      const metrics = stopGitCommandMetrics();
      expect(b2).toEqual(b1);
      expect(metrics.commands).toHaveLength(0);

      // Invalidate repoB on readerB -> forces fresh rev-parse.
      readerB.invalidateWorktree(repoB);
      startGitCommandMetrics();
      const b3 = await readerB.readTopology(repoB, { runGit: runGitCommand });
      const postInvalidateMetrics = stopGitCommandMetrics();
      expect(b3).toEqual(b1);
      expect(countRevParseCommands(postInvalidateMetrics)).toBe(1);
    });

    it("preserves dangling gitdir target path for reconciliation and refuses caching when invalidated mid-discovery", async () => {
      const repoDir = join(tempDir, "dangling-main");
      initCommitRepo(repoDir, "main");
      const linkedDir = join(tempDir, "dangling-linked");
      git(repoDir, "worktree", "add", "-b", "dangling-feat", linkedDir);

      // Rename main `.git` away: resolveGitDirsFromWorktreeRoot still preserves the dangling path
      // pointing under `repoDir/.git` while readValidatedHeadState fails closed.
      renameSync(join(repoDir, ".git"), join(repoDir, ".git-backup"));
      const danglingDirs = requireDefined(
        await resolveGitDirsFromWorktreeRoot(linkedDir),
        "danglingDirs",
      );
      expect(danglingDirs.gitDir.replaceAll("\\", "/")).toContain(
        `${repoDir.replaceAll("\\", "/")}/.git/worktrees`,
      );
      expect(await readValidatedHeadState(danglingDirs)).toEqual({
        kind: "fallback",
        reason: "invalid_format",
      });
      renameSync(join(repoDir, ".git-backup"), join(repoDir, ".git"));

      // Invalidation mid-cold-discovery prevents stale topology from being cached.
      const reader = createGitMetadataReader();
      let invalidatedMidFlight = false;
      const interceptRunGit: RunGitCommand = async (args, opts) => {
        const result = await runGitCommand(args, opts);
        if (!invalidatedMidFlight) {
          invalidatedMidFlight = true;
          reader.invalidateWorktree(repoDir);
        }
        return result;
      };
      const first = await reader.readTopology(repoDir, { runGit: interceptRunGit });
      expectSamePath(first?.worktreeRoot, repoDir);

      // Because invalidateWorktree fired during cold discovery, the next read must NOT hit cache.
      startGitCommandMetrics();
      const second = await reader.readTopology(repoDir, { runGit: runGitCommand });
      const secondMetrics = stopGitCommandMetrics();
      expect(second).toEqual(first);
      expect(countRevParseCommands(secondMetrics)).toBe(1);

      // Marking the repo bare or removing HEAD invalidates the cached topology immediately.
      git(repoDir, "config", "core.bare", "true");
      expect(await reader.readTopology(repoDir, { runGit: runGitCommand })).toBeNull();
      git(repoDir, "config", "core.bare", "false");
      expectSamePath(
        (await reader.readTopology(repoDir, { runGit: runGitCommand }))?.worktreeRoot,
        repoDir,
      );
      unlinkSync(join(repoDir, ".git", "HEAD"));
      expect(await reader.readTopology(repoDir, { runGit: runGitCommand })).toBeNull();
    });

    it("rejects gitfile pointing to a regular file and disables topology caching when GIT_CONFIG_COUNT is set", async () => {
      const repoDir = join(tempDir, "config-count-repo");
      initCommitRepo(repoDir, "main");

      // A `.git` file pointing at a regular file (not a directory or missing target) is rejected.
      const fakeCheckout = join(tempDir, "fake-file-target");
      const regularTarget = join(tempDir, "not-a-dir.txt");
      mkdirSync(fakeCheckout, { recursive: true });
      writeFileSync(regularTarget, "plain text\n");
      writeFileSync(join(fakeCheckout, ".git"), `gitdir: ${regularTarget}\n`);
      expect(await resolveGitDirsFromWorktreeRoot(fakeCheckout)).toBeNull();

      // Explicit GIT_CONFIG_COUNT disables topology caching cleanly without breaking discovery.
      const uncachedReader = createGitMetadataReader({
        env: { ...process.env, GIT_CONFIG_COUNT: "1" },
      });
      startGitCommandMetrics();
      const first = await uncachedReader.readTopology(repoDir, { runGit: runGitCommand });
      const second = await uncachedReader.readTopology(repoDir, { runGit: runGitCommand });
      const metrics = stopGitCommandMetrics();
      expectSamePath(first?.worktreeRoot, repoDir);
      expect(second).toEqual(first);
      expect(countRevParseCommands(metrics)).toBe(2);
    });
  });
});
