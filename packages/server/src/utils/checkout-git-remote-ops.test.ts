import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toCheckoutError } from "../server/checkout-git-utils.js";
import {
  commit,
  commitAndPush,
  createRemoteWithClones,
  git,
  type RemoteWithClones,
} from "../test-utils/git-clones.js";
import {
  commitChanges,
  fetchCheckoutRemotes,
  getCheckoutSnapshotFacts,
  getCheckoutStatus,
  pullCurrentBranch,
  pushCurrentBranch,
  syncCurrentBranch,
  type RemoteFetchOutcome,
} from "./checkout-git.js";
import { runGitCommand, type RunGitCommand } from "./run-git-command.js";

const PUSH_REJECTED = "Push rejected: fetch and integrate remote changes before pushing again.";
const ESCAPE = String.fromCharCode(27);

// Both clones on `feature`, which tracks origin/feature.
function createClones(): RemoteWithClones {
  const created = createRemoteWithClones();
  git(created.mine, "switch", "-qc", "feature");
  git(created.mine, "push", "-qu", "origin", "feature");
  git(created.theirs, "fetch", "-q");
  git(created.theirs, "switch", "-q", "feature");
  return created;
}

async function failureOf(operation: Promise<unknown>) {
  const error = await operation.then(
    () => {
      throw new Error("Expected the operation to fail");
    },
    (caught: unknown) => caught,
  );
  return toCheckoutError(error);
}

function describeCheckout(cwd: string) {
  return {
    head: git(cwd, "rev-parse", "HEAD"),
    status: git(cwd, "status", "--porcelain"),
    unmerged: git(cwd, "ls-files", "--unmerged"),
  };
}

function startConflictedMerge(cwd: string): void {
  git(cwd, "switch", "-qc", "other", "main");
  commit(cwd, "shared.txt", "other\n");
  git(cwd, "switch", "-q", "feature");
  commit(cwd, "shared.txt", "feature\n");
  expect(() => git(cwd, "merge", "other")).toThrow();
}

// Stands in for a person or tool using the checkout right after Sync first runs the subcommand.
function runAfterGit(subcommand: string, interfere: () => void) {
  let isPending = true;
  const run: RunGitCommand = async (args, options) => {
    const result = await runGitCommand(args, options);
    if (isPending && args.includes(subcommand)) {
      isPending = false;
      interfere();
    }
    return result;
  };
  return { runGitCommand: run };
}

let clones: RemoteWithClones;

beforeEach(() => {
  clones = createClones();
});

describe("commit with unresolved conflicts", () => {
  it("refuses without staging, even from a nested directory, then commits the resolution", async () => {
    const { mine } = clones;
    startConflictedMerge(mine);
    git(mine, "config", "diff.relative", "true");
    const nested = join(mine, "nested");
    mkdirSync(nested);
    writeFileSync(join(nested, "extra.txt"), "extra\n");
    const before = describeCheckout(mine);

    expect(await failureOf(commitChanges(nested, { message: "oops" }))).toEqual({
      code: "MERGE_CONFLICT",
      message: "Resolve merge conflicts before committing.",
    });
    expect(describeCheckout(mine)).toEqual(before);

    writeFileSync(join(mine, "shared.txt"), "resolved\n");
    git(mine, "add", "shared.txt");
    const committed = await commitChanges(nested, { message: "resolve" });
    expect(committed.output).toContain("resolve");
    expect(git(mine, "status", "--porcelain")).toBe("");
  });

  it("reports conflicts apart from ordinary edits", async () => {
    const { mine } = clones;
    writeFileSync(join(mine, "edit.txt"), "edit\n");
    expect(await getCheckoutStatus(mine)).toMatchObject({ isDirty: true, conflictedCount: 0 });

    startConflictedMerge(mine);
    expect(await getCheckoutStatus(mine)).toMatchObject({ isDirty: true, conflictedCount: 1 });
  });
});

describe("commit output", () => {
  it.skipIf(process.platform === "win32")(
    "returns what a failing hook printed, without colors",
    async () => {
      const { mine } = clones;
      const hook = join(mine, ".git", "hooks", "pre-commit");
      mkdirSync(join(mine, ".git", "hooks"), { recursive: true });
      writeFileSync(hook, `#!/bin/sh\nprintf '\\033[31mlint failed\\033[0m\\n' >&2\nexit 1\n`);
      chmodSync(hook, 0o755);
      writeFileSync(join(mine, "new.txt"), "new\n");

      const failure = await failureOf(commitChanges(mine, { message: "blocked" }));
      expect(failure.output).toBe("lint failed");
      expect(failure.output).not.toContain(ESCAPE);
    },
  );
});

