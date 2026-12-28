import { execFileSync } from "node:child_process";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckoutFetchState, CheckoutStatusResponse } from "@getpaseo/protocol/messages";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTempDirSync } from "../test-utils/temp-dir.js";
import { RemoteFetchError } from "../utils/checkout-git.js";
import { isPlatform } from "../test-utils/platform.js";
import { buildCheckoutStatusPayloadFromSnapshot } from "./checkout/status-projection.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";

type StatusPayload = CheckoutStatusResponse["payload"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function commit(cwd: string, file: string, content: string): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-qm", `write ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

function clone(remote: string, path: string): string {
  execFileSync("git", ["clone", "-q", remote, path], { stdio: "pipe" });
  git(path, "config", "user.email", "test@test.com");
  git(path, "config", "user.name", "Test");
  git(path, "config", "commit.gpgsign", "false");
  return path;
}

/** A real checkout whose origin refuses to talk until `signIn` is called. */
function createCheckoutBehindSignIn() {
  const root = createTempDirSync("workspace-git-fetch-state-");
  const remote = join(root, "remote.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", remote], { stdio: "pipe" });
  const mine = clone(remote, join(root, "mine"));
  git(mine, "switch", "-qc", "main");
  commit(mine, "shared.txt", "base\n");
  git(mine, "push", "-qu", "origin", "main");
  const theirs = clone(remote, join(root, "theirs"));

  const signedOut = join(root, "signed-out");
  const uploadPack = join(root, "upload-pack");
  writeFileSync(signedOut, "");
  writeFileSync(
    uploadPack,
    `#!/bin/sh\nif [ -e "${signedOut}" ]; then\n  echo "git@example.com: Permission denied (publickey)." >&2\n  exit 128\nfi\nexec git-upload-pack "$@"\n`,
  );
  chmodSync(uploadPack, 0o755);
  git(mine, "config", "remote.origin.uploadpack", uploadPack);
  return { root, mine, theirs, signIn: () => rmSync(signedOut) };
}

function observeStatuses(service: WorkspaceGitServiceImpl, cwd: string) {
  const statuses: StatusPayload[] = [];
  const subscription = service.registerWorkspace({ cwd }, (snapshot) => {
    statuses.push(buildCheckoutStatusPayloadFromSnapshot({ cwd, requestId: "status", snapshot }));
  });
  const latest = () => {
    const status = statuses.at(-1);
    if (!status?.isGit) throw new Error("No checkout status was published yet");
    return status;
  };
  return {
    latest,
    fetchStatuses: () =>
      statuses
        .map((status) => (status.isGit ? status.fetchState?.status : undefined))
        .filter((status, index, all) => status !== undefined && status !== all[index - 1]),
    waitForFetchState: (expected: Partial<CheckoutFetchState>) =>
      vi.waitFor(() => expect(latest().fetchState).toMatchObject(expected), { timeout: 10_000 }),
    unsubscribe: () => subscription.unsubscribe(),
  };
}

describe.skipIf(isPlatform("win32"))("the fetch state of a real checkout", () => {
  let checkout: ReturnType<typeof createCheckoutBehindSignIn>;
  let service: WorkspaceGitServiceImpl;

  beforeEach(() => {
    checkout = createCheckoutBehindSignIn();
    service = new WorkspaceGitServiceImpl({
      logger: pino({ level: "silent" }),
      paseoHome: join(checkout.root, "paseo-home"),
    });
  });

  afterEach(async () => {
    await service.dispose();
  });

  test("a manual fetch clears a paused sign-in and publishes the new commits", async () => {
    const { mine, theirs, signIn } = checkout;
    const observed = observeStatuses(service, mine);
    await observed.waitForFetchState({ status: "paused-auth", lastFetchedAt: null });
    expect(observed.latest().fetchState?.lastError).toContain("Permission denied (publickey)");

    commit(theirs, "theirs.txt", "theirs\n");
    git(theirs, "push", "-q");
    signIn();
    const fetched = await service.fetchRemotes(mine);

    expect(fetched).toEqual({
      summary: "Fetched new changes.",
      output: expect.stringContaining("main       -> origin/main"),
    });
    await vi.waitFor(() => expect(observed.latest().behindOfOrigin).toBe(1), { timeout: 10_000 });
    expect(observed.latest().fetchState).toEqual({
      status: "idle",
      lastFetchedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      lastError: null,
    });
    expect(observed.fetchStatuses()).toEqual(["fetching", "paused-auth", "fetching", "idle"]);
    observed.unsubscribe();
  });

  test("a manual fetch that is still refused reports it and stays paused", async () => {
    const { mine } = checkout;
    const observed = observeStatuses(service, mine);
    await observed.waitForFetchState({ status: "paused-auth" });

    await expect(service.fetchRemotes(mine)).rejects.toThrow(RemoteFetchError);

    expect(observed.latest().fetchState).toMatchObject({
      status: "paused-auth",
      lastFetchedAt: null,
      lastError: expect.stringContaining("Permission denied (publickey)"),
    });
    observed.unsubscribe();
  });

  test("sync pulls and pushes, and its fetch clears a paused sign-in too", async () => {
    const { mine, theirs, signIn } = checkout;
    const observed = observeStatuses(service, mine);
    await observed.waitForFetchState({ status: "paused-auth" });
    commit(theirs, "theirs.txt", "theirs\n");
    git(theirs, "push", "-q");
    commit(mine, "mine.txt", "mine\n");
    git(mine, "config", "pull.rebase", "true");
    signIn();

    const synced = await service.syncCurrentBranch(mine);

    expect(synced.summary).toBe("Pulled 1 commit. Pushed 1 commit.");
    expect(git(mine, "rev-parse", "HEAD")).toBe(
      git(mine, "ls-remote", "origin", "main").slice(0, 40),
    );
    await observed.waitForFetchState({ status: "idle", lastError: null });
    observed.unsubscribe();
  });

  test("a detached HEAD with a conflict reports its short SHA and the conflicted files", async () => {
    const { mine, signIn } = checkout;
    signIn();
    git(mine, "switch", "-qc", "other");
    commit(mine, "shared.txt", "other\n");
    git(mine, "switch", "-q", "main");
    commit(mine, "shared.txt", "main\n");
    git(mine, "switch", "-q", "--detach");
    expect(() => git(mine, "merge", "other")).toThrow();

    const snapshot = await service.getGitSnapshot(mine, { force: true, reason: "test" });

    expect(
      buildCheckoutStatusPayloadFromSnapshot({ cwd: mine, requestId: "status", snapshot }),
    ).toMatchObject({
      currentBranch: null,
      headShortSha: git(mine, "rev-parse", "HEAD").slice(0, 7),
      isDirty: true,
      hasConflicts: true,
      conflictedCount: 1,
    });
  });
});
