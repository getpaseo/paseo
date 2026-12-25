import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGitFixture } from "../test-utils/git-fixture.js";
import { createTempDirSync, removeTempDir, removeTempDirSync } from "../test-utils/temp-dir.js";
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
  readRepoRefsSnapshot,
  readValidatedHeadState,
  readValidatedRefOid,
  resolveGitCommonDir,
  resolveGitDirsFromAncestors,
  resolveGitDirsFromWorktreeRoot,
} from "./index.js";
import { createConfigSigner } from "./internal/config-signature.js";
import { RACY_WRITE_MARGIN_MS } from "./internal/file-stamp.js";
import { createGlobalConfigSigner } from "./internal/global-config-signature.js";
import { createRefsSigner } from "./internal/refs-signature.js";

function requireDefined<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function expectSamePath(actual: string | null | undefined, expected: string): void {
  expect(actual ? areEquivalentPaths(actual, expected) : false).toBe(true);
}

function countCommands(
  metrics: ReturnType<typeof stopGitCommandMetrics>,
  subcommand: string,
): number {
  return metrics.commands.filter((command) => command.args[0] === subcommand).length;
}

function countRevParseCommands(metrics: ReturnType<typeof stopGitCommandMetrics>): number {
  return countCommands(metrics, "rev-parse");
}

function toGitConfigPosixPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

async function readTopologiesOrThrow(
  reader: ReturnType<typeof createGitMetadataReader>,
  paths: readonly string[],
) {
  const results = [];
  for (const dirPath of paths) {
    results.push(
      requireDefined(
        await reader.readTopology(dirPath, { runGit: runGitCommand }),
        `topology:${dirPath}`,
      ),
    );
  }
  return results;
}

function buildBulkBranchUpdates(count: number, headOid: string): string {
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) {
    lines.push(`create refs/heads/bulk-${String(i).padStart(3, "0")} ${headOid}`);
  }
  return `${lines.join("\n")}\n`;
}

