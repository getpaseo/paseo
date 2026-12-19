import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  refreshRemoteBaseRef,
  resolveBaseRefInput,
  resolveRepositoryDefaultBaseRef,
} from "./worktree-base-ref.js";

function allowConnectionReset(error: NodeJS.ErrnoException): void {
  if (error.code !== "ECONNRESET") throw error;
}

describe("worktree base refs", () => {
  let dir: string;
  let repo: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "base-ref-"));
    repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    writeFileSync(join(repo, "file"), "initial");
    git(repo, "add", "file");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "initial");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("uses local refs without a remote and rejects invalid inputs", async () => {
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/heads/main");
    expect(await resolveBaseRefInput(repo, "main")).toBe("refs/heads/main");
    git(repo, "branch", "wip");
    expect(await resolveBaseRefInput(repo, "wip")).toBe("refs/heads/wip");
    for (const input of [
      "HEAD",
      "origin/HEAD",
      "main..wip",
      "main@{1}",
      "missing",
      "refs/heads/missing",
    ]) {
      await expect(resolveBaseRefInput(repo, input)).rejects.toThrow("Base branch not found");
    }
  });

  it("accepts tags and commit IDs after branch resolution", async () => {
    git(repo, "tag", "-a", "v1", "-m", "version one");
    const commit = git(repo, "rev-parse", "HEAD");
    expect(await resolveBaseRefInput(repo, "v1")).toBe("refs/tags/v1");
    expect(await resolveBaseRefInput(repo, "refs/tags/v1")).toBe("refs/tags/v1");
    expect(await resolveBaseRefInput(repo, commit.slice(0, 12))).toBe(commit);
    git(repo, "branch", "v1");
    expect(await resolveBaseRefInput(repo, "v1")).toBe("refs/heads/v1");
  });

  it("requires a base instead of choosing one", async () => {
    for (const input of ["", "  "]) {
      await expect(resolveBaseRefInput(repo, input)).rejects.toThrow("Base branch is required");
    }
  });

  it("rejects ref expressions instead of freezing them to a commit", async () => {
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "fetch", "origin");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    for (const input of ["@", "origin", "heads/main", "remotes/origin/main", "main~0", "main^"]) {
      await expect(resolveBaseRefInput(repo, input)).rejects.toThrow("Base branch not found");
    }
  });

  it("resolves a bare branch name remote-first even when the local branch is ahead", async () => {
    git(repo, "branch", "feature");
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "fetch", "origin");
    git(repo, "checkout", "feature");
    writeFileSync(join(repo, "local"), "unpushed");
    git(repo, "add", "local");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "unpushed");
    expect(await resolveBaseRefInput(repo, "feature")).toBe("refs/remotes/origin/feature");
    expect(await resolveBaseRefInput(repo, "refs/heads/feature")).toBe("refs/heads/feature");
  });

  it("uses configured tracking before origin, and preserves explicit local refs", async () => {
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "remote", "add", "upstream", remote);
    git(repo, "fetch", "origin");
    git(repo, "fetch", "upstream");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(repo, "branch", "--set-upstream-to=upstream/main", "main");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/upstream/main");
    expect(await resolveBaseRefInput(repo, "main")).toBe("refs/remotes/upstream/main");
    expect(await resolveBaseRefInput(repo, "origin/main")).toBe("refs/remotes/origin/main");
    expect(await resolveBaseRefInput(repo, "refs/heads/main")).toBe("refs/heads/main");
    git(repo, "checkout", "-b", "feature/unrelated");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/upstream/main");
    git(repo, "checkout", "--detach");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/upstream/main");
  });

  it("prefers upstream over origin on a fork clone whose default branch tracks origin", async () => {
    const fork = join(dir, "fork.git");
    const upstream = join(dir, "upstream.git");
    git(dir, "clone", "--bare", repo, fork);
    git(dir, "clone", "--bare", repo, upstream);
    git(repo, "remote", "add", "origin", fork);
    git(repo, "remote", "add", "upstream", upstream);
    git(repo, "fetch", "origin");
    git(repo, "fetch", "upstream");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    git(repo, "branch", "--set-upstream-to=origin/main", "main");

    // Standard `git clone <fork> && git remote add upstream <parent> && git fetch upstream`
    // has no `refs/remotes/upstream/HEAD` symref and leaves `main` tracking `origin/main`.
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/upstream/main");
    expect(await resolveBaseRefInput(repo, "main")).toBe("refs/remotes/upstream/main");
    expect(await resolveBaseRefInput(repo, "origin/main")).toBe("refs/remotes/origin/main");
    expect(await resolveBaseRefInput(repo, "refs/remotes/origin/main")).toBe(
      "refs/remotes/origin/main",
    );
    expect(await resolveBaseRefInput(repo, "refs/heads/main")).toBe("refs/heads/main");

    // When `refs/remotes/upstream/HEAD` points to another default branch name, honor it.
    git(upstream, "branch", "trunk", "main");
    git(repo, "fetch", "upstream");
    git(repo, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/trunk");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/upstream/trunk");

    // Explicit tracking to a third remote still overrides upstream.
    const company = join(dir, "company.git");
    git(dir, "clone", "--bare", repo, company);
    git(repo, "remote", "add", "company", company);
    git(repo, "fetch", "company");
    git(repo, "branch", "--set-upstream-to=company/main", "main");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/company/main");
    expect(await resolveBaseRefInput(repo, "main")).toBe("refs/remotes/company/main");
  });

  it("keeps a local branch whose upstream is a differently named remote branch", async () => {
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "fetch", "origin");
    git(repo, "checkout", "-b", "feature", "origin/main");
    writeFileSync(join(repo, "feature"), "feature work");
    git(repo, "add", "feature");
    git(repo, "-c", "commit.gpgsign=false", "commit", "-m", "feature");
    git(repo, "checkout", "-b", "dev", "origin/main");
    git(repo, "branch", "-D", "main");
    expect(await resolveBaseRefInput(repo, "feature")).toBe("refs/heads/feature");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/origin/main");
  });

  it("fetches the longest matching remote and leaves local and offline refs alone", async () => {
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "remote", "add", "team/company", remote);
    git(repo, "fetch", "team/company");
    const writer = join(dir, "writer");
    git(dir, "clone", remote, writer);
    git(writer, "config", "user.name", "Test");
    git(writer, "config", "user.email", "test@example.com");
    writeFileSync(join(writer, "new"), "new");
    git(writer, "add", "new");
    git(writer, "-c", "commit.gpgsign=false", "commit", "-m", "new");
    git(writer, "push", "origin", "main");
    const old = git(repo, "rev-parse", "refs/remotes/team/company/main");
    await refreshRemoteBaseRef(repo, "refs/heads/main");
    expect(git(repo, "rev-parse", "refs/remotes/team/company/main")).toBe(old);
    expect(await resolveBaseRefInput(repo, "team/company/main")).toBe(
      "refs/remotes/team/company/main",
    );
    await refreshRemoteBaseRef(repo, "refs/remotes/team/company/main");
    expect(git(repo, "rev-parse", "refs/remotes/team/company/main")).toBe(
      git(writer, "rev-parse", "HEAD"),
    );
    git(repo, "remote", "set-url", "team/company", join(dir, "missing"));
    await refreshRemoteBaseRef(repo, "refs/remotes/team/company/main");
    expect(git(repo, "rev-parse", "refs/remotes/team/company/main")).toBe(
      git(writer, "rev-parse", "HEAD"),
    );
  });
  it("uses the upstream of a sole custom branch without a remote HEAD", async () => {
    git(repo, "branch", "-m", "dev");
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "fetch", "origin");
    try {
      git(repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    } catch {
      /* No remote HEAD was created. */
    }
    git(repo, "branch", "--set-upstream-to=origin/dev", "dev");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/origin/dev");
  });

  it("falls back through custom branches in detached and unborn repositories", async () => {
    git(repo, "branch", "-m", "release");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/heads/release");
    git(repo, "branch", "other");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/heads/release");
    git(repo, "checkout", "--detach");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBeNull();
    const empty = join(dir, "empty");
    mkdirSync(empty);
    git(empty, "init", "-b", "main");
    expect(await resolveRepositoryDefaultBaseRef(empty)).toBeNull();
    await expect(resolveBaseRefInput(empty, "main")).rejects.toThrow("Base branch not found");
  });

  it("chooses valid remote HEADs deterministically and ignores stale ones", async () => {
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    for (const name of ["alpha", "upstream"]) {
      git(repo, "remote", "add", name, remote);
      git(repo, "fetch", name);
      git(repo, "symbolic-ref", `refs/remotes/${name}/HEAD`, `refs/remotes/${name}/main`);
    }
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/upstream/main");
    git(repo, "branch", "--set-upstream-to=alpha/main", "main");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/alpha/main");
    git(repo, "symbolic-ref", "refs/remotes/alpha/HEAD", "refs/remotes/alpha/missing");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/upstream/main");
    git(repo, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/missing");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/alpha/main");
  });

  it("uses a cached origin ref even after its remote configuration is absent", async () => {
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
    expect(await resolveBaseRefInput(repo, "main")).toBe("refs/remotes/origin/main");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/origin/main");
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/origin/main");
  });

  it("uses conventional remote branches when no remote HEAD exists", async () => {
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "remote", "add", "company", remote);
    git(repo, "fetch", "company");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/company/main");
    git(repo, "remote", "add", "origin", remote);
    git(repo, "fetch", "origin");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/origin/main");
    git(repo, "branch", "--set-upstream-to=company/main", "main");
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/remotes/company/main");
  });

  it("falls back to a unique remote, or the local branch when remotes are ambiguous", async () => {
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "branch", "release/v2");
    git(repo, "push", remote, "release/v2");
    git(repo, "remote", "add", "one", remote);
    git(repo, "fetch", "one");
    expect(await resolveBaseRefInput(repo, "release/v2")).toBe("refs/remotes/one/release/v2");
    git(repo, "remote", "add", "two", remote);
    git(repo, "fetch", "two");
    expect(await resolveBaseRefInput(repo, "release/v2")).toBe("refs/heads/release/v2");
    git(repo, "branch", "-D", "release/v2");
    await expect(resolveBaseRefInput(repo, "release/v2")).rejects.toThrow("Base branch not found");
  });

  it("excludes synthetic paseo-pr-* remotes from bare branch and default base resolution", async () => {
    const remote = join(dir, "fork-pr.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "branch", "fork-only");
    git(repo, "push", remote, "fork-only");
    git(repo, "branch", "-D", "fork-only");
    git(repo, "remote", "add", "paseo-pr-42", remote);
    git(repo, "fetch", "paseo-pr-42");

    await expect(resolveBaseRefInput(repo, "fork-only")).rejects.toThrow("Base branch not found");
    expect(await resolveBaseRefInput(repo, "paseo-pr-42/fork-only")).toBe(
      "refs/remotes/paseo-pr-42/fork-only",
    );
    expect(await resolveRepositoryDefaultBaseRef(repo)).toBe("refs/heads/main");
  });

  it("resolves fully qualified refs/tags/* inputs without listing all refs", async () => {
    git(repo, "tag", "v1.0.0");
    const { runGitCommand } = await import("./run-git-command.js");
    const tagOnlyRunGit: typeof runGitCommand = async (args, opts) => {
      if (args[0] === "for-each-ref") {
        const res = await runGitCommand(args, opts);
        return { ...res, truncated: true };
      }
      return runGitCommand(args, opts);
    };
    expect(await resolveBaseRefInput(repo, "refs/tags/v1.0.0", tagOnlyRunGit)).toBe(
      "refs/tags/v1.0.0",
    );
  });
  it("falls back to the cached ref when a remote accepts a connection but never answers", async () => {
    const remote = join(dir, "remote.git");
    git(dir, "clone", "--bare", repo, remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "fetch", "origin");
    const cached = git(repo, "rev-parse", "refs/remotes/origin/main");
    const sockets: Socket[] = [];
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", allowConnectionReset);
      socket.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    git(repo, "remote", "set-url", "origin", `ssh://127.0.0.1:${address.port}/repo`);
    try {
      const started = Date.now();
      await refreshRemoteBaseRef(repo, "refs/remotes/origin/main");
      expect(sockets).toHaveLength(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(14000);
      expect(Date.now() - started).toBeLessThan(22000);
      expect(git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(cached);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 25000);
});
