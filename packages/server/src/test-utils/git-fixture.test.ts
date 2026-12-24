import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { batchUpdateRefs, createGitFixture } from "./git-fixture.js";
import { createTempDir } from "./temp-dir.js";

describe("git-fixture", () => {
  test("creates a repo on main with an initial commit and deterministic template config", async () => {
    const fixture = await createGitFixture();

    expect(fixture.remoteDir).toBeUndefined();
    expect(existsSync(path.join(fixture.dir, ".git"))).toBe(true);
    expect(existsSync(path.join(fixture.dir, "README.md"))).toBe(true);

    expect(await fixture.git(["symbolic-ref", "--short", "HEAD"])).toBe("main");
    expect(fixture.headOid).toBe(await fixture.git(["rev-parse", "HEAD"]));
    expect(await fixture.git(["rev-list", "--count", "HEAD"])).toBe("1");
    expect(await fixture.git(["log", "-n", "1", "--format=%s"])).toBe("initial commit");

    expect(await fixture.git(["config", "--get", "gc.auto"])).toBe("0");
    expect(await fixture.git(["config", "--get", "maintenance.auto"])).toBe("false");
    expect(await fixture.git(["config", "--get", "core.fsmonitor"])).toBe("false");
    expect(await fixture.git(["config", "--get", "commit.gpgsign"])).toBe("false");
    expect(await fixture.git(["config", "--get", "user.name"])).toBe("Paseo Test");
    expect(await fixture.git(["config", "--get", "user.email"])).toBe("test@paseo.invalid");
    expect(await fixture.git(["config", "--global", "--list"])).toBe("");
  });

  test("keeps an empty initial tree separate from the default template", async () => {
    const dir = await createTempDir("empty-fixture-");
    const fixture = await createGitFixture({ dir, initialCommit: "empty" });
    expect(await fixture.git(["ls-tree", "--name-only", "HEAD"])).toBe("");
    expect(await (await createGitFixture()).git(["ls-tree", "--name-only", "HEAD"])).toBe(
      "README.md",
    );
  });

  test("supports custom initial branch names", async () => {
    const fixture = await createGitFixture({ branch: "develop" });

    expect(await fixture.git(["symbolic-ref", "--short", "HEAD"])).toBe("develop");
    expect(await fixture.git(["rev-list", "--count", "HEAD"])).toBe("1");
  });

  test("isolates copied fixtures from one another and under concurrent creation", async () => {
    const [fixtureA, fixtureB] = await Promise.all([createGitFixture(), createGitFixture()]);

    expect(fixtureA.dir).not.toBe(fixtureB.dir);

    const initialHeadB = await fixtureB.git(["rev-parse", "HEAD"]);
    await writeFile(path.join(fixtureA.dir, "extra.txt"), "only-in-a\n", "utf8");
    await fixtureA.git(["add", "extra.txt"]);
    await fixtureA.git(["commit", "-m", "commit in A"]);

    expect(await fixtureA.git(["rev-list", "--count", "HEAD"])).toBe("2");
    expect(await fixtureB.git(["rev-list", "--count", "HEAD"])).toBe("1");
    expect(await fixtureB.git(["rev-parse", "HEAD"])).toBe(initialHeadB);
    expect(existsSync(path.join(fixtureB.dir, "extra.txt"))).toBe(false);
    expect(await fixtureB.git(["status", "--porcelain"])).toBe("");
  });

  test("provisions an isolated paired bare remote when withRemote is true", async () => {
    const [fixtureA, fixtureB] = await Promise.all([
      createGitFixture({ withRemote: true, branch: "trunk" }),
      createGitFixture({ withRemote: true, branch: "trunk" }),
    ]);

    expect(fixtureA.remoteDir).toBeDefined();
    expect(fixtureB.remoteDir).toBeDefined();
    if (!fixtureA.remoteDir || !fixtureB.remoteDir) {
      return;
    }

    expect(fixtureA.remoteDir).not.toBe(fixtureB.remoteDir);
    expect(await fixtureA.git(["config", "--get", "remote.origin.url"])).toBe(fixtureA.remoteDir);
    expect(await fixtureB.git(["config", "--get", "remote.origin.url"])).toBe(fixtureB.remoteDir);
    expect(await fixtureA.git(["config", "--get", "gc.auto"], { cwd: fixtureA.remoteDir })).toBe(
      "0",
    );
    expect(
      await fixtureA.git(["config", "--get", "maintenance.auto"], { cwd: fixtureA.remoteDir }),
    ).toBe("false");
    expect(await fixtureA.git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])).toBe(
      "origin/trunk",
    );

    await writeFile(path.join(fixtureA.dir, "pushed.txt"), "hello\n", "utf8");
    await fixtureA.git(["add", "pushed.txt"]);
    await fixtureA.git(["commit", "-m", "push to remote A"]);
    const headA = await fixtureA.git(["rev-parse", "HEAD"]);
    await fixtureA.git(["push", "origin", "trunk"]);

    expect(await fixtureA.git(["rev-parse", "refs/heads/trunk"], { cwd: fixtureA.remoteDir })).toBe(
      headA,
    );

    await fixtureB.git(["fetch", "origin"]);
    const headB = await fixtureB.git(["rev-parse", "HEAD"]);
    expect(headB).not.toBe(headA);
    expect(await fixtureB.git(["rev-parse", "refs/heads/trunk"], { cwd: fixtureB.remoteDir })).toBe(
      headB,
    );
  });

  test("ignores ambient GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, and GIT_CONFIG_PARAMETERS", async () => {
    const decoyDir = await createTempDir("paseo-git-decoy-");
    const previousEnv = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
      GIT_CONFIG_PARAMETERS: process.env.GIT_CONFIG_PARAMETERS,
    };

    try {
      process.env.GIT_DIR = path.join(decoyDir, "missing.git");
      process.env.GIT_WORK_TREE = decoyDir;
      process.env.GIT_INDEX_FILE = path.join(decoyDir, "index");
      process.env.GIT_CONFIG_PARAMETERS = "'commit.gpgsign=true'";

      const fixture = await createGitFixture({ branch: "env-branch", withRemote: true });
      expect(path.resolve(await fixture.git(["rev-parse", "--show-toplevel"]))).toBe(
        path.resolve(fixture.dir),
      );
      expect(await fixture.git(["symbolic-ref", "--short", "HEAD"])).toBe("env-branch");
      const blobSha = await fixture.git(["hash-object", "-w", "--stdin"], {
        input: "from-stdin\n",
      });
      expect(blobSha).toMatch(/^[0-9a-f]{40,}$/);
      await batchUpdateRefs(fixture.dir, [
        { action: "create", ref: "refs/heads/env-isolated", target: "HEAD" },
      ]);
      expect(await fixture.git(["rev-parse", "refs/heads/env-isolated"])).toBe(
        await fixture.git(["rev-parse", "HEAD"]),
      );
    } finally {
      restoreEnv("GIT_DIR", previousEnv.GIT_DIR);
      restoreEnv("GIT_WORK_TREE", previousEnv.GIT_WORK_TREE);
      restoreEnv("GIT_INDEX_FILE", previousEnv.GIT_INDEX_FILE);
      restoreEnv("GIT_CONFIG_PARAMETERS", previousEnv.GIT_CONFIG_PARAMETERS);
    }
  });

  test("batchUpdateRefs creates, updates, and deletes refs in one transaction", async () => {
    const fixture = await createGitFixture();
    const commit1 = await fixture.git(["rev-parse", "HEAD"]);

    await writeFile(path.join(fixture.dir, "second.txt"), "second\n", "utf8");
    await fixture.git(["add", "second.txt"]);
    await fixture.git(["commit", "-m", "second commit"]);
    const commit2 = await fixture.git(["rev-parse", "HEAD"]);

    await expect(batchUpdateRefs(fixture.dir, [])).resolves.toBeUndefined();

    const createOps = Array.from({ length: 40 }, (_, index) => ({
      action: "create" as const,
      ref: `refs/heads/batch-${index}`,
      target: commit1,
    }));
    await batchUpdateRefs(fixture.dir, createOps);

    const createdRefs = await fixture.git([
      "for-each-ref",
      "--format=%(refname) %(objectname)",
      "refs/heads/batch-*",
    ]);
    const createdLines = createdRefs.split("\n").filter(Boolean);
    expect(createdLines).toHaveLength(40);
    for (const line of createdLines) {
      expect(line.endsWith(` ${commit1}`)).toBe(true);
    }

    await batchUpdateRefs(fixture.dir, [
      { action: "update", ref: "refs/heads/batch-0", target: commit2 },
      { action: "update", ref: "refs/heads/batch-1", target: commit2, oldTarget: commit1 },
      { action: "delete", ref: "refs/heads/batch-2" },
      { action: "delete", ref: "refs/heads/batch-3", oldTarget: commit1 },
    ]);

    expect(await fixture.git(["rev-parse", "refs/heads/batch-0"])).toBe(commit2);
    expect(await fixture.git(["rev-parse", "refs/heads/batch-1"])).toBe(commit2);
    await expect(fixture.git(["rev-parse", "--verify", "refs/heads/batch-2"])).rejects.toThrow();
    await expect(fixture.git(["rev-parse", "--verify", "refs/heads/batch-3"])).rejects.toThrow();
  });

  test("batchUpdateRefs rejects invalid oldTarget without partial updates", async () => {
    const fixture = await createGitFixture();
    const commit1 = await fixture.git(["rev-parse", "HEAD"]);

    await writeFile(path.join(fixture.dir, "second.txt"), "second\n", "utf8");
    await fixture.git(["add", "second.txt"]);
    await fixture.git(["commit", "-m", "second commit"]);
    const commit2 = await fixture.git(["rev-parse", "HEAD"]);

    await batchUpdateRefs(fixture.dir, [
      { action: "create", ref: "refs/heads/keep-old", target: commit1 },
      { action: "create", ref: "refs/heads/keep-same", target: commit1 },
    ]);

    await expect(
      batchUpdateRefs(fixture.dir, [
        { action: "update", ref: "refs/heads/keep-same", target: commit2 },
        { action: "update", ref: "refs/heads/keep-old", target: commit2, oldTarget: commit2 },
      ]),
    ).rejects.toThrow(/git update-ref --stdin -z failed/);

    expect(await fixture.git(["rev-parse", "refs/heads/keep-same"])).toBe(commit1);
    expect(await fixture.git(["rev-parse", "refs/heads/keep-old"])).toBe(commit1);

    await expect(
      batchUpdateRefs(fixture.dir, [
        { action: "delete", ref: "refs/heads/keep-old", oldTarget: commit2 },
      ]),
    ).rejects.toThrow(/git update-ref --stdin -z failed/);

    expect(await fixture.git(["rev-parse", "refs/heads/keep-old"])).toBe(commit1);
  });

  describe("automatic cleanup (default cleanup: test)", () => {
    const createdRoots: string[] = [];

    afterAll(() => {
      expect(createdRoots).toHaveLength(2);
      for (const root of createdRoots) {
        expect(existsSync(root)).toBe(false);
      }
    });

    test("removes fixture automatically on test finish", async () => {
      const fixture = await createGitFixture({ withRemote: true });
      createdRoots.push(path.dirname(fixture.dir));
      expect(existsSync(fixture.dir)).toBe(true);
      expect(fixture.remoteDir && existsSync(fixture.remoteDir)).toBe(true);
    });

    test("allows calling cleanup() manually without breaking onTestFinished", async () => {
      const fixture = await createGitFixture();
      const root = path.dirname(fixture.dir);
      createdRoots.push(root);

      await fixture.cleanup();
      expect(existsSync(root)).toBe(false);
      await expect(fixture.cleanup()).resolves.toBeUndefined();
    });
  });

  describe("manual cleanup (cleanup: manual)", () => {
    let manualRoot: string | undefined;
    let manualCleanup: (() => Promise<void>) | undefined;

    afterAll(async () => {
      expect(manualRoot).toBeDefined();
      expect(manualCleanup).toBeDefined();
      if (!manualRoot || !manualCleanup) {
        return;
      }

      expect(existsSync(manualRoot)).toBe(true);
      await manualCleanup();
      expect(existsSync(manualRoot)).toBe(false);
      await expect(manualCleanup()).resolves.toBeUndefined();
    });

    test("preserves fixture directory after test finishes until cleanup() is called", async () => {
      const fixture = await createGitFixture({ withRemote: true, cleanup: "manual" });
      manualRoot = path.dirname(fixture.dir);
      manualCleanup = fixture.cleanup;
      expect(existsSync(fixture.dir)).toBe(true);
      expect(fixture.remoteDir && existsSync(fixture.remoteDir)).toBe(true);
    });
  });

  test("populates a caller-owned directory directly when dir is provided", async () => {
    const parent = await createTempDir("paseo-git-caller-dir-");
    const targetDir = path.join(parent, "nested", "repo");
    const fixture = await createGitFixture({ dir: targetDir, branch: "feature" });

    expect(fixture.dir).toBe(targetDir);
    expect(fixture.headOid).toBe(await fixture.git(["rev-parse", "HEAD"]));
    expect(await fixture.git(["symbolic-ref", "--short", "HEAD"])).toBe("feature");
    await expect(fixture.cleanup()).resolves.toBeUndefined();
    expect(existsSync(targetDir)).toBe(true);
  });
});

function restoreEnv(name: string, previousValue: string | undefined): void {
  if (previousValue === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = previousValue;
}