function createOverlayGitEnv(envOverlay: NodeJS.ProcessEnv): {
  readonly env: NodeJS.ProcessEnv;
  readonly runGit: RunGitCommand;
} {
  const env: NodeJS.ProcessEnv = { ...process.env, ...envOverlay };
  const runGit: RunGitCommand = (args, runOptions) =>
    runGitCommand(args, {
      ...runOptions,
      envOverlay: {
        ...runOptions?.envOverlay,
        ...envOverlay,
      },
    });
  return { env, runGit };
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

async function initCommitRepo(dir: string, branch = "main"): Promise<{ headOid: string }> {
  const { headOid } = await createGitFixture({ dir, branch });
  return { headOid };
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
    tempDir = createTempDirSync("paseo-git-metadata-parity-", { cleanup: "manual" });
    restoreAmbientGitEnv = isolateTestGitEnv();
  });

  afterEach(async () => {
    stopGitCommandMetrics();
    for (const restore of chmodRestores.splice(0).toReversed()) {
      restore();
    }
    restoreAmbientGitEnv?.();
    restoreAmbientGitEnv = null;
    await removeTempDir(tempDir);
  });

  describe("1. Standard checkout (loose, packed, shadowed, peeled tags, CRLF)", () => {
    it("matches git CLI for loose, packed, shadowed, peeled-tag, and CRLF refs", async () => {
      const repoDir = join(tempDir, "standard");
      const { headOid: firstOid } = await initCommitRepo(repoDir, "main");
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
      await initCommitRepo(repoDir, "main");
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
          const { headOid } = await initCommitRepo(baseDir, "main");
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
      const { headOid } = await initCommitRepo(seedDir, "main");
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
      const { headOid: subOid } = await initCommitRepo(subOrigin, "main");
      const parentRepo = join(tempDir, "parent-repo");
      await initCommitRepo(parentRepo, "main");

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
      const { headOid } = await initCommitRepo(repoDir, "main");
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
      removeTempDirSync(join(dirs.gitDir, "rebase-merge"));

      // `git am` / apply rebase (`rebase-apply/head-name`)
      mkdirSync(join(dirs.gitDir, "rebase-apply"), { recursive: true });
      writeFileSync(join(dirs.gitDir, "rebase-apply", "head-name"), "refs/heads/apply-branch\r\n");
      expect(await readValidatedHeadState(dirs)).toEqual({
        kind: "detached",
        headOid,
        rebaseBranch: "apply-branch",
      });
      removeTempDirSync(join(dirs.gitDir, "rebase-apply"));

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
      await initCommitRepo(repoDir, "main");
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
      await initCommitRepo(repoDir, "main");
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
        await initCommitRepo(repoDir, "main");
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
        const { headOid } = await initCommitRepo(repoDir, "main");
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
      const { headOid } = await initCommitRepo(repoDir, "main");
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
        await initCommitRepo(repoDir, "main");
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
      await initCommitRepo(repoDir, "main");
      const dirs = requireDefined(await resolveGitDirsFromWorktreeRoot(repoDir), "detached dirs");

      expect(await readValidatedHeadState(dirs, { env: { GIT_DIR: "/other/.git" } })).toEqual({
        kind: "fallback",
        reason: "relocating_env",
      });
    });

    it("respects safe.directory on cold readTopology and invalidates immediately when GIT_CONFIG_GLOBAL changes", async () => {
      const repoDir = join(tempDir, "safe-dir-repo");
      await initCommitRepo(repoDir, "main");
      const globalConfigPath = join(tempDir, "global.gitconfig");
      writeFileSync(globalConfigPath, "");

      const { env: testEnv, runGit: runWithTestEnv } = createOverlayGitEnv({
        GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
        GIT_CONFIG_GLOBAL: globalConfigPath,
        GIT_CONFIG_NOSYSTEM: "1",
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
      const { headOid } = await initCommitRepo(repoDir, "main");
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
        await initCommitRepo(repoDir, "main");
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
      await initCommitRepo(outerRepo, "main");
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
      await initCommitRepo(middleDir, "nested");
      const afterNested = await reader.readTopology(leafDir, { runGit: runGitCommand });
      expectSamePath(afterNested?.worktreeRoot, middleDir);
    });

    it("enforces managed workspace ceiling and keeps multiple reader instances completely isolated", async () => {
      const outerRepo = join(tempDir, "outer-managed");
      await initCommitRepo(outerRepo, "main");
      const paseoHomeA = join(outerRepo, ".paseo-a");
      const paseoHomeB = join(outerRepo, ".paseo-b");
      const managedWsA = join(paseoHomeA, "workspaces", "wks_aaaaaaaaaaaaaaaa");
      const repoB = join(tempDir, "repo-b");
      mkdirSync(managedWsA, { recursive: true });
      await initCommitRepo(repoB, "main");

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
      await initCommitRepo(repoDir, "main");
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
      await initCommitRepo(repoDir, "main");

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

  describe("13. Shared GitConfigSnapshot & RepoRefsSnapshot memoization (Phase 3)", () => {
    it("shares config and refs across 5 linked worktrees with 1 git config, 1 git for-each-ref, and 0 git remote spawns", async () => {
      const remoteDir = join(tempDir, "shared-remote.git");
      const mainRepo = join(tempDir, "shared-main");
      mkdirSync(remoteDir, { recursive: true });
      git(remoteDir, "init", "--bare", "-b", "main");
      await initCommitRepo(mainRepo, "main");
      git(mainRepo, "remote", "add", "origin", remoteDir);
      git(mainRepo, "push", "-u", "origin", "main");
      git(mainRepo, "config", "paseo.sharedMarker", "initial-value");

      const worktreePaths: string[] = [];
      for (let index = 1; index <= 5; index += 1) {
        const wtPath = join(tempDir, `shared-wt-${index}`);
        git(mainRepo, "worktree", "add", "-b", `feature/wt-${index}`, wtPath, "main");
        worktreePaths.push(wtPath);
      }

      const reader = createGitMetadataReader();
      const dirsList = await readTopologiesOrThrow(reader, worktreePaths);

      // Concurrent cold read across all 5 linked worktrees: exactly 1 config + 1 for-each-ref + 0 remote.
      startGitCommandMetrics();
      const configPromises = [];
      for (let i = 0; i < worktreePaths.length; i += 1) {
        configPromises.push(
          reader.readConfig(worktreePaths[i]!, dirsList[i]!, { runGit: runGitCommand }),
        );
      }
      const configs = await Promise.all(configPromises);
      const refsPromises = [];
      for (let i = 0; i < worktreePaths.length; i += 1) {
        refsPromises.push(
          reader.readRefsSnapshot(worktreePaths[i]!, dirsList[i]!, {
            runGit: runGitCommand,
            config: configs[i],
          }),
        );
      }
      const refsSnapshots = await Promise.all(refsPromises);
      const concurrentMetrics = stopGitCommandMetrics();

      expect(countCommands(concurrentMetrics, "config")).toBe(1);
      expect(countCommands(concurrentMetrics, "for-each-ref")).toBe(1);
      expect(countCommands(concurrentMetrics, "remote")).toBe(0);

      for (let i = 0; i < worktreePaths.length; i += 1) {
        expect(configs[i]?.get("paseo.sharedMarker")).toBe("initial-value");
        expect(configs[i]?.get("remote.origin.url")).toBe(remoteDir);
        expect(configs[i]?.getRemotes()).toEqual(["origin"]);
        expect(refsSnapshots[i]?.refs.has("refs/heads/main")).toBe(true);
        expect(refsSnapshots[i]?.refs.has(`refs/heads/feature/wt-${i + 1}`)).toBe(true);
        expect(refsSnapshots[i]?.refs.has("refs/remotes/origin/main")).toBe(true);
        expect(refsSnapshots[i]?.remotes).toEqual(["origin"]);
        expect(refsSnapshots[i]?.upstreams.get("refs/heads/main")).toBe("refs/remotes/origin/main");
      }

      // Warm sequential reads across all 5 worktrees spawn 0 git commands.
      startGitCommandMetrics();
      for (let i = 0; i < worktreePaths.length; i += 1) {
        const cfg = await reader.readConfig(worktreePaths[i]!, dirsList[i]!, {
          runGit: runGitCommand,
        });
        const refs = await reader.readRefsSnapshot(worktreePaths[i]!, dirsList[i]!, {
          runGit: runGitCommand,
          config: cfg,
        });
        expect(cfg?.get("paseo.sharedMarker")).toBe("initial-value");
        expect(refs?.refs.has("refs/heads/feature/wt-5")).toBe(true);
      }
      const warmMetrics = stopGitCommandMetrics();
      expect(warmMetrics.commands).toHaveLength(0);
    });

    it("invalidates on [include] edits, isolates [includeIf gitdir/onbranch] per worktree, and invalidates on branch switch", async () => {
      const repoDir = join(tempDir, "include-main");
      await initCommitRepo(repoDir, "main");
      const wtMatch = join(tempDir, "include-wt-match");
      const wtOther = join(tempDir, "include-wt-other");
      git(repoDir, "worktree", "add", "-b", "branch-a", wtMatch, "main");
      git(repoDir, "worktree", "add", "-b", "branch-b", wtOther, "main");

      // 1. Plain [include] edit invalidates shared config cache immediately.
      const sharedInclude = join(tempDir, "shared-include.conf");
      writeFileSync(sharedInclude, "[paseo]\n\tinc = v1\n");
      const repoConfigPath = join(repoDir, ".git", "config");
      const baseConfig = readFileSync(repoConfigPath, "utf8");
      writeFileSync(
        repoConfigPath,
        `${baseConfig}\n[include]\n\tpath = ${toGitConfigPosixPath(sharedInclude)}\n`,
      );

      const reader = createGitMetadataReader();
      const dirsMatch = requireDefined(
        await reader.readTopology(wtMatch, { runGit: runGitCommand }),
        "dirsMatch",
      );
      const dirsOther = requireDefined(
        await reader.readTopology(wtOther, { runGit: runGitCommand }),
        "dirsOther",
      );

      expect(
        (await reader.readConfig(wtMatch, dirsMatch, { runGit: runGitCommand }))?.get("paseo.inc"),
      ).toBe("v1");
      writeFileSync(sharedInclude, "[paseo]\n\tinc = v2\n");
      expect(
        (await reader.readConfig(wtOther, dirsOther, { runGit: runGitCommand }))?.get("paseo.inc"),
      ).toBe("v2");

      // 2. [includeIf "gitdir:..."] opts out of cross-worktree sharing (Git matches `gitdir:` against the worktree's gitDir).
      const gitdirConf = join(tempDir, "gitdir-only.conf");
      writeFileSync(gitdirConf, "[paseo]\n\tgitdirOnly = matched\n");
      const matchPrefix = toGitConfigPosixPath(dirsMatch.gitDir);
      writeFileSync(
        repoConfigPath,
        `${baseConfig}\n[includeIf "gitdir:${matchPrefix}"]\n\tpath = ${toGitConfigPosixPath(gitdirConf)}\n`,
      );

      const matchCfg = await reader.readConfig(wtMatch, dirsMatch, { runGit: runGitCommand });
      const otherCfg = await reader.readConfig(wtOther, dirsOther, { runGit: runGitCommand });
      expect(matchCfg?.get("paseo.gitdirOnly")).toBe("matched");
      expect(otherCfg?.get("paseo.gitdirOnly")).toBeNull();

      // Warm per-worktree cache hits without spawning git.
      startGitCommandMetrics();
      expect(
        (await reader.readConfig(wtMatch, dirsMatch, { runGit: runGitCommand }))?.get(
          "paseo.gitdirOnly",
        ),
      ).toBe("matched");
      expect(
        (await reader.readConfig(wtOther, dirsOther, { runGit: runGitCommand }))?.get(
          "paseo.gitdirOnly",
        ),
      ).toBeNull();
      expect(stopGitCommandMetrics().commands).toHaveLength(0);

      // 3. [includeIf "onbranch:..."] opts out of cross-worktree sharing and invalidates on branch switch.
      const onBranchConf = join(tempDir, "onbranch-a.conf");
      writeFileSync(onBranchConf, "[paseo]\n\tbranchOnly = on-branch-a\n");
      writeFileSync(
        repoConfigPath,
        `${baseConfig}\n[includeIf "onbranch:branch-a"]\n\tpath = ${toGitConfigPosixPath(onBranchConf)}\n`,
      );

      const onA = await reader.readConfig(wtMatch, dirsMatch, { runGit: runGitCommand });
      const onB = await reader.readConfig(wtOther, dirsOther, { runGit: runGitCommand });
      expect(onA?.get("paseo.branchOnly")).toBe("on-branch-a");
      expect(onB?.get("paseo.branchOnly")).toBeNull();

      // Switch wtMatch off `branch-a` -> immediately invalidates cached worktree config.
      git(wtMatch, "checkout", "-b", "branch-c");
      const afterSwitch = await reader.readConfig(wtMatch, dirsMatch, { runGit: runGitCommand });
      expect(afterSwitch?.get("paseo.branchOnly")).toBeNull();
    });

    it("isolates extensions.worktreeConfig + config.worktree per worktree while sharing clean siblings", async () => {
      const repoDir = join(tempDir, "wtcfg-main");
      await initCommitRepo(repoDir, "main");
      const wt1 = join(tempDir, "wtcfg-1");
      const wt2 = join(tempDir, "wtcfg-2");
      const wt3 = join(tempDir, "wtcfg-3");
      git(repoDir, "worktree", "add", "-b", "w1", wt1, "main");
      git(repoDir, "worktree", "add", "-b", "w2", wt2, "main");
      git(repoDir, "worktree", "add", "-b", "w3", wt3, "main");

      git(repoDir, "config", "extensions.worktreeConfig", "true");
      git(wt1, "config", "--worktree", "paseo.wtKey", "from-wt1");

      const reader = createGitMetadataReader();
      const [d1, d2, d3] = await readTopologiesOrThrow(reader, [wt1, wt2, wt3]);

      const cfg1 = await reader.readConfig(wt1, d1, { runGit: runGitCommand });
      expect(cfg1?.get("paseo.wtKey")).toBe("from-wt1");

      // wt2 and wt3 have no config.worktree -> they must NOT inherit wt1's worktree config,
      // and wt3 should reuse wt2's shared commonDir config with 0 spawns.
      startGitCommandMetrics();
      const cfg2 = await reader.readConfig(wt2, d2, { runGit: runGitCommand });
      const cfg3 = await reader.readConfig(wt3, d3, { runGit: runGitCommand });
      const metrics = stopGitCommandMetrics();
      expect(cfg2?.get("paseo.wtKey")).toBeNull();
      expect(cfg3?.get("paseo.wtKey")).toBeNull();
      expect(countCommands(metrics, "config")).toBe(1);

      // Adding config.worktree to wt2 immediately opts wt2 out of the shared cache.
      git(wt2, "config", "--worktree", "paseo.wtKey", "from-wt2");
      const cfg2After = await reader.readConfig(wt2, d2, { runGit: runGitCommand });
      expect(cfg2After?.get("paseo.wtKey")).toBe("from-wt2");
      expect(
        (await reader.readConfig(wt3, d3, { runGit: runGitCommand }))?.get("paseo.wtKey"),
      ).toBeNull();
    });

    it("invalidates on GIT_CONFIG_GLOBAL edits and disables caching for relative GIT_CONFIG_GLOBAL, GIT_CONFIG_PARAMETERS, and non-file origins", async () => {
      const repoDir = join(tempDir, "global-env-repo");
      await initCommitRepo(repoDir, "main");

      const globalCfgPath = join(tempDir, "custom-global.gitconfig");
      writeFileSync(globalCfgPath, "[paseo]\n\tglobalKey = initial\n");

      const { env: envWithGlobal, runGit: runWithGlobalEnv } = createOverlayGitEnv({
        GIT_CONFIG_GLOBAL: globalCfgPath,
        GIT_CONFIG_NOSYSTEM: "1",
      });

      const reader = createGitMetadataReader({ env: envWithGlobal });
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runWithGlobalEnv }),
        "dirs",
      );

      expect(
        (await reader.readConfig(repoDir, dirs, { runGit: runWithGlobalEnv }))?.get(
          "paseo.globalKey",
        ),
      ).toBe("initial");

      // Edit global config -> cache invalidates immediately.
      writeFileSync(globalCfgPath, "[paseo]\n\tglobalKey = updated\n");
      expect(
        (await reader.readConfig(repoDir, dirs, { runGit: runWithGlobalEnv }))?.get(
          "paseo.globalKey",
        ),
      ).toBe("updated");

      // Relative GIT_CONFIG_GLOBAL disables caching cleanly.
      const relReader = createGitMetadataReader({
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "./relative.gitconfig",
          GIT_CONFIG_NOSYSTEM: "1",
        },
      });
      startGitCommandMetrics();
      await relReader.readConfig(repoDir, dirs, { runGit: runGitCommand });
      await relReader.readConfig(repoDir, dirs, { runGit: runGitCommand });
      expect(countCommands(stopGitCommandMetrics(), "config")).toBe(2);

      // GIT_CONFIG_PARAMETERS disables caching cleanly.
      const paramsReader = createGitMetadataReader({
        env: {
          ...process.env,
          GIT_CONFIG_PARAMETERS: "'paseo.paramKey=from-env'",
        },
      });
      startGitCommandMetrics();
      await paramsReader.readConfig(repoDir, dirs, { runGit: runGitCommand });
      await paramsReader.readConfig(repoDir, dirs, { runGit: runGitCommand });
      expect(countCommands(stopGitCommandMetrics(), "config")).toBe(2);

      // Non-file origin (`command line:` via `-c`) declines caching cleanly.
      const cliOverrideReader = createGitMetadataReader();
      let cliCount = 0;
      const runWithCliFlag: RunGitCommand = (args, opts) => {
        cliCount += 1;
        return runGitCommand(["-c", `paseo.cliVal=v${cliCount}`, ...args], opts);
      };
      const cli1 = await cliOverrideReader.readConfig(repoDir, dirs, { runGit: runWithCliFlag });
      const cli2 = await cliOverrideReader.readConfig(repoDir, dirs, { runGit: runWithCliFlag });
      expect(cli1?.get("paseo.cliVal")).toBe("v1");
      expect(cli2?.get("paseo.cliVal")).toBe("v2");
    });

    it("protects against racy writes (<50ms), mid-flight edits during git config / for-each-ref, and >64 KiB racy config files", async () => {
      const repoDir = join(tempDir, "racy-and-midflight-repo");
      await initCommitRepo(repoDir, "main");
      const repoConfigPath = join(repoDir, ".git", "config");
      const baseConfig = readFileSync(repoConfigPath, "utf8");

      let fakeNowMs = Date.now() + 100;
      const reader = createGitMetadataReader({ now: () => fakeNowMs });
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );

      // 1. Same-size racy rewrite with identical mtime inside 2s window invalidates config immediately.
      const racyTime = new Date(fakeNowMs - 20);
      writeFileSync(repoConfigPath, `${baseConfig}\n[paseo]\n\tracy = valA\n`);
      utimesSync(repoConfigPath, racyTime, racyTime);
      expect(
        (await reader.readConfig(repoDir, dirs, { runGit: runGitCommand }))?.get("paseo.racy"),
      ).toBe("valA");

      writeFileSync(repoConfigPath, `${baseConfig}\n[paseo]\n\tracy = valB\n`);
      utimesSync(repoConfigPath, racyTime, racyTime);
      expect(
        (await reader.readConfig(repoDir, dirs, { runGit: runGitCommand }))?.get("paseo.racy"),
      ).toBe("valB");

      // 2. Rapid loose-ref update (<50ms inside 2s window) invalidates readRefsSnapshot immediately.
      const refs1 = await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });
      const mainOid1 = refs1?.refOids.get("refs/heads/main");
      writeFileSync(join(repoDir, "rapid.txt"), "rapid-commit\n");
      git(repoDir, "add", "rapid.txt");
      git(repoDir, "commit", "-m", "rapid commit");
      const refs2 = await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });
      const mainOid2 = refs2?.refOids.get("refs/heads/main");
      expect(mainOid2).toBeDefined();
      expect(mainOid2).not.toBe(mainOid1);

      // 3. Mid-flight edit during async `git config` is rejected by bracketed stamp and never cached.
      reader.clear();
      let mutatedConfigMidFlight = false;
      const midFlightConfigGit: RunGitCommand = async (args, opts) => {
        const res = await runGitCommand(args, opts);
        if (!mutatedConfigMidFlight && args[0] === "config") {
          mutatedConfigMidFlight = true;
          writeFileSync(repoConfigPath, `${baseConfig}\n[paseo]\n\tracy = valC\n`);
        }
        return res;
      };
      const midCfg = await reader.readConfig(repoDir, dirs, { runGit: midFlightConfigGit });
      expect(midCfg?.get("paseo.racy")).toBe("valB");
      const afterMidCfg = await reader.readConfig(repoDir, dirs, { runGit: runGitCommand });
      expect(afterMidCfg?.get("paseo.racy")).toBe("valC");

      // 4. Mid-flight branch creation during async `git for-each-ref` is rejected and never cached.
      reader.clear();
      let mutatedRefsMidFlight = false;
      const midFlightRefsGit: RunGitCommand = async (args, opts) => {
        const res = await runGitCommand(args, opts);
        if (!mutatedRefsMidFlight && args[0] === "for-each-ref") {
          mutatedRefsMidFlight = true;
          git(repoDir, "branch", "created-mid-flight");
        }
        return res;
      };
      const midRefs = await reader.readRefsSnapshot(repoDir, dirs, { runGit: midFlightRefsGit });
      expect(midRefs?.refs.has("refs/heads/created-mid-flight")).toBe(false);
      const afterMidRefs = await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });
      expect(afterMidRefs?.refs.has("refs/heads/created-mid-flight")).toBe(true);

      // 5. >64 KiB racy config file declines caching during 2s window and caches once aged out.
      const bigPadding = `# ${"x".repeat(70 * 1024)}\n`;
      writeFileSync(repoConfigPath, `${baseConfig}\n${bigPadding}[paseo]\n\tbig = ok\n`);
      fakeNowMs = Date.now() + 100;
      const agedReader = createGitMetadataReader({ now: () => fakeNowMs });

      startGitCommandMetrics();
      expect(
        (await agedReader.readConfig(repoDir, dirs, { runGit: runGitCommand }))?.get("paseo.big"),
      ).toBe("ok");
      expect(
        (await agedReader.readConfig(repoDir, dirs, { runGit: runGitCommand }))?.get("paseo.big"),
      ).toBe("ok");
      expect(countCommands(stopGitCommandMetrics(), "config")).toBe(2);

      // Advance clock past the 2s racy window: first read caches, second read hits cache (0 spawns).
      fakeNowMs += 5_000;
      startGitCommandMetrics();
      expect(
        (await agedReader.readConfig(repoDir, dirs, { runGit: runGitCommand }))?.get("paseo.big"),
      ).toBe("ok");
      expect(
        (await agedReader.readConfig(repoDir, dirs, { runGit: runGitCommand }))?.get("paseo.big"),
      ).toBe("ok");
      expect(countCommands(stopGitCommandMetrics(), "config")).toBe(1);
    });

    it("degrades cleanly without stale cache when a repo exceeds 512 loose refs and validates via watcher epoch when watched", async () => {
      const repoDir = join(tempDir, "many-refs-repo");
      await initCommitRepo(repoDir, "main");
      const headOid = git(repoDir, "rev-parse", "HEAD").trim();
      const wtDir = join(tempDir, "many-refs-wt");
      git(repoDir, "worktree", "add", "-b", "wt-branch", wtDir, "main");

      // Create 520 loose branches cleanly via `git update-ref --stdin`.
      execFileSync("git", ["update-ref", "--stdin"], {
        cwd: repoDir,
        input: buildBulkBranchUpdates(520, headOid),
        encoding: "utf8",
      });

      // Every read scans the ref files before it looks for a `git for-each-ref` to join.
      // Wrap that scan to learn when the linked worktree's read has finished it.
      const getEnv = () => process.env;
      const globalConfigSigner = createGlobalConfigSigner({ getEnv, now: Date.now });
      const configSigner = createConfigSigner({ globalConfigSigner, getEnv, now: Date.now });
      const refsSigner = createRefsSigner({ configSigner, getEnv, now: Date.now });
      const linkedScanned = Promise.withResolvers<void>();
      const reader = createGitMetadataReader({
        refsSigner: {
          async computeSignature(dirs, signOptions) {
            const signature = await refsSigner.computeSignature(dirs, signOptions);
            if (areEquivalentPaths(dirs.worktreeRoot, wtDir)) {
              // The read joins or starts a run before its next I/O, so before this fires.
              setImmediate(linkedScanned.resolve);
            }
            return signature;
          },
        },
      });
      const mainDirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "mainDirs",
      );
      const wtDirs = requireDefined(
        await reader.readTopology(wtDir, { runGit: runGitCommand }),
        "wtDirs",
      );

      // Pre-warm config so we measure only for-each-ref behavior.
      const cfg = await reader.readConfig(repoDir, mainDirs, { runGit: runGitCommand });

      // A linked worktree's read that arrives while the main checkout's `git for-each-ref`
      // is in flight joins it. The main read's result is held until that has happened.
      const mainGitRan = Promise.withResolvers<void>();
      const holdUntilLinkedScanned: RunGitCommand = async (args, opts) => {
        const result = await runGitCommand(args, opts);
        mainGitRan.resolve();
        await linkedScanned.promise;
        return result;
      };
      startGitCommandMetrics();
      const mainRead = reader.readRefsSnapshot(repoDir, mainDirs, {
        runGit: holdUntilLinkedScanned,
        config: cfg,
      });
      // Also ends if the main read settles first, so a failed read cannot hang the test.
      await Promise.race([mainGitRan.promise, mainRead]);
      const linkedRead = reader.readRefsSnapshot(wtDir, wtDirs, {
        runGit: runGitCommand,
        config: cfg,
      });
      // A linked read that ends without signaling must not leave the main read held.
      const releaseMainRead = () => linkedScanned.resolve();
      linkedRead.then(releaseMainRead, releaseMainRead);
      const [r1, r2] = await Promise.all([mainRead, linkedRead]);
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(1);
      expect(r1?.refs.has("refs/heads/bulk-519")).toBe(true);
      expect(r2?.refs.has("refs/heads/bulk-519")).toBe(true);

      // Because >512 loose refs are unsignable when unwatched, creating another branch is never stale.
      git(repoDir, "branch", "bulk-520");
      startGitCommandMetrics();
      const r3 = await reader.readRefsSnapshot(repoDir, mainDirs, {
        runGit: runGitCommand,
        config: cfg,
      });
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(1);
      expect(r3?.refs.has("refs/heads/bulk-520")).toBe(true);

      // Watcher-epoch fast path: warm reads hit with 0 spawns and invalidate immediately on invalidateRepo.
      reader.setRepoWatchActive(mainDirs.commonDir, true, { isReftable: false });
      startGitCommandMetrics();
      const w1 = await reader.readRefsSnapshot(repoDir, mainDirs, {
        runGit: runGitCommand,
        config: cfg,
      });
      const w2 = await reader.readRefsSnapshot(wtDir, wtDirs, {
        runGit: runGitCommand,
        config: cfg,
      });
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(1);
      expect(w1?.refs.has("refs/heads/bulk-520")).toBe(true);
      expect(w2?.refs.has("refs/heads/bulk-520")).toBe(true);

      git(repoDir, "branch", "watched-new-branch");
      reader.invalidateRepo(mainDirs.commonDir, "refs");
      startGitCommandMetrics();
      const w3 = await reader.readRefsSnapshot(wtDir, wtDirs, {
        runGit: runGitCommand,
        config: cfg,
      });
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(1);
      expect(w3?.refs.has("refs/heads/watched-new-branch")).toBe(true);

      // Stopping the watch drops watch-epoch entries cleanly.
      reader.setRepoWatchActive(mainDirs.commonDir, false);
      git(repoDir, "branch", "after-unwatch-branch");
      const afterUnwatch = await reader.readRefsSnapshot(repoDir, mainDirs, {
        runGit: runGitCommand,
        config: cfg,
      });
      expect(afterUnwatch?.refs.has("refs/heads/after-unwatch-branch")).toBe(true);
    });

    it.skipIf(!SUPPORTS_REFTABLE)(
      "invalidates readRefsSnapshot on reftable branch/commit mutations via tables.list and fails closed on reftable onbranch: includeIf",
      async () => {
        const repoDir = join(tempDir, "reftable-refs-repo");
        mkdirSync(repoDir, { recursive: true });
        git(repoDir, "init", "--ref-format=reftable", "-b", "main");
        git(repoDir, "config", "user.email", "test@test.com");
        git(repoDir, "config", "user.name", "Test");
        writeFileSync(join(repoDir, "README.md"), "reftable-1\n");
        git(repoDir, "add", ".");
        git(repoDir, "commit", "-m", "initial");

        const reader = createGitMetadataReader();
        const dirs = requireDefined(
          await reader.readTopology(repoDir, { runGit: runGitCommand }),
          "reftable dirs",
        );

        // Warm read hits cache (1 for-each-ref total across two calls).
        startGitCommandMetrics();
        const refs1 = await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });
        const refs2 = await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });
        expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(1);
        expect(refs1?.refs.has("refs/heads/main")).toBe(true);
        expect(refs2?.refs.has("refs/heads/main")).toBe(true);
        const mainOid1 = refs1?.refOids.get("refs/heads/main");

        // Branch create invalidates immediately via reftable/tables.list.
        git(repoDir, "branch", "reftable-feat");
        const refsAfterBranch = await reader.readRefsSnapshot(repoDir, dirs, {
          runGit: runGitCommand,
        });
        expect(refsAfterBranch?.refs.has("refs/heads/reftable-feat")).toBe(true);

        // Commit invalidates immediately via reftable/tables.list.
        writeFileSync(join(repoDir, "README.md"), "reftable-2\n");
        git(repoDir, "add", ".");
        git(repoDir, "commit", "-m", "second");
        const refsAfterCommit = await reader.readRefsSnapshot(repoDir, dirs, {
          runGit: runGitCommand,
        });
        const mainOid2 = refsAfterCommit?.refOids.get("refs/heads/main");
        expect(mainOid2).toBeDefined();
        expect(mainOid2).not.toBe(mainOid1);

        // includeIf "onbranch:" on a reftable repo fails closed (declines caching) and reflects branch switches.
        const onBranchConf = join(tempDir, "reftable-onbranch.conf");
        writeFileSync(onBranchConf, "[paseo]\n\treftableBranch = yes\n");
        const repoConfigPath = join(repoDir, ".git", "config");
        const baseConfig = readFileSync(repoConfigPath, "utf8");
        writeFileSync(
          repoConfigPath,
          `${baseConfig}\n[includeIf "onbranch:main"]\n\tpath = ${toGitConfigPosixPath(onBranchConf)}\n`,
        );

        startGitCommandMetrics();
        const rtCfg1 = await reader.readConfig(repoDir, dirs, { runGit: runGitCommand });
        const rtCfg2 = await reader.readConfig(repoDir, dirs, { runGit: runGitCommand });
        expect(countCommands(stopGitCommandMetrics(), "config")).toBe(2);
        expect(rtCfg1?.get("paseo.reftableBranch")).toBe("yes");
        expect(rtCfg2?.get("paseo.reftableBranch")).toBe("yes");

        git(repoDir, "checkout", "reftable-feat");
        const rtCfgSwitched = await reader.readConfig(repoDir, dirs, { runGit: runGitCommand });
        expect(rtCfgSwitched?.get("paseo.reftableBranch")).toBeNull();
      },
    );

    it("shares RepoRefsSnapshot between main and linked worktrees without cache thrashing", async () => {
      const repoDir = join(tempDir, "main-linked-share");
      await initCommitRepo(repoDir, "main");
      const linkedDir = join(tempDir, "main-linked-wt");
      git(repoDir, "worktree", "add", "-b", "linked-branch", linkedDir, "main");

      const reader = createGitMetadataReader();
      const [mainDirs, linkedDirs] = await readTopologiesOrThrow(reader, [repoDir, linkedDir]);

      startGitCommandMetrics();
      const rMain = await reader.readRefsSnapshot(repoDir, mainDirs!, { runGit: runGitCommand });
      const rLinked = await reader.readRefsSnapshot(linkedDir, linkedDirs!, {
        runGit: runGitCommand,
      });
      const rMainAgain = await reader.readRefsSnapshot(repoDir, mainDirs!, {
        runGit: runGitCommand,
      });
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(1);
      expect(rMain?.refs.has("refs/heads/linked-branch")).toBe(true);
      expect(rLinked?.refs.has("refs/heads/linked-branch")).toBe(true);
      expect(rMainAgain?.refs.has("refs/heads/linked-branch")).toBe(true);
    });

    it("rejects truncated git config, for-each-ref, and stateless repo refs listings without caching", async () => {
      const repoDir = join(tempDir, "truncated-output");
      await initCommitRepo(repoDir, "main");
      git(repoDir, "config", "user.name", "Test");

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );
      const truncatedRunGit: RunGitCommand = async (args, opts) => {
        const res = await runGitCommand(args, opts);
        return { ...res, truncated: true };
      };

      expect(await reader.readConfig(repoDir, dirs, { runGit: truncatedRunGit })).toBeNull();
      expect(
        await reader.readRefsSnapshot(repoDir, dirs, { runGit: truncatedRunGit, config: null }),
      ).toBeNull();
      await expect(readRepoRefsSnapshot({ cwd: repoDir, runGit: truncatedRunGit })).rejects.toThrow(
        /truncated/i,
      );

      // Subsequent normal read must succeed (nothing truncated was cached).
      const recoveredCfg = await reader.readConfig(repoDir, dirs, { runGit: runGitCommand });
      expect(recoveredCfg?.get("user.name")).toBe("Test");
    });

    it("invalidates cached RepoRefsSnapshot when the shallow boundary file changes", async () => {
      const repoDir = join(tempDir, "shallow-invalidation");
      await initCommitRepo(repoDir, "main");

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );
      await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });

      const shallowPath = join(dirs.commonDir, "shallow");
      const headOid = git(repoDir, "rev-parse", "HEAD").trim();
      writeFileSync(shallowPath, `${headOid}\n`);
      startGitCommandMetrics();
      await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(1);
      unlinkSync(shallowPath);
    });

    it("refreshes watched RepoRefsSnapshot when an external [include] changes remotes", async () => {
      const repoDir = join(tempDir, "watched-ext-include");
      await initCommitRepo(repoDir, "main");

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );
      const extInclude = join(tempDir, "watched-ext.conf");
      writeFileSync(extInclude, '[remote "ext1"]\n\turl = https://example.com/ext1.git\n');
      const repoConfigPath = join(dirs.commonDir, "config");
      const originalConfig = readFileSync(repoConfigPath, "utf8");
      writeFileSync(
        repoConfigPath,
        `${originalConfig}\n[include]\n\tpath = ${toGitConfigPosixPath(extInclude)}\n`,
      );

      reader.setRepoWatchActive(dirs.commonDir, true, { isReftable: false });
      const cfg1 = await reader.readConfig(repoDir, dirs, { runGit: runGitCommand });
      const refs1 = await reader.readRefsSnapshot(repoDir, dirs, {
        runGit: runGitCommand,
        config: cfg1,
      });
      expect(refs1?.remotes).toContain("ext1");

      // Edit the external include (outside .git, so watcher epoch does not advance).
      writeFileSync(extInclude, '[remote "ext2"]\n\turl = https://example.com/ext2.git\n');
      const cfg2 = await reader.readConfig(repoDir, dirs, { runGit: runGitCommand });
      const refs2 = await reader.readRefsSnapshot(repoDir, dirs, {
        runGit: runGitCommand,
        config: cfg2,
      });
      expect(refs2?.remotes).toContain("ext2");
      expect(refs2?.remotes).not.toContain("ext1");
    });

    it("isolates worktree remotes on watched repos when extensions.worktreeConfig uses non-'true' Git booleans", async () => {
      const repoDir = join(tempDir, "worktree-bool-yes");
      await initCommitRepo(repoDir, "main");
      const linkedDir = join(tempDir, "worktree-bool-yes-wt");
      git(repoDir, "worktree", "add", "-b", "wt-bool", linkedDir, "main");
      git(repoDir, "config", "extensions.worktreeConfig", "yes");
      git(linkedDir, "config", "--worktree", "remote.wtonly.url", "https://example.com/wtonly.git");

      const reader = createGitMetadataReader();
      const [mainDirs, linkedDirs] = await readTopologiesOrThrow(reader, [repoDir, linkedDir]);
      reader.setRepoWatchActive(mainDirs!.commonDir, true, { isReftable: false });

      const mainWatchedRefs = await reader.readRefsSnapshot(repoDir, mainDirs!, {
        runGit: runGitCommand,
      });
      const linkedWatchedRefs = await reader.readRefsSnapshot(linkedDir, linkedDirs!, {
        runGit: runGitCommand,
      });
      expect(mainWatchedRefs?.remotes).not.toContain("wtonly");
      expect(linkedWatchedRefs?.remotes).toContain("wtonly");
    });

    it("keeps caches warm across the 2s racy-window boundary while catching earlier same-mtime rewrites", async () => {
      const repoDir = join(tempDir, "racy-aging-hit");
      await initCommitRepo(repoDir, "main");
      const linkedDir = join(tempDir, "racy-aging-hit-wt");
      git(repoDir, "worktree", "add", "-b", "aging-branch", linkedDir, "main");

      let clockMs = Date.now() + 100;
      const agingReader = createGitMetadataReader({ now: () => clockMs });
      const agedDirs = requireDefined(
        await agingReader.readTopology(linkedDir, { runGit: runGitCommand }),
        "agedDirs",
      );
      await agingReader.readConfig(linkedDir, agedDirs, { runGit: runGitCommand });
      await agingReader.readRefsSnapshot(linkedDir, agedDirs, { runGit: runGitCommand });

      // Advance clock past the 2s racy window without changing any file -> 0 git spawns.
      clockMs += 5_000;
      startGitCommandMetrics();
      await agingReader.readTopology(linkedDir, { runGit: runGitCommand });
      await agingReader.readConfig(linkedDir, agedDirs, { runGit: runGitCommand });
      await agingReader.readRefsSnapshot(linkedDir, agedDirs, { runGit: runGitCommand });
      expect(stopGitCommandMetrics().commands).toHaveLength(0);

      // Populate inside a fresh racy window, perform a same-size same-mtime rewrite, then
      // advance past 2s: the anchored hash check must catch the earlier racy rewrite.
      const racyAgingRepo = join(tempDir, "racy-aging-catch");
      await initCommitRepo(racyAgingRepo, "main");
      const racyCfgPath = join(racyAgingRepo, ".git", "config");
      const racyBase = readFileSync(racyCfgPath, "utf8");
      clockMs = Date.now() + 100;
      const racyStampTime = new Date(clockMs - 30);
      writeFileSync(racyCfgPath, `${racyBase}\n[paseo]\n\taged = v1\n`);
      utimesSync(racyCfgPath, racyStampTime, racyStampTime);
      const racyAgingReader = createGitMetadataReader({ now: () => clockMs });
      const racyAgingDirs = requireDefined(
        await racyAgingReader.readTopology(racyAgingRepo, { runGit: runGitCommand }),
        "racyAgingDirs",
      );
      expect(
        (
          await racyAgingReader.readConfig(racyAgingRepo, racyAgingDirs, { runGit: runGitCommand })
        )?.get("paseo.aged"),
      ).toBe("v1");
      writeFileSync(racyCfgPath, `${racyBase}\n[paseo]\n\taged = v2\n`);
      utimesSync(racyCfgPath, racyStampTime, racyStampTime);
      clockMs += 5_000;
      expect(
        (
          await racyAgingReader.readConfig(racyAgingRepo, racyAgingDirs, { runGit: runGitCommand })
        )?.get("paseo.aged"),
      ).toBe("v2");
    });

    it("skips config caching and falls back to git remote when GIT_CONFIG overrides git config", async () => {
      const repoDir = join(tempDir, "git-config-env-override");
      await initCommitRepo(repoDir, "main");
      git(repoDir, "remote", "add", "origin", "https://example.com/origin.git");

      const altGitConfig = join(tempDir, "alt-git-config");
      writeFileSync(
        altGitConfig,
        '[remote "alt-only"]\n\turl = https://example.com/alt-only.git\n',
      );
      const activeEnv: NodeJS.ProcessEnv = { ...process.env };
      delete activeEnv.GIT_CONFIG;
      const envReader = createGitMetadataReader({ env: activeEnv });
      const envRunGit: RunGitCommand = (args, runOptions) =>
        runGitCommand(args, {
          ...runOptions,
          envOverlay: {
            ...runOptions?.envOverlay,
            ...(activeEnv.GIT_CONFIG !== undefined ? { GIT_CONFIG: activeEnv.GIT_CONFIG } : {}),
          },
        });
      const envDirs = requireDefined(
        await envReader.readTopology(repoDir, { runGit: envRunGit }),
        "envDirs",
      );
      const initialCfg = await envReader.readConfig(repoDir, envDirs, { runGit: envRunGit });
      expect(initialCfg?.getRemotes()).toContain("origin");

      activeEnv.GIT_CONFIG = altGitConfig;
      const altCfg = await envReader.readConfig(repoDir, envDirs, { runGit: envRunGit });
      expect(altCfg?.getRemotes()).toEqual(["alt-only"]);
      const refsUnderGitConfig = await envReader.readRefsSnapshot(repoDir, envDirs, {
        runGit: envRunGit,
        config: altCfg,
      });
      expect(refsUnderGitConfig?.remotes).toContain("origin");
      expect(refsUnderGitConfig?.remotes).not.toContain("alt-only");
    });

    it("invalidates shared watched refs on invalidateWorktree for primary and sibling worktrees", async () => {
      const repoDir = join(tempDir, "watched-invalidate-worktree");
      await initCommitRepo(repoDir, "main");
      const siblingDir = join(tempDir, "watched-invalidate-wt2");
      git(repoDir, "worktree", "add", "-b", "wt2-branch", siblingDir, "main");

      const reader = createGitMetadataReader();
      const [mainDirs, siblingDirs] = await readTopologiesOrThrow(reader, [repoDir, siblingDir]);
      reader.setRepoWatchActive(mainDirs!.commonDir, true, { isReftable: false });

      const initialRefs = await reader.readRefsSnapshot(repoDir, mainDirs!, {
        runGit: runGitCommand,
      });
      expect(initialRefs?.refs.has("refs/heads/feature-1")).toBe(false);

      // Mutate a ref and call invalidateWorktree on the primary checkout (no watcher event yet).
      git(repoDir, "branch", "feature-1");
      reader.invalidateWorktree(repoDir);
      const afterMainInvalidate = await reader.readRefsSnapshot(repoDir, mainDirs!, {
        runGit: runGitCommand,
      });
      expect(afterMainInvalidate?.refs.has("refs/heads/feature-1")).toBe(true);

      // Mutate another ref and call invalidateWorktree on a sibling worktree that did not
      // originally populate the shared repo entry.
      git(siblingDir, "branch", "feature-2");
      reader.invalidateWorktree(siblingDir);
      const afterSiblingInvalidate = await reader.readRefsSnapshot(siblingDir, siblingDirs!, {
        runGit: runGitCommand,
      });
      expect(afterSiblingInvalidate?.refs.has("refs/heads/feature-2")).toBe(true);
    });

    it("fails closed to stamp validation when setRepoWatchActive omits isReftable", async () => {
      const repoDir = join(tempDir, "watch-default-fail-closed");
      await initCommitRepo(repoDir, "main");

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );
      reader.setRepoWatchActive(dirs.commonDir, true);

      const before = await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });
      expect(before?.refs.has("refs/heads/unwatched-branch")).toBe(false);

      // Without an explicit `{ isReftable: false }`, the fast path is disabled so a ref
      // mutation is still detected via filesystem stamps without calling invalidateRepo.
      git(repoDir, "branch", "unwatched-branch");
      const after = await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand });
      expect(after?.refs.has("refs/heads/unwatched-branch")).toBe(true);
    });
  });

  describe("readMergeBase memoization & commit-graph immutability guards", () => {
    it("matches real git merge-base for diverged branches, fast-forwards, disjoint histories, and headOid === baseOid (0 spawns)", async () => {
      const repoDir = join(tempDir, "merge-base-parity");
      const { headOid: baseOid } = await initCommitRepo(repoDir, "main");
      git(repoDir, "checkout", "-b", "feature/diverged");
      writeFileSync(join(repoDir, "feature.txt"), "feature\n");
      git(repoDir, "add", "feature.txt");
      git(repoDir, "commit", "-m", "feature commit");
      const featureOid = git(repoDir, "rev-parse", "HEAD").trim();

      git(repoDir, "checkout", "main");
      writeFileSync(join(repoDir, "main.txt"), "main\n");
      git(repoDir, "add", "main.txt");
      git(repoDir, "commit", "-m", "main advance");
      const advancedMainOid = git(repoDir, "rev-parse", "HEAD").trim();

      // Create an orphan branch for disjoint history parity.
      git(repoDir, "checkout", "--orphan", "orphan-branch");
      git(repoDir, "rm", "-rf", ".");
      writeFileSync(join(repoDir, "orphan.txt"), "orphan\n");
      git(repoDir, "add", "orphan.txt");
      git(repoDir, "commit", "-m", "orphan commit");
      const orphanOid = git(repoDir, "rev-parse", "HEAD").trim();
      git(repoDir, "checkout", "feature/diverged");

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );

      // 1. Same OID short-circuit: 0 spawns, exact OID returned (normalized lowercase).
      const sameOidSpawns: string[][] = [];
      const trackingRunGit: RunGitCommand = (args, opts) => {
        sameOidSpawns.push(args);
        return runGitCommand(args, opts);
      };
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: featureOid.toUpperCase(),
          baseOid: featureOid,
          runGit: trackingRunGit,
        }),
      ).toBe(featureOid);
      expect(sameOidSpawns).toEqual([]);

      // Invalid / empty OIDs must never short-circuit or spawn git.
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: "",
          baseOid: "",
          runGit: trackingRunGit,
        }),
      ).toBeNull();
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: "not-an-oid",
          baseOid: "not-an-oid",
          runGit: trackingRunGit,
        }),
      ).toBeNull();
      expect(sameOidSpawns).toEqual([]);

      // 2. Diverged branches: 1 cold spawn, 0 warm spawns, matches real `git merge-base`.
      const expectedDiverged = git(repoDir, "merge-base", featureOid, advancedMainOid).trim();
      expect(expectedDiverged).toBe(baseOid);
      const divergedSpawns: string[][] = [];
      const divergedRunGit: RunGitCommand = (args, opts) => {
        divergedSpawns.push(args);
        return runGitCommand(args, opts);
      };
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: featureOid,
          baseOid: advancedMainOid,
          runGit: divergedRunGit,
        }),
      ).toBe(expectedDiverged);
      expect(divergedSpawns).toHaveLength(1);

      // Repeated warm read executes 0 spawns.
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: featureOid,
          baseOid: advancedMainOid,
          runGit: divergedRunGit,
        }),
      ).toBe(expectedDiverged);
      expect(divergedSpawns).toHaveLength(1);

      // 3. Fast-forward ancestry matches real `git merge-base`.
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: advancedMainOid,
          baseOid,
          runGit: runGitCommand,
        }),
      ).toBe(git(repoDir, "merge-base", advancedMainOid, baseOid).trim());

      // 4. Disjoint histories return null without poisoning cache; unknown commit OID (exit 128) throws.
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: featureOid,
          baseOid: orphanOid,
          runGit: runGitCommand,
        }),
      ).toBeNull();
      await expect(
        reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: featureOid,
          baseOid: "f".repeat(40),
          runGit: runGitCommand,
        }),
      ).rejects.toThrow();

      // 5. Concurrent cold reads coalesce to a single `git merge-base` spawn.
      reader.invalidateRepo(dirs.commonDir, "all");
      const coalescedSpawns: string[][] = [];
      const coalescedRunGit: RunGitCommand = (args, opts) => {
        coalescedSpawns.push(args);
        return runGitCommand(args, opts);
      };
      const [first, second, third] = await Promise.all([
        reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: featureOid,
          baseOid: advancedMainOid,
          runGit: coalescedRunGit,
        }),
        reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: featureOid,
          baseOid: advancedMainOid,
          runGit: coalescedRunGit,
        }),
        reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: featureOid,
          baseOid: advancedMainOid,
          runGit: coalescedRunGit,
        }),
      ]);
      expect(first).toBe(baseOid);
      expect(second).toBe(baseOid);
      expect(third).toBe(baseOid);
      expect(coalescedSpawns).toHaveLength(1);
    });

    it("shares cached merge-base across linked worktrees and evicts on invalidateRepo('all') and clear()", async () => {
      const repoDir = join(tempDir, "merge-base-shared-wt");
      const { headOid: baseOid } = await initCommitRepo(repoDir, "main");
      const wtDir = join(tempDir, "merge-base-shared-wt2");
      git(repoDir, "worktree", "add", "-b", "feature/wt2", wtDir, "main");
      writeFileSync(join(wtDir, "wt2.txt"), "wt2\n");
      git(wtDir, "add", "wt2.txt");
      git(wtDir, "commit", "-m", "wt2 commit");
      const wtOid = git(wtDir, "rev-parse", "HEAD").trim();

      const reader = createGitMetadataReader();
      const [mainDirs, wtDirs] = await readTopologiesOrThrow(reader, [repoDir, wtDir]);

      const spawns: string[][] = [];
      const trackingRunGit: RunGitCommand = (args, opts) => {
        spawns.push(args);
        return runGitCommand(args, opts);
      };

      expect(
        await reader.readMergeBase({
          cwd: wtDir,
          dirs: wtDirs!,
          headOid: wtOid,
          baseOid,
          runGit: trackingRunGit,
        }),
      ).toBe(baseOid);
      expect(spawns).toHaveLength(1);

      // Reading the same commit pair via the primary checkout hits the shared commonDir cache.
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs: mainDirs!,
          headOid: wtOid,
          baseOid,
          runGit: trackingRunGit,
        }),
      ).toBe(baseOid);
      expect(spawns).toHaveLength(1);

      // invalidateRepo("all") evicts the entry.
      reader.invalidateRepo(mainDirs!.commonDir, "all");
      expect(
        await reader.readMergeBase({
          cwd: wtDir,
          dirs: wtDirs!,
          headOid: wtOid,
          baseOid,
          runGit: trackingRunGit,
        }),
      ).toBe(baseOid);
      expect(spawns).toHaveLength(2);

      // clear() evicts the entry.
      reader.clear();
      expect(
        await reader.readMergeBase({
          cwd: wtDir,
          dirs: wtDirs!,
          headOid: wtOid,
          baseOid,
          runGit: trackingRunGit,
        }),
      ).toBe(baseOid);
      expect(spawns).toHaveLength(3);
    });

    it("immediately bypasses merge-base cache when loose or packed refs/replace/ exists", async () => {
      const repoDir = join(tempDir, "merge-base-replace-guard");
      const { headOid: c1 } = await initCommitRepo(repoDir, "main");
      writeFileSync(join(repoDir, "main.txt"), "c2\n");
      git(repoDir, "add", "main.txt");
      git(repoDir, "commit", "-m", "c2");
      const c2 = git(repoDir, "rev-parse", "HEAD").trim();

      git(repoDir, "checkout", "-b", "feat", c1);
      writeFileSync(join(repoDir, "feat.txt"), "c3\n");
      git(repoDir, "add", "feat.txt");
      git(repoDir, "commit", "-m", "c3");
      const c3 = git(repoDir, "rev-parse", "HEAD").trim();

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );

      // Warm cache before replace ref exists: merge-base(c3, c2) === c1.
      const spawns: string[][] = [];
      const trackingRunGit: RunGitCommand = (args, opts) => {
        spawns.push(args);
        return runGitCommand(args, opts);
      };
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c3,
          baseOid: c2,
          runGit: trackingRunGit,
        }),
      ).toBe(c1);
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c3,
          baseOid: c2,
          runGit: trackingRunGit,
        }),
      ).toBe(c1);
      expect(spawns).toHaveLength(1);

      // Add a loose replace ref re-parenting c3 onto c2 -> merge-base(c3, c2) becomes c2 immediately!
      git(repoDir, "replace", "--graft", c3, c2);
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c3,
          baseOid: c2,
          runGit: trackingRunGit,
        }),
      ).toBe(c2);
      expect(spawns).toHaveLength(2);

      // Pack refs and remove loose refs/replace dir so replace ref lives ONLY in packed-refs.
      git(repoDir, "pack-refs", "--all");
      removeTempDirSync(join(dirs.commonDir, "refs", "replace"));
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c3,
          baseOid: c2,
          runGit: trackingRunGit,
        }),
      ).toBe(c2);
      expect(spawns).toHaveLength(3);
      // Still uncached while packed replace ref exists.
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c3,
          baseOid: c2,
          runGit: trackingRunGit,
        }),
      ).toBe(c2);
      expect(spawns).toHaveLength(4);
    });

    it("bypasses merge-base cache when grafts, shallow, or relocating env vars are present", async () => {
      const repoDir = join(tempDir, "merge-base-graft-shallow");
      const { headOid: c1 } = await initCommitRepo(repoDir, "main");
      writeFileSync(join(repoDir, "two.txt"), "two\n");
      git(repoDir, "add", "two.txt");
      git(repoDir, "commit", "-m", "c2");
      const c2 = git(repoDir, "rev-parse", "HEAD").trim();

      const reader = createGitMetadataReader();
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );

      // Warm cache first.
      const spawns: string[][] = [];
      const trackingRunGit: RunGitCommand = (args, opts) => {
        spawns.push(args);
        return runGitCommand(args, opts);
      };
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c2,
          baseOid: c1,
          runGit: trackingRunGit,
        }),
      ).toBe(c1);
      expect(spawns).toHaveLength(1);

      // 1. `<commonDir>/info/grafts` immediately disables caching (grafting c2 as root breaks ancestry to c1).
      const graftsPath = join(dirs.commonDir, "info", "grafts");
      mkdirSync(join(dirs.commonDir, "info"), { recursive: true });
      writeFileSync(graftsPath, `${c2}\n`);
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c2,
          baseOid: c1,
          runGit: trackingRunGit,
        }),
      ).toBeNull();
      expect(spawns).toHaveLength(2);
      rmSync(graftsPath, { force: true });

      // 2. `<commonDir>/shallow` immediately disables caching.
      const shallowPath = join(dirs.commonDir, "shallow");
      writeFileSync(shallowPath, `${c2}\n`);
      expect(
        await reader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c2,
          baseOid: c1,
          runGit: trackingRunGit,
        }),
      ).toBeNull();
      expect(spawns).toHaveLength(3);
      rmSync(shallowPath, { force: true });

      // 3. Relocating env var (`GIT_GRAFT_FILE` / `GIT_SHALLOW_FILE`) disables caching.
      const envReader = createGitMetadataReader({
        env: { ...process.env, GIT_GRAFT_FILE: join(tempDir, "custom-grafts") },
      });
      const envSpawns: string[][] = [];
      const envTrackingRunGit: RunGitCommand = (args, opts) => {
        envSpawns.push(args);
        return runGitCommand(args, opts);
      };
      expect(
        await envReader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c2,
          baseOid: c1,
          runGit: envTrackingRunGit,
        }),
      ).toBe(c1);
      expect(
        await envReader.readMergeBase({
          cwd: repoDir,
          dirs,
          headOid: c2,
          baseOid: c1,
          runGit: envTrackingRunGit,
        }),
      ).toBe(c1);
      expect(envSpawns).toHaveLength(2);
    });

    it.skipIf(!SUPPORTS_REFTABLE)(
      "bypasses merge-base cache for reftable repositories",
      async () => {
        const reftableDir = join(tempDir, "merge-base-reftable");
        mkdirSync(reftableDir, { recursive: true });
        git(reftableDir, "init", "--ref-format=reftable", "-b", "main");
        git(reftableDir, "config", "user.email", "test@test.com");
        git(reftableDir, "config", "user.name", "Test");
        writeFileSync(join(reftableDir, "a.txt"), "1\n");
        git(reftableDir, "add", "a.txt");
        git(reftableDir, "commit", "-m", "r1");
        const r1 = git(reftableDir, "rev-parse", "HEAD").trim();
        writeFileSync(join(reftableDir, "b.txt"), "2\n");
        git(reftableDir, "add", "b.txt");
        git(reftableDir, "commit", "-m", "r2");
        const r2 = git(reftableDir, "rev-parse", "HEAD").trim();

        const reader = createGitMetadataReader();
        const reftableDirs = requireDefined(
          await reader.readTopology(reftableDir, { runGit: runGitCommand }),
          "reftableDirs",
        );
        const reftableSpawns: string[][] = [];
        const reftableRunGit: RunGitCommand = (args, opts) => {
          reftableSpawns.push(args);
          return runGitCommand(args, opts);
        };
        expect(
          await reader.readMergeBase({
            cwd: reftableDir,
            dirs: reftableDirs,
            headOid: r2,
            baseOid: r1,
            runGit: reftableRunGit,
          }),
        ).toBe(r1);
        expect(
          await reader.readMergeBase({
            cwd: reftableDir,
            dirs: reftableDirs,
            headOid: r2,
            baseOid: r1,
            runGit: reftableRunGit,
          }),
        ).toBe(r1);
        expect(reftableSpawns).toHaveLength(2);
      },
    );
  });

  describe("racy-window anchor clock consistency across ticking clocks", () => {
    function fileNewestMs(filePath: string): number {
      const info = statSync(filePath);
      return Math.max(info.mtimeMs, info.ctimeMs);
    }

    /**
     * Deterministically moves newer fixture files past `olderMs` and past any observed ctime
     * without sleeping on the real filesystem clock.
     */
    function bumpNewerFilesPast(olderMs: number, newerPaths: readonly string[]): void {
      const targetMs = Math.max(olderMs, ...newerPaths.map(fileNewestMs)) + 100;
      const targetDate = new Date(targetMs);
      for (const filePath of newerPaths) {
        utimesSync(filePath, targetDate, targetDate);
      }
    }

    /**
     * Holds a fixed timestamp during fixture setup and arms a single `±5 ms` crossing across
     * `olderMs + RACY_MARGIN_MS` when `startBoundaryCrossing()` is called.
     */
    function createBoundaryClock(olderMs: number) {
      const beforeBoundaryMs = olderMs + RACY_WRITE_MARGIN_MS - 5;
      const afterBoundaryMs = olderMs + RACY_WRITE_MARGIN_MS + 5;
      let fixedMs = beforeBoundaryMs;
      let crossingArmed = false;
      let crossed = false;
      return {
        now: () => {
          if (crossingArmed) {
            if (!crossed) {
              crossed = true;
              return beforeBoundaryMs;
            }
            return afterBoundaryMs;
          }
          return fixedMs;
        },
        set(ms: number) {
          crossingArmed = false;
          crossed = false;
          fixedMs = ms;
        },
        startBoundaryCrossing() {
          crossingArmed = true;
          crossed = false;
        },
      };
    }

    async function createGlobalConfigFixture(input: {
      readonly fileName: string;
      readonly content: string;
      readonly repoDir: string;
    }) {
      const configPath = join(tempDir, input.fileName);
      writeFileSync(configPath, input.content);
      const olderMs = fileNewestMs(configPath);
      bumpNewerFilesPast(olderMs, [join(input.repoDir, ".git", "config")]);

      const { env, runGit: envRunGit } = createOverlayGitEnv({
        GIT_CONFIG_GLOBAL: configPath,
        GIT_CONFIG_NOSYSTEM: "1",
      });
      const clock = createBoundaryClock(olderMs);
      const reader = createGitMetadataReader({ env, now: clock.now });
      const dirs = requireDefined(
        await reader.readTopology(input.repoDir, { runGit: envRunGit }),
        "dirs",
      );
      return { configPath, dirs, envRunGit, clock, reader };
    }

    async function createRefsBoundaryFixture(name: string) {
      const repoDir = join(tempDir, name);
      await initCommitRepo(repoDir, "main");
      git(repoDir, "branch", "feature-newer");

      const olderMs = Math.max(
        fileNewestMs(join(repoDir, ".git", "config")),
        fileNewestMs(join(repoDir, ".git", "refs", "heads", "main")),
      );
      bumpNewerFilesPast(olderMs, [join(repoDir, ".git", "refs", "heads", "feature-newer")]);

      const clock = createBoundaryClock(olderMs);
      const reader = createGitMetadataReader({ now: clock.now });
      const dirs = requireDefined(
        await reader.readTopology(repoDir, { runGit: runGitCommand }),
        "dirs",
      );
      return { repoDir, dirs, olderMs, clock, reader };
    }

    it("caches linked-worktree readTopology across a ticking clock crossing the 2 s racy boundary", async () => {
      const repoDir = join(tempDir, "racy-skew-topology");
      await initCommitRepo(repoDir, "main");
      const wtDir = join(tempDir, "racy-skew-topology-wt");
      git(repoDir, "worktree", "add", "-b", "wt-skew", wtDir, "main");

      const olderMs = fileNewestMs(join(repoDir, ".git", "config"));
      bumpNewerFilesPast(olderMs, [join(wtDir, ".git")]);

      const clock = createBoundaryClock(olderMs);
      clock.startBoundaryCrossing();
      const reader = createGitMetadataReader({ now: clock.now });

      // Pass 1 (cold): captures stampedAtMs 5 ms before config ages out, ticks +10 ms during stampFile.
      // Pass 2 (warm): must hit the cached topology with 0 extra rev-parse spawns.
      startGitCommandMetrics();
      const firstDirs = requireDefined(
        await reader.readTopology(wtDir, { runGit: runGitCommand }),
        "firstDirs",
      );
      const secondDirs = requireDefined(
        await reader.readTopology(wtDir, { runGit: runGitCommand }),
        "secondDirs",
      );
      const metrics = stopGitCommandMetrics();

      expectSamePath(secondDirs.gitDir, firstDirs.gitDir);
      expect(countRevParseCommands(metrics)).toBe(1);
    });

    it("caches readRefsSnapshot across a ticking clock crossing the 2 s racy boundary", async () => {
      const { repoDir, dirs, clock, reader } = await createRefsBoundaryFixture("racy-skew-refs");

      clock.startBoundaryCrossing();
      startGitCommandMetrics();
      const firstRefs = await reader.readRefsSnapshot(repoDir, dirs, {
        runGit: runGitCommand,
        config: null,
      });
      const secondRefs = await reader.readRefsSnapshot(repoDir, dirs, {
        runGit: runGitCommand,
        config: null,
      });
      const metrics = stopGitCommandMetrics();

      expect(firstRefs?.refs.has("refs/heads/feature-newer")).toBe(true);
      expect(secondRefs?.refs.has("refs/heads/feature-newer")).toBe(true);
      expect(countCommands(metrics, "for-each-ref")).toBe(1);
    });

    it("caches readConfig across a ticking clock crossing the 2 s racy boundary with an older global config", async () => {
      const repoDir = join(tempDir, "racy-skew-config");
      await initCommitRepo(repoDir, "main");
      const fixture = await createGlobalConfigFixture({
        fileName: "racy-skew-global.gitconfig",
        content: "[paseo]\n\tglobalKey = initial\n",
        repoDir,
      });

      fixture.clock.startBoundaryCrossing();
      startGitCommandMetrics();
      const cfg1 = await fixture.reader.readConfig(repoDir, fixture.dirs, {
        runGit: fixture.envRunGit,
      });
      const cfg2 = await fixture.reader.readConfig(repoDir, fixture.dirs, {
        runGit: fixture.envRunGit,
      });
      const metrics = stopGitCommandMetrics();

      expect(cfg1?.get("paseo.globalKey")).toBe("initial");
      expect(cfg2?.get("paseo.globalKey")).toBe("initial");
      expect(countCommands(metrics, "config")).toBe(1);
    });

    it("keeps a warm upgraded refs entry valid after matchOrUpgradeAnchoredStamp crosses the 2 s boundary", async () => {
      const { repoDir, dirs, olderMs, clock, reader } =
        await createRefsBoundaryFixture("racy-skew-upgrade");

      // Step 1: Populate warm racy cache (both older and newer files are < 2 s old).
      clock.set(olderMs + 100);
      await reader.readRefsSnapshot(repoDir, dirs, { runGit: runGitCommand, config: null });

      // Step 2: Revalidate with a ticking clock straddling olderMs + 2 s.
      clock.startBoundaryCrossing();
      startGitCommandMetrics();
      const steppedRefs = await reader.readRefsSnapshot(repoDir, dirs, {
        runGit: runGitCommand,
        config: null,
      });
      expect(steppedRefs?.refs.has("refs/heads/feature-newer")).toBe(true);
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(0);

      // Step 3: Aged read triggers matchOrUpgradeAnchoredStamp upgrade to non-racy stamp.
      clock.set(olderMs + RACY_WRITE_MARGIN_MS + 5_000);
      startGitCommandMetrics();
      const upgradedRefs = await reader.readRefsSnapshot(repoDir, dirs, {
        runGit: runGitCommand,
        config: null,
      });
      expect(upgradedRefs?.refs.has("refs/heads/feature-newer")).toBe(true);
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(0);

      // Step 4: Follow-up aged read confirms the upgraded entry stayed cached (0 spawns).
      startGitCommandMetrics();
      const afterUpgradeRefs = await reader.readRefsSnapshot(repoDir, dirs, {
        runGit: runGitCommand,
        config: null,
      });
      expect(afterUpgradeRefs?.refs.has("refs/heads/feature-newer")).toBe(true);
      expect(countCommands(stopGitCommandMetrics(), "for-each-ref")).toBe(0);
    });

    it("never masks concurrent writes or >64 KiB racy files across a ticking boundary", async () => {
      const repoDir = join(tempDir, "racy-freshness-repo");
      await initCommitRepo(repoDir, "main");
      const fixture = await createGlobalConfigFixture({
        fileName: "racy-freshness-global.gitconfig",
        content: "[paseo]\n\tfresh = valA\n",
        repoDir,
      });

      // 1. Mid-flight write to the older file during cold `git config` while the clock ticks
      // across 2 s must be rejected by the bracketed stamp and never served stale.
      fixture.clock.startBoundaryCrossing();
      let mutated = false;
      const midFlightGit: RunGitCommand = async (args, opts) => {
        const res = await fixture.envRunGit(args, opts);
        if (!mutated && args[0] === "config") {
          mutated = true;
          writeFileSync(fixture.configPath, "[paseo]\n\tfresh = valB\n");
        }
        return res;
      };
      const midCfg = await fixture.reader.readConfig(repoDir, fixture.dirs, {
        runGit: midFlightGit,
      });
      expect(midCfg?.get("paseo.fresh")).toBe("valA");
      const freshCfg = await fixture.reader.readConfig(repoDir, fixture.dirs, {
        runGit: fixture.envRunGit,
      });
      expect(freshCfg?.get("paseo.fresh")).toBe("valB");

      // 2. A >64 KiB older file that is still racy at stampedAtMs (+1995 ms) must remain
      // unsignable (fail closed, not cached) even if the clock ticks past 2 s (+2005 ms)
      // before `stampFile` stats it.
      const bigFixture = await createGlobalConfigFixture({
        fileName: "racy-freshness-big.gitconfig",
        content: `# ${"x".repeat(70 * 1024)}\n[paseo]\n\tbig = yes\n`,
        repoDir,
      });

      bigFixture.clock.startBoundaryCrossing();
      startGitCommandMetrics();
      const bigCfg1 = await bigFixture.reader.readConfig(repoDir, bigFixture.dirs, {
        runGit: bigFixture.envRunGit,
      });
      const bigCfg2 = await bigFixture.reader.readConfig(repoDir, bigFixture.dirs, {
        runGit: bigFixture.envRunGit,
      });
      // Read 2 aged out and cached the >64 KiB file, so Read 3 must hit cache (0 extra spawns).
      const bigCfg3 = await bigFixture.reader.readConfig(repoDir, bigFixture.dirs, {
        runGit: bigFixture.envRunGit,
      });
      const bigMetrics = stopGitCommandMetrics();

      expect(bigCfg1?.get("paseo.big")).toBe("yes");
      expect(bigCfg2?.get("paseo.big")).toBe("yes");
      expect(bigCfg3?.get("paseo.big")).toBe("yes");
      expect(countCommands(bigMetrics, "config")).toBe(2);
    });
  });
});