describe("fetch", () => {
  it("fetches and prunes every remote, and reports the outcome", async () => {
    const { mine, theirs, root } = clones;
    const forkDir = join(root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", clones.remote, forkDir], { stdio: "pipe" });
    git(mine, "remote", "add", "fork", forkDir);
    git(theirs, "push", "-q", "origin", "HEAD:refs/heads/short-lived");
    git(mine, "fetch", "-q");
    git(theirs, "push", "-q", "origin", "--delete", "short-lived");
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    const outcomes: RemoteFetchOutcome[] = [];

    const fetched = await fetchCheckoutRemotes(mine, {
      onFetched: (outcome) => outcomes.push(outcome),
    });

    expect(outcomes).toEqual([{ attempted: ["fork", "origin"], failures: [] }]);
    expect(fetched.summary).toBe("Fetched new changes.");
    expect(fetched.output).toContain("origin/feature");
    expect(git(mine, "rev-parse", "origin/feature")).toBe(pushed);
    expect(git(mine, "rev-parse", "fork/main")).toBe(git(mine, "rev-parse", "main"));
    expect(git(mine, "branch", "-r", "--list", "origin/short-lived")).toBe("");
    expect(await fetchCheckoutRemotes(mine)).toEqual({ summary: "Already up to date." });
  });

  it("names the remote that failed and still updates the others", async () => {
    const { mine, theirs, root } = clones;
    git(mine, "remote", "add", "gone", join(root, "missing.git"));
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");

    const failure = await failureOf(fetchCheckoutRemotes(mine));

    expect(failure.message).toBe("Could not fetch 'gone'.");
    expect(failure.output).toContain("missing.git");
    expect(git(mine, "rev-parse", "origin/feature")).toBe(pushed);
  });

  it("leaves out a remote configured with skipFetchAll", async () => {
    const { mine, root } = clones;
    git(mine, "remote", "add", "gone.example", join(root, "missing.git"));
    git(mine, "config", "remote.gone.example.skipFetchAll", "true");
    expect((await fetchCheckoutRemotes(mine)).summary).toBe("Already up to date.");
  });

  it("explains that there is nothing to fetch without a remote", async () => {
    git(clones.mine, "remote", "remove", "origin");
    expect(await getCheckoutSnapshotFacts(clones.mine)).toMatchObject({
      hasConfiguredRemote: false,
    });
    expect((await failureOf(fetchCheckoutRemotes(clones.mine))).message).toBe(
      "This repository has no remotes to fetch.",
    );
  });

  it("can fetch a non-origin remote even when no branch tracks it", async () => {
    const { mine } = clones;
    const url = git(mine, "remote", "get-url", "origin");
    git(mine, "remote", "remove", "origin");
    git(mine, "remote", "add", "backup", url);

    expect(await getCheckoutSnapshotFacts(mine)).toMatchObject({
      hasConfiguredRemote: true,
      remoteUrl: null,
      fetchRemotes: [],
    });
    await fetchCheckoutRemotes(mine);
    expect(git(mine, "rev-parse", "backup/feature")).toBe(git(mine, "rev-parse", "HEAD"));
  });
});

describe("pull", () => {
  it("rebases local commits onto the upstream when asked", async () => {
    const { mine, theirs } = clones;
    git(mine, "config", "pull.rebase", "false");
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    commit(mine, "mine.txt", "mine\n");

    await pullCurrentBranch(mine, { rebase: true });

    expect(git(mine, "rev-parse", "HEAD~1")).toBe(pushed);
    expect(git(mine, "log", "-1", "--format=%s")).toBe("write mine.txt");
  });

  it.each([{ rebase: true }, { rebase: false }])(
    "leaves the checkout as it was when changes conflict (%o)",
    async (options) => {
      const { mine, theirs } = clones;
      git(mine, "config", "pull.rebase", "false");
      commitAndPush(theirs, "shared.txt", "theirs\n");
      commit(mine, "shared.txt", "mine\n");
      const before = describeCheckout(mine);

      const failure = await failureOf(pullCurrentBranch(mine, options));

      expect(failure.code).toBe("MERGE_CONFLICT");
      expect(failure.message).toBe("Pull stopped: remote changes conflict with local commits.");
      expect(failure.output).toContain("shared.txt");
      expect(describeCheckout(mine)).toEqual(before);
    },
  );
});

describe("push", () => {
  it("explains a non-fast-forward rejection and keeps Git's own words", async () => {
    const { mine, theirs, remote } = clones;
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    commit(mine, "mine.txt", "mine\n");

    const failure = await failureOf(pushCurrentBranch(mine));

    expect(failure).toMatchObject({ code: "UNKNOWN", message: PUSH_REJECTED });
    expect(failure.output).toContain("[rejected]");
    expect(git(remote, "rev-parse", "feature")).toBe(pushed);
  });

  it.skipIf(process.platform === "win32")(
    "does not blame remote changes when the server refuses the push",
    async () => {
      const { mine, remote } = clones;
      const hook = join(remote, "hooks", "pre-receive");
      mkdirSync(join(remote, "hooks"), { recursive: true });
      writeFileSync(hook, "#!/bin/sh\necho 'branch is protected' >&2\nexit 1\n");
      chmodSync(hook, 0o755);
      commit(mine, "mine.txt", "mine\n");

      const failure = await failureOf(pushCurrentBranch(mine));

      expect(failure.message).not.toBe(PUSH_REJECTED);
      expect(failure.output).toContain("branch is protected");
    },
  );

  it("force pushes a rewritten branch that nobody else has touched", async () => {
    const { mine, remote } = clones;
    commitAndPush(mine, "mine.txt", "first\n");
    git(mine, "commit", "-q", "--amend", "-m", "rewritten");
    expect((await failureOf(pushCurrentBranch(mine))).message).toBe(PUSH_REJECTED);

    await pushCurrentBranch(mine, { forceWithLease: true });

    expect(git(remote, "rev-parse", "feature")).toBe(git(mine, "rev-parse", "HEAD"));
  });

  it.each([{ fetchedInBackground: false }, { fetchedInBackground: true }])(
    "never force pushes over commits this branch has not seen (%o)",
    async ({ fetchedInBackground }) => {
      const { mine, theirs, remote } = clones;
      const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
      if (fetchedInBackground) git(mine, "fetch", "-q");
      git(mine, "commit", "-q", "--amend", "-m", "rewritten");

      const failure = await failureOf(pushCurrentBranch(mine, { forceWithLease: true }));

      expect(failure.message).toBe(PUSH_REJECTED);
      expect(git(remote, "rev-parse", "feature")).toBe(pushed);
    },
  );

  it("force pushes a pull request checkout whose push remote has no remote-tracking refs", async () => {
    const { mine, theirs, remote } = clones;
    git(mine, "switch", "-qc", "pr-7", "--track", "origin/feature");
    git(mine, "config", "remote.pr-push.url", remote);
    git(mine, "config", "remote.pr-push.push", "HEAD:refs/heads/feature");
    git(mine, "config", "branch.pr-7.pushRemote", "pr-push");
    commit(mine, "mine.txt", "mine\n");
    await pushCurrentBranch(mine);
    git(mine, "commit", "-q", "--amend", "-m", "rewritten");

    await pushCurrentBranch(mine, { forceWithLease: true });

    const forced = git(mine, "rev-parse", "HEAD");
    expect(git(remote, "rev-parse", "feature")).toBe(forced);

    git(theirs, "fetch", "-q");
    git(theirs, "reset", "-q", "--hard", "origin/feature");
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    git(mine, "commit", "-q", "--amend", "-m", "rewritten again");
    expect((await failureOf(pushCurrentBranch(mine, { forceWithLease: true }))).message).toBe(
      PUSH_REJECTED,
    );
    expect(git(remote, "rev-parse", "feature")).toBe(pushed);
  });
});

describe("sync", () => {
  it("pulls, then pushes, honoring the repository's pull.rebase", async () => {
    const { mine, theirs, remote } = clones;
    git(mine, "config", "pull.rebase", "true");
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    commit(mine, "mine.txt", "mine\n");

    const synced = await syncCurrentBranch(mine);

    expect(synced.summary).toBe("Pulled 1 commit. Pushed 1 commit.");
    expect(synced.output).toContain("origin/feature");
    expect(git(mine, "rev-parse", "HEAD~1")).toBe(pushed);
    expect(git(remote, "rev-parse", "feature")).toBe(git(mine, "rev-parse", "HEAD"));
    expect(await syncCurrentBranch(mine)).toEqual({ summary: "Already up to date." });
  });

  it("publishes a branch that has no upstream", async () => {
    const { mine, remote } = clones;
    git(mine, "switch", "-qc", "fresh");
    commit(mine, "fresh.txt", "fresh\n");

    expect((await syncCurrentBranch(mine)).summary).toBe("Published the branch.");
    expect(git(remote, "rev-parse", "fresh")).toBe(git(mine, "rev-parse", "HEAD"));
    expect(git(mine, "rev-parse", "--abbrev-ref", "fresh@{upstream}")).toBe("origin/fresh");
  });

  it("catches a conflict before the checkout changes", async () => {
    const { mine, theirs, remote } = clones;
    git(mine, "config", "pull.rebase", "false");
    const pushed = commitAndPush(theirs, "shared.txt", "theirs\n");
    commit(mine, "shared.txt", "mine\n");
    const before = describeCheckout(mine);
    const reflog = git(mine, "reflog");

    const failure = await failureOf(syncCurrentBranch(mine));

    expect(failure).toMatchObject({
      code: "MERGE_CONFLICT",
      message: "Sync stopped: pulling remote changes would conflict with local commits.",
    });
    expect(failure.output).toContain("shared.txt");
    expect(describeCheckout(mine)).toEqual(before);
    expect(git(mine, "reflog")).toBe(reflog);
    expect(readFileSync(join(mine, "shared.txt"), "utf8")).toBe("mine\n");
    expect(git(remote, "rev-parse", "feature")).toBe(pushed);
  });

  it("fetches but goes no further with local changes or unresolved conflicts", async () => {
    const { mine, theirs } = clones;
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    writeFileSync(join(mine, "edit.txt"), "edit\n");
    const edited = describeCheckout(mine);

    expect((await failureOf(syncCurrentBranch(mine))).message).toBe(
      "Commit or discard local changes before syncing.",
    );
    expect(describeCheckout(mine)).toEqual(edited);
    expect(git(mine, "rev-parse", "origin/feature")).toBe(pushed);

    startConflictedMerge(mine);
    const conflicted = describeCheckout(mine);
    expect(await failureOf(syncCurrentBranch(mine))).toEqual({
      code: "MERGE_CONFLICT",
      message: "Resolve merge conflicts before syncing.",
    });
    expect(describeCheckout(mine)).toEqual(conflicted);
  });

  it("does not bring back a branch that was deleted on the remote", async () => {
    const { mine, theirs, remote } = clones;
    git(theirs, "push", "-q", "origin", "--delete", "feature");

    expect((await failureOf(syncCurrentBranch(mine))).message).toBe(
      "Sync stopped: 'feature' no longer exists on the remote.",
    );
    expect(git(remote, "branch", "--list", "feature")).toBe("");
  });

  it("notices the deletion on a remote that `git fetch --all` would skip", async () => {
    const { mine, theirs, remote, root } = clones;
    const forkDir = join(root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", remote, forkDir], { stdio: "pipe" });
    git(mine, "remote", "add", "fork", forkDir);
    git(mine, "config", "remote.origin.skipFetchAll", "true");
    git(theirs, "push", "-q", "origin", "--delete", "feature");
    commit(mine, "mine.txt", "mine\n");

    expect((await failureOf(syncCurrentBranch(mine))).message).toBe(
      "Sync stopped: 'feature' no longer exists on the remote.",
    );
    expect(git(remote, "branch", "--list", "feature")).toBe("");
  });

  it("notices the deletion of a branch that the remote's fetch rules exclude", async () => {
    const { mine, theirs, remote } = clones;
    git(mine, "config", "--add", "remote.origin.fetch", "^refs/heads/feature");
    git(theirs, "push", "-q", "origin", "--delete", "feature");
    commit(mine, "mine.txt", "mine\n");

    const failure = await failureOf(syncCurrentBranch(mine));

    expect(failure.message).toBe("Sync stopped: the remote branch was changed or deleted.");
    expect(failure.output).toContain("[rejected]");
    expect(git(remote, "branch", "--list", "feature")).toBe("");
  });

  it("does not drop a commit that something else fetches while it runs", async () => {
    const { mine, theirs, remote } = clones;
    commit(mine, "mine.txt", "mine\n");
    const context = runAfterGit("status", () => {
      commitAndPush(theirs, "theirs.txt", "theirs\n");
      git(mine, "fetch", "-q");
    });

    const failure = await failureOf(syncCurrentBranch(mine, {}, context));

    expect(failure.message).toBe(PUSH_REJECTED);
    expect(git(remote, "rev-parse", "feature")).toBe(git(theirs, "rev-parse", "HEAD"));
  });

  it("does not rewind the remote branch when HEAD is reset while it runs", async () => {
    const { mine, remote } = clones;
    commitAndPush(mine, "first.txt", "first\n");
    const pushed = commitAndPush(mine, "second.txt", "second\n");
    commit(mine, "third.txt", "third\n");
    const context = runAfterGit("rev-list", () => git(mine, "reset", "-q", "--hard", "HEAD~2"));

    await syncCurrentBranch(mine, {}, context);

    expect(git(remote, "merge-base", "feature", pushed)).toBe(pushed);
  });

  it("still syncs a branch that a narrowed fetch rule no longer tracks", async () => {
    const { mine, theirs, remote } = clones;
    git(mine, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    git(mine, "config", "pull.rebase", "true");
    commitAndPush(theirs, "theirs.txt", "theirs\n");
    commit(mine, "mine.txt", "mine\n");

    expect((await syncCurrentBranch(mine)).summary).toBe("Synced with the remote.");
    expect(git(remote, "rev-parse", "feature")).toBe(git(mine, "rev-parse", "HEAD"));
  });

  it("pushes to the branch's own push remote when it is level with its upstream", async () => {
    const { mine, theirs, root, remote } = clones;
    const forkDir = join(root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", remote, forkDir], { stdio: "pipe" });
    git(mine, "remote", "add", "fork", forkDir);
    git(mine, "config", "remote.fork.push", "HEAD:refs/heads/feature");
    git(mine, "config", "branch.feature.pushRemote", "fork");
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    git(mine, "pull", "-q");

    expect((await syncCurrentBranch(mine)).summary).toBe("Pushed 1 commit.");
    expect(git(forkDir, "rev-parse", "feature")).toBe(pushed);
    expect((await syncCurrentBranch(mine)).summary).toBe("Already up to date.");
  });

  it("is held back only by the remotes this branch uses", async () => {
    const { mine, theirs, root } = clones;
    git(mine, "remote", "add", "gone", join(root, "missing.git"));
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    expect((await syncCurrentBranch(mine)).summary).toBe("Pulled 1 commit.");
    expect(git(mine, "rev-parse", "HEAD")).toBe(pushed);

    git(mine, "remote", "set-url", "origin", join(root, "missing.git"));
    expect((await failureOf(syncCurrentBranch(mine))).message).toBe("Could not fetch 'origin'.");
  });

  it("asks for a branch when HEAD is detached", async () => {
    git(clones.mine, "switch", "-q", "--detach");
    expect((await failureOf(syncCurrentBranch(clones.mine))).message).toBe(
      "Check out a branch with at least one commit before syncing.",
    );
  });
});

describe("a branch switch or reset by something else", () => {
  // `private` is one commit ahead of `feature`, which is level with origin/feature.
  function addPrivateBranch(cwd: string): void {
    git(cwd, "switch", "-qc", "private");
    commit(cwd, "private.txt", "private\n");
    git(cwd, "switch", "-q", "feature");
  }

  it.each(["fetch", "status"])(
    "sync keeps to its branch after a switch during %s",
    async (step) => {
      const { mine, remote } = clones;
      addPrivateBranch(mine);
      const feature = git(remote, "rev-parse", "feature");
      const context = runAfterGit(step, () => git(mine, "switch", "-q", "private"));

      await syncCurrentBranch(mine, {}, context).catch(() => {});

      expect(git(remote, "rev-parse", "feature")).toBe(feature);
      expect(git(remote, "branch", "--list", "private")).toBe("");
    },
  );

  it("sync explains that it stopped because of the switch", async () => {
    const { mine } = clones;
    addPrivateBranch(mine);
    const context = runAfterGit("fetch", () => git(mine, "switch", "-q", "private"));

    expect((await failureOf(syncCurrentBranch(mine, {}, context))).message).toBe(
      "Sync stopped: the checkout switched to 'private' in the meantime.",
    );
  });

  it("sync does not pull into the branch switched to", async () => {
    const { mine, theirs } = clones;
    addPrivateBranch(mine);
    git(mine, "push", "-qu", "origin", "private");
    git(theirs, "fetch", "-q");
    commitAndPush(theirs, "theirs.txt", "theirs\n");
    git(theirs, "switch", "-q", "private");
    commitAndPush(theirs, "theirs-private.txt", "theirs\n");
    const tips = git(mine, "rev-parse", "feature", "private");
    const context = runAfterGit("merge-tree", () => git(mine, "switch", "-q", "private"));

    const failure = await failureOf(syncCurrentBranch(mine, {}, context));

    expect(git(mine, "rev-parse", "feature", "private")).toBe(tips);
    expect(failure.message).toBe(
      "Sync stopped: the checkout switched to 'private' in the meantime.",
    );
  });

  it("force push sends the branch it checked", async () => {
    const { mine, remote } = clones;
    addPrivateBranch(mine);
    const feature = git(mine, "rev-parse", "feature");
    const context = runAfterGit("reflog", () => git(mine, "switch", "-q", "private"));

    await pushCurrentBranch(mine, { forceWithLease: true }, context);

    expect(git(remote, "rev-parse", "feature")).toBe(feature);
  });

  it("records what sync pushed, not what HEAD became", async () => {
    const { mine, remote } = clones;
    git(mine, "config", "remote.pr-push.url", remote);
    git(mine, "config", "remote.pr-push.push", "HEAD:refs/heads/feature");
    git(mine, "config", "branch.feature.pushRemote", "pr-push");
    const pushed = commit(mine, "mine.txt", "mine\n");
    const context = runAfterGit("push", () => git(mine, "reset", "-q", "--hard", "HEAD~1"));

    await syncCurrentBranch(mine, {}, context);

    expect(git(remote, "rev-parse", "feature")).toBe(pushed);
    expect(git(mine, "rev-parse", "origin/feature")).toBe(pushed);
  });
});

describe("an operation that outlasts the client", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Runs real Git through the caller's runner, with each `slow` command taking three minutes.
  function recordGit(slow: string) {
    const commands: string[] = [];
    const run: RunGitCommand = async (args, options) => {
      commands.push(args[0]);
      const result = await runGitCommand(args, options);
      if (args[0] === slow) vi.advanceTimersByTime(180_000);
      return result;
    };
    return { commands, context: { runGitCommand: run } };
  }

  it("does not start integrating or publishing once the time is up", async () => {
    const { mine, theirs, root, remote } = clones;
    const forkDir = join(root, "fork.git");
    execFileSync("git", ["clone", "-q", "--bare", remote, forkDir], { stdio: "pipe" });
    git(mine, "remote", "add", "fork", forkDir);
    const pushed = commitAndPush(theirs, "theirs.txt", "theirs\n");
    const mineHead = commit(mine, "mine.txt", "mine\n");
    const { commands, context } = recordGit("fetch");

    const failure = await failureOf(syncCurrentBranch(mine, {}, context));

    expect(failure.message).toBe(
      "Stopped before finishing, because Git took longer than 5 minutes.",
    );
    expect(commands).not.toContain("push");
    expect(git(mine, "rev-parse", "HEAD")).toBe(mineHead);
    expect(git(remote, "rev-parse", "feature")).toBe(pushed);
  });

  it("reports only the remotes it got to", async () => {
    const { mine, remote } = clones;
    for (const name of ["second", "third"]) git(mine, "remote", "add", name, remote);
    const outcomes: RemoteFetchOutcome[] = [];
    const { context } = recordGit("fetch");

    await failureOf(
      fetchCheckoutRemotes(mine, { onFetched: (outcome) => outcomes.push(outcome) }, context),
    );

    expect(outcomes).toEqual([{ attempted: ["origin", "second"], failures: [] }]);
  });

  it("runs every step of a sync through the caller's Git runner", async () => {
    const { mine, theirs } = clones;
    git(mine, "config", "pull.rebase", "true");
    commitAndPush(theirs, "theirs.txt", "theirs\n");
    commit(mine, "mine.txt", "mine\n");
    const { commands, context } = recordGit("none");

    await syncCurrentBranch(mine, {}, context);

    expect(commands.filter((name) => ["fetch", "pull", "push"].includes(name))).toEqual([
      "fetch",
      "pull",
      "push",
    ]);
  });
});
