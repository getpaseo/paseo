import { describe, expect, test } from "vitest";
import { createNoGitWorkspaceRuntimeSnapshot } from "./test-utils/workspace-git-service-stub.js";
import { WorkspaceForgeRefresher } from "./workspace-forge-refresh.js";
import type { WorkspaceGitRuntimeSnapshot } from "./workspace-git-service.js";

const CWD = "/work/app";

/** A checkout whose lookups finish only when the test says so. */
function createCheckout() {
  let nowMs = 0;
  let head = { currentBranch: "search", headSha: "sha-1" };
  let title = "First";
  const lookups: Array<{ finish(): void; fail(error: Error): void }> = [];
  const waiting: Array<{ count: number; reached: () => void }> = [];

  const read = (): WorkspaceGitRuntimeSnapshot => {
    const base = createNoGitWorkspaceRuntimeSnapshot(CWD);
    return {
      ...base,
      git: { ...base.git, isGit: true, remoteUrl: "https://github.com/acme/app.git", ...head },
      forge: {
        ...base.forge,
        pullRequest: {
          url: "https://github.com/acme/app/pull/1",
          title,
          state: "open",
          baseRefName: "main",
          headRefName: head.currentBranch,
          isMerged: false,
        },
      },
    };
  };

  const refresher = new WorkspaceForgeRefresher({
    nowMs: () => nowMs,
    readLocal: async () => read(),
    lookUp: () =>
      new Promise((resolve, reject) => {
        const startedOn = read();
        lookups.push({ finish: () => resolve(startedOn), fail: reject });
        for (const waiter of waiting) {
          if (lookups.length >= waiter.count) waiter.reached();
        }
      }),
  });

  return {
    refresh: () => refresher.refresh(CWD),
    lookups,
    lookupStarted: (count: number) =>
      new Promise<void>((resolve) => {
        if (lookups.length >= count) resolve();
        else waiting.push({ count, reached: resolve });
      }),
    advance: (ms: number) => {
      nowMs += ms;
    },
    commit: (headSha: string) => {
      head = { ...head, headSha };
    },
    switchBranch: (currentBranch: string) => {
      head = { currentBranch, headSha: `sha-of-${currentBranch}` };
    },
    retitle: (next: string) => {
      title = next;
    },
  };
}

describe("WorkspaceForgeRefresher", () => {
  test("callers that arrive during a lookup share it", async () => {
    const checkout = createCheckout();
    const calls = [checkout.refresh(), checkout.refresh(), checkout.refresh()];
    await checkout.lookupStarted(1);
    checkout.lookups[0].finish();

    const results = await Promise.all(calls);
    expect(results.map((result) => result.git.headSha)).toEqual(["sha-1", "sha-1", "sha-1"]);
    expect(checkout.lookups).toHaveLength(1);
  });

  test("a caller that arrives after a branch switch gets the new branch", async () => {
    const checkout = createCheckout();
    const before = checkout.refresh();
    await checkout.lookupStarted(1);
    checkout.switchBranch("filters");
    const after = checkout.refresh();

    checkout.lookups[0].finish();
    expect((await before).git.currentBranch).toBe("search");
    await checkout.lookupStarted(2);
    checkout.lookups[1].finish();
    expect((await after).git.currentBranch).toBe("filters");
  });

  test("returns the current state for five seconds, then looks up again", async () => {
    const checkout = createCheckout();
    const first = checkout.refresh();
    checkout.lookups[0].finish();
    await first;

    checkout.advance(4_999);
    checkout.retitle("Updated by a poll");
    expect((await checkout.refresh()).forge.pullRequest?.title).toBe("Updated by a poll");
    expect(checkout.lookups).toHaveLength(1);

    checkout.advance(1);
    const later = checkout.refresh();
    await checkout.lookupStarted(2);
    checkout.lookups[1].finish();
    await later;
  });

  test("a new commit looks up again right away", async () => {
    const checkout = createCheckout();
    const first = checkout.refresh();
    checkout.lookups[0].finish();
    await first;

    checkout.commit("sha-2");
    const second = checkout.refresh();
    await checkout.lookupStarted(2);
    checkout.lookups[1].finish();
    expect((await second).git.headSha).toBe("sha-2");
  });

  test("a failed lookup rejects its caller, and callers waiting behind it try again", async () => {
    const checkout = createCheckout();
    const first = checkout.refresh();
    const waiting = checkout.refresh();
    const failed = expect(first).rejects.toThrow("git is gone");
    checkout.lookups[0].fail(new Error("git is gone"));
    await failed;

    await Promise.race([checkout.lookupStarted(2), waiting]);
    checkout.lookups[1].finish();
    expect((await waiting).git.headSha).toBe("sha-1");
  });
});
