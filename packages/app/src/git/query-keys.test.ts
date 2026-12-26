import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  checkoutDiffQueryKey,
  checkoutCommitsQueryKey,
  checkoutPrStatusQueryKey,
  checkoutStatusQueryKey,
  gitImageDiffQueryKey,
  invalidateCheckoutGitQueriesForClient,
  invalidateCheckoutGitQueriesForServer,
} from "@/git/query-keys";
import {
  prPanePipelineQueryKey,
  prPaneTimelineQueryKey,
} from "@/git/pull-request-panel/query-keys";

describe("checkout query keys", () => {
  const serverId = "server-1";
  const cwd = "/tmp/repo";

  it("invalidates every query for a checkout without touching other checkouts", async () => {
    const queryClient = new QueryClient();

    queryClient.setQueryData(checkoutStatusQueryKey(serverId, cwd), { isGit: true });
    queryClient.setQueryData(checkoutDiffQueryKey(serverId, cwd, "base", "main", true), {
      files: [],
    });
    queryClient.setQueryData(checkoutPrStatusQueryKey(serverId, cwd), { status: { number: 12 } });
    queryClient.setQueryData(checkoutCommitsQueryKey(serverId, cwd), { commits: [] });
    queryClient.setQueryData(
      gitImageDiffQueryKey(
        serverId,
        cwd,
        "HEAD",
        undefined,
        "rev-1",
        "subdir/img.png",
        "subdir/img.png",
        false,
        false,
        "/tmp/worktree-root",
      ),
      { before: null, after: null, beforeFailed: false, afterFailed: false },
    );
    queryClient.setQueryData(checkoutCommitsQueryKey(serverId, "/tmp/other"), { commits: [] });
    queryClient.setQueryData(prPaneTimelineQueryKey({ serverId, cwd, prNumber: 12 }), {
      items: [],
    });
    queryClient.setQueryData(prPaneTimelineQueryKey({ serverId, cwd, prNumber: 13 }), {
      items: [],
    });
    queryClient.setQueryData(
      prPanePipelineQueryKey({ serverId, cwd, pipelineId: 9001, changeRequestNumber: 1 }),
      {
        stages: [],
      },
    );
    queryClient.setQueryData(
      prPaneTimelineQueryKey({ serverId, cwd: "/tmp/other", prNumber: 12 }),
      { items: [] },
    );
    queryClient.setQueryData(
      prPanePipelineQueryKey({
        serverId,
        cwd: "/tmp/other",
        pipelineId: 9001,
        changeRequestNumber: 1,
      }),
      { stages: [] },
    );

    await invalidateCheckoutGitQueriesForClient(queryClient, { serverId, cwd });

    expect(queryClient.getQueryState(checkoutStatusQueryKey(serverId, cwd))?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(checkoutDiffQueryKey(serverId, cwd, "base", "main", true))
        ?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(checkoutPrStatusQueryKey(serverId, cwd))?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(checkoutCommitsQueryKey(serverId, cwd))?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(
        gitImageDiffQueryKey(
          serverId,
          cwd,
          "HEAD",
          undefined,
          "rev-1",
          "subdir/img.png",
          "subdir/img.png",
          false,
          false,
          "/tmp/worktree-root",
        ),
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(checkoutCommitsQueryKey(serverId, "/tmp/other"))?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(prPaneTimelineQueryKey({ serverId, cwd, prNumber: 12 }))
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(prPaneTimelineQueryKey({ serverId, cwd, prNumber: 13 }))
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        prPanePipelineQueryKey({ serverId, cwd, pipelineId: 9001, changeRequestNumber: 1 }),
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        prPaneTimelineQueryKey({ serverId, cwd: "/tmp/other", prNumber: 12 }),
      )?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(
        prPanePipelineQueryKey({
          serverId,
          cwd: "/tmp/other",
          pipelineId: 9001,
          changeRequestNumber: 1,
        }),
      )?.isInvalidated,
    ).toBe(false);

    queryClient.clear();
  });

  it("invalidates fetch-based checkout queries server-wide without touching other servers", async () => {
    const queryClient = new QueryClient();
    const otherServerId = "server-2";
    const otherCwd = "/tmp/repo-2";

    queryClient.setQueryData(checkoutStatusQueryKey(serverId, cwd), { isGit: true });
    queryClient.setQueryData(checkoutStatusQueryKey(serverId, otherCwd), { isGit: true });
    queryClient.setQueryData(checkoutPrStatusQueryKey(serverId, cwd), { status: { number: 12 } });
    queryClient.setQueryData(checkoutCommitsQueryKey(serverId, cwd), { commits: [] });
    queryClient.setQueryData(
      gitImageDiffQueryKey(
        serverId,
        cwd,
        "HEAD",
        undefined,
        "rev-1",
        "subdir/img.png",
        "subdir/img.png",
        false,
        false,
        "/tmp/worktree-root",
      ),
      { before: null, after: null, beforeFailed: false, afterFailed: false },
    );
    queryClient.setQueryData(checkoutCommitsQueryKey(otherServerId, cwd), { commits: [] });
    queryClient.setQueryData(prPaneTimelineQueryKey({ serverId, cwd, prNumber: 12 }), {
      items: [],
    });
    queryClient.setQueryData(
      prPanePipelineQueryKey({ serverId, cwd, pipelineId: 9001, changeRequestNumber: 1 }),
      {
        stages: [],
      },
    );
    // Subscription-fed diff queries are deliberately not part of the server-wide sweep.
    queryClient.setQueryData(checkoutDiffQueryKey(serverId, cwd, "base", "main", true), {
      files: [],
    });
    queryClient.setQueryData(checkoutStatusQueryKey(otherServerId, cwd), { isGit: true });

    await invalidateCheckoutGitQueriesForServer(queryClient, serverId);

    expect(queryClient.getQueryState(checkoutStatusQueryKey(serverId, cwd))?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(checkoutStatusQueryKey(serverId, otherCwd))?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(checkoutPrStatusQueryKey(serverId, cwd))?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(checkoutCommitsQueryKey(serverId, cwd))?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(
        gitImageDiffQueryKey(
          serverId,
          cwd,
          "HEAD",
          undefined,
          "rev-1",
          "subdir/img.png",
          "subdir/img.png",
          false,
          false,
          "/tmp/worktree-root",
        ),
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(checkoutCommitsQueryKey(otherServerId, cwd))?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(prPaneTimelineQueryKey({ serverId, cwd, prNumber: 12 }))
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        prPanePipelineQueryKey({ serverId, cwd, pipelineId: 9001, changeRequestNumber: 1 }),
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(checkoutDiffQueryKey(serverId, cwd, "base", "main", true))
        ?.isInvalidated,
    ).toBe(false);
    expect(
      queryClient.getQueryState(checkoutStatusQueryKey(otherServerId, cwd))?.isInvalidated,
    ).toBe(false);

    queryClient.clear();
  });

  it("matches equivalent Windows checkout paths during manual invalidation without touching distinct checkouts", async () => {
    const queryClient = new QueryClient();
    const canonical = "F:/repo";
    const backslashLower = "f:\\repo";
    const backslashTrailing = "F:\\repo\\";
    const otherWorktree = "F:\\repo\\.paseo\\worktrees\\other";

    queryClient.setQueryData(checkoutStatusQueryKey(serverId, canonical), { isGit: true });
    queryClient.setQueryData(checkoutDiffQueryKey(serverId, canonical, "base", "main", true), {
      files: [],
    });
    queryClient.setQueryData(checkoutPrStatusQueryKey(serverId, canonical), {
      status: { number: 12 },
    });
    queryClient.setQueryData(checkoutCommitsQueryKey(serverId, canonical), { commits: [] });
    queryClient.setQueryData(prPaneTimelineQueryKey({ serverId, cwd: canonical, prNumber: 12 }), {
      items: [],
    });
    queryClient.setQueryData(
      prPanePipelineQueryKey({
        serverId,
        cwd: canonical,
        pipelineId: 9001,
        changeRequestNumber: 1,
      }),
      { stages: [] },
    );
    queryClient.setQueryData(checkoutStatusQueryKey(serverId, otherWorktree), { isGit: true });

    await invalidateCheckoutGitQueriesForClient(queryClient, { serverId, cwd: backslashLower });

    expect(
      queryClient.getQueryState(checkoutStatusQueryKey(serverId, backslashTrailing))?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        checkoutDiffQueryKey(serverId, backslashTrailing, "base", "main", true),
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(checkoutPrStatusQueryKey(serverId, backslashTrailing))
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(checkoutCommitsQueryKey(serverId, backslashTrailing))
        ?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        prPaneTimelineQueryKey({ serverId, cwd: backslashTrailing, prNumber: 12 }),
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(
        prPanePipelineQueryKey({
          serverId,
          cwd: backslashTrailing,
          pipelineId: 9001,
          changeRequestNumber: 1,
        }),
      )?.isInvalidated,
    ).toBe(true);
    expect(
      queryClient.getQueryState(checkoutStatusQueryKey(serverId, otherWorktree))?.isInvalidated,
    ).toBe(false);

    queryClient.clear();
  });
});
