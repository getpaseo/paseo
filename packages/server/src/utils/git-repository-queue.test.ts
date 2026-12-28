import { execFileSync } from "node:child_process";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { createTempDir } from "../test-utils/temp-dir.js";
import { commitChanges, discardChanges } from "./checkout-git.js";
import {
  createGitRepositoryQueue,
  runBackgroundGitRepositoryOperation,
  runGitRepositoryOperation,
} from "./git-repository-queue.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

async function createRepository(): Promise<string> {
  const root = await realpath(await createTempDir("paseo-git-queue-"));
  const repo = join(root, "repo");
  git(root, ["init", "-b", "main", repo]);
  git(repo, ["config", "user.name", "Fixture"]);
  git(repo, ["config", "user.email", "fixture@example.invalid"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(repo, "a.txt"), "one\n");
  git(repo, ["add", "a.txt"]);
  git(repo, ["commit", "-m", "one"]);
  return repo;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("git repository queue", () => {
  test("runs operations from every checkout of one repository in submission order", async () => {
    const repo = await createRepository();
    const linked = join(repo, "..", "linked");
    git(repo, ["worktree", "add", "-b", "feature", linked]);
    const other = await createRepository();
    const queue = createGitRepositoryQueue();
    const release = deferred();
    const events: string[] = [];

    const first = queue.run(repo, async () => {
      events.push("first started");
      await release.promise;
      events.push("first finished");
    });
    const second = queue.run(linked, async () => {
      events.push("second");
    });
    const third = queue.run(join(repo, ".git"), async () => {
      events.push("third");
    });
    // Operations are admitted in order, so once this later one runs the others are waiting.
    await queue.run(other, async () => {
      events.push("other repository");
    });

    expect(events).toEqual(["first started", "other repository"]);
    release.resolve();
    await Promise.all([first, second, third]);
    expect(events).toEqual([
      "first started",
      "other repository",
      "first finished",
      "second",
      "third",
    ]);
  });

  test("a failed operation rejects its caller and the next one still runs", async () => {
    const repo = await createRepository();
    const queue = createGitRepositoryQueue();

    const failing = queue.run(repo, async () => {
      throw new Error("push rejected");
    });
    const throwingSynchronously = queue.run(repo, () => {
      throw new Error("bad arguments");
    });
    const next = queue.run(repo, async () => "ran");

    await expect(failing).rejects.toThrow("push rejected");
    await expect(throwingSynchronously).rejects.toThrow("bad arguments");
    await expect(next).resolves.toBe("ran");
  });

  test("forgets a repository once its operations drain", async () => {
    const repo = await createRepository();
    const other = await createRepository();
    const queue = createGitRepositoryQueue();

    const operations = [
      queue.run(repo, async () => {}),
      queue.run(other, async () => {
        throw new Error("failed");
      }),
    ];
    await Promise.allSettled(operations);
    // A later operation on the same repository runs after the drained entry is released.
    await queue.run(repo, async () => {});

    expect(queue.pendingRepositoryCount()).toBe(0);
  });
});

describe("checkout mutations", () => {
  test("a commit waits for a sibling worktree's turn", async () => {
    const repo = await createRepository();
    const linked = join(repo, "..", "linked");
    git(repo, ["worktree", "add", "-b", "feature", linked]);
    await writeFile(join(linked, "a.txt"), "feature\n");
    const release = deferred();

    const holding = runGitRepositoryOperation(repo, () => release.promise);
    const commit = commitChanges(linked, { message: "from feature", addAll: true });
    const headOnNextTurn = runGitRepositoryOperation(repo, async () =>
      git(linked, ["log", "-1", "--format=%s"]),
    );
    release.resolve();

    await expect(headOnNextTurn).resolves.toBe("from feature");
    await Promise.all([holding, commit]);
  });

  test("a discard that waited too long never runs, so later edits survive", async () => {
    const repo = await createRepository();
    const file = join(repo, "a.txt");
    await writeFile(file, "discard me\n");
    const release = deferred();
    const holding = runBackgroundGitRepositoryOperation(repo, () => release.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    try {
      const discard = expect(discardChanges(repo, ["a.txt"])).rejects.toThrow(
        "Another Git operation is still running",
      );
      await vi.advanceTimersByTimeAsync(30_000);
      await discard;
    } finally {
      vi.useRealTimers();
    }
    await writeFile(file, "keep me\n");
    release.resolve();
    await holding;
    await runGitRepositoryOperation(repo, async () => {});

    expect(await readFile(file, "utf8")).toBe("keep me\n");
  });
});
