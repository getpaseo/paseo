import { afterEach, describe, expect, it } from "vitest";
import { CheckoutPrStatusSchema } from "@getpaseo/protocol/messages";
import { i18n } from "@/i18n/i18next";

import {
  actionsWithoutPrimary,
  buildGitActions,
  readBaseBranchRelation,
  readSyncRemotes,
  readUpstreamState,
  type BuildGitActionsInput,
  type GitActionId,
  type GitActionRuntimeState,
} from "./policy";
import { deriveMergeCapability, type ForgeSpecificStatusFacts } from "./merge-capability";

type GithubMergeFactsFixture = ForgeSpecificStatusFacts & {
  forge: "github";
  mergeStateStatus: string | null;
  autoMergeRequest: {
    enabledAt: string | null;
    mergeMethod: string | null;
    enabledBy: string | null;
  } | null;
  viewerCanEnableAutoMerge: boolean;
  viewerCanDisableAutoMerge: boolean;
  viewerCanMergeAsAdmin: boolean;
  viewerCanUpdateBranch: boolean;
  repository: {
    autoMergeAllowed: boolean;
    mergeCommitAllowed: boolean;
    squashMergeAllowed: boolean;
    rebaseMergeAllowed: boolean;
    viewerDefaultMergeMethod: string | null;
  };
  isMergeQueueEnabled: boolean;
  isInMergeQueue: boolean;
};

function githubStatus(overrides: Partial<GithubMergeFactsFixture> = {}): GithubMergeFactsFixture {
  return {
    forge: "github",
    mergeStateStatus: "CLEAN",
    autoMergeRequest: null,
    viewerCanEnableAutoMerge: false,
    viewerCanDisableAutoMerge: false,
    viewerCanMergeAsAdmin: false,
    viewerCanUpdateBranch: false,
    repository: {
      autoMergeAllowed: true,
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      viewerDefaultMergeMethod: "SQUASH",
    },
    isMergeQueueEnabled: false,
    isInMergeQueue: false,
    ...overrides,
  };
}

const IDLE: GitActionRuntimeState = {
  disabled: false,
  status: "idle",
  handler: () => undefined,
};

function createInput(
  overrides: Partial<Omit<BuildGitActionsInput, "mergeCapability">> & {
    pullRequestGithub?: unknown;
    // Shorthand for a branch that both Pull and Push have a remote for.
    hasRemote?: boolean;
  } = {},
): BuildGitActionsInput {
  const { pullRequestGithub = null, hasRemote = false, ...rest } = overrides;
  return {
    isGit: true,
    githubFeaturesEnabled: true,
    forgeBrandLabel: "GitHub",
    forgeChangeRequestNoun: "PR",
    githubAutoMergeActionsEnabled: true,
    hasPullRequest: false,
    pullRequestUrl: null,
    pullRequestState: null,
    pullRequestIsDraft: false,
    pullRequestIsMerged: false,
    pullRequestMergeable: "UNKNOWN",
    mergeCapability: deriveMergeCapability(pullRequestGithub),
    hasPullRemote: hasRemote,
    hasPushRemote: hasRemote,
    upstream: "tracked",
    isPaseoOwnedWorktree: false,
    isOnBaseBranch: true,
    canMergeLocally: true,
    hasUncommittedChanges: false,
    baseRefAvailable: true,
    baseRefLabel: "main",
    aheadCount: 0,
    behindBaseCount: 0,
    aheadOfOrigin: 0,
    behindOfOrigin: 0,
    hasConflicts: false,
    fetchState: null,
    supportsRemoteOps: true,
    changeRequestContext: undefined,
    shipDefault: "pr",
    runtime: {
      commit: IDLE,
      "commit-and-push": IDLE,
      "commit-push-and-create-pr": IDLE,
      fetch: IDLE,
      pull: IDLE,
      "pull-rebase": IDLE,
      push: IDLE,
      "force-push": IDLE,
      sync: IDLE,
      "create-pr": IDLE,
      "view-pr": IDLE,
      "merge-pr-squash": IDLE,
      "merge-pr-merge": IDLE,
      "merge-pr-rebase": IDLE,
      "enable-pr-auto-merge-squash": IDLE,
      "enable-pr-auto-merge-merge": IDLE,
      "enable-pr-auto-merge-rebase": IDLE,
      "disable-pr-auto-merge": IDLE,
      "merge-branch": IDLE,
      "merge-from-base": IDLE,
    },
    ...rest,
  };
}

function pushActionOf(actions: ReturnType<typeof buildGitActions>) {
  return actions.secondary.find((action) => action.id === "push");
}

describe("git-actions-policy", () => {
  afterEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("shows only sync and commit actions on the base branch", () => {
    const actions = buildGitActions(createInput({ hasRemote: true }));

    expect(actions.primary?.id).toBe("fetch");
    expect(actions.secondary.map((action) => action.id)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
    ]);
  });

  it("prioritizes pull when the branch is behind origin", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        behindOfOrigin: 2,
      }),
    );

    expect(actions.primary).toMatchObject({ id: "pull", label: "Pull" });
  });

  it("drops a promoted remote action from the remaining menu actions", () => {
    const pull = buildGitActions(createInput({ hasRemote: true, behindOfOrigin: 2 }));
    expect(pull.primary?.id).toBe("pull");
    expect(actionsWithoutPrimary(pull).map((action) => action.id)).toEqual([
      "fetch",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
    ]);

    const push = buildGitActions(createInput({ hasRemote: true, aheadOfOrigin: 1 }));
    expect(push.primary?.id).toBe("push");
    expect(actionsWithoutPrimary(push).map((action) => action.id)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
    ]);
  });

  it("reads whether the checkout is on its base from the branch the daemon resolves", () => {
    // A worktree checked out on main, whose base is the origin/main it tracks.
    expect(
      readBaseBranchRelation({
        currentBranch: "main",
        baseRef: "refs/remotes/origin/main",
        baseRefBranch: { branch: "main", remote: "origin", isCurrent: true },
      }),
    ).toEqual({ isOnBaseBranch: true, canMergeLocally: false });
    // A fork's main tracking upstream/main.
    expect(
      readBaseBranchRelation({
        currentBranch: "main",
        baseRef: "refs/remotes/upstream/main",
        baseRefBranch: { branch: "main", remote: "upstream", isCurrent: true },
      }),
    ).toEqual({ isOnBaseBranch: true, canMergeLocally: false });
    expect(
      readBaseBranchRelation({
        currentBranch: "feature",
        baseRef: "refs/remotes/origin/main",
        baseRefBranch: { branch: "main", remote: "origin", isCurrent: false },
      }),
    ).toEqual({ isOnBaseBranch: false, canMergeLocally: true });
    // The daemon merges locally only into a local base or origin's branch.
    expect(
      readBaseBranchRelation({
        currentBranch: "feature",
        baseRef: "refs/remotes/upstream/main",
        baseRefBranch: { branch: "main", remote: "upstream", isCurrent: false },
      }),
    ).toEqual({ isOnBaseBranch: false, canMergeLocally: false });
    // A release branch with no upstream only shares its name with the remote base.
    expect(
      readBaseBranchRelation({
        currentBranch: "release",
        baseRef: "refs/remotes/origin/release",
        baseRefBranch: { branch: "release", remote: "origin", isCurrent: false },
      }),
    ).toEqual({ isOnBaseBranch: false, canMergeLocally: false });
    expect(
      readBaseBranchRelation({
        currentBranch: "feature",
        baseRef: "refs/tags/v1",
        baseRefBranch: null,
      }),
    ).toEqual({ isOnBaseBranch: false, canMergeLocally: false });
  });

  it("reads exact local and remote base refs from daemons that predate the base branch", () => {
    function legacy(currentBranch: string | null, baseRef: string) {
      return readBaseBranchRelation({ currentBranch, baseRef });
    }
    expect(legacy("release", "refs/heads/release")).toEqual({
      isOnBaseBranch: true,
      canMergeLocally: false,
    });
    expect(legacy("release", "refs/remotes/origin/release").isOnBaseBranch).toBe(false);
    expect(legacy("release", "release").isOnBaseBranch).toBe(true);
    expect(legacy("release", "origin/release").isOnBaseBranch).toBe(true);
    expect(legacy(null, "refs/heads/release").isOnBaseBranch).toBe(false);
    expect(legacy("feature", "refs/remotes/origin/release").canMergeLocally).toBe(true);
    expect(legacy("release", "refs/remotes/upstream/release").canMergeLocally).toBe(false);
  });

  it("offers no feature actions on a worktree checked out on its default branch", () => {
    const actions = buildGitActions(
      createInput({
        isPaseoOwnedWorktree: true,
        hasRemote: true,
        ...readBaseBranchRelation({
          currentBranch: "main",
          baseRef: "refs/remotes/origin/main",
          baseRefBranch: { branch: "main", remote: "origin", isCurrent: true },
        }),
        baseRefLabel: "main",
        aheadCount: 1,
        behindBaseCount: 2,
        aheadOfOrigin: 1,
        behindOfOrigin: 2,
        shipDefault: "merge",
      }),
    );
    expect(actions.primary?.id).toBe("pull");
    expect(actionsWithoutPrimary(actions).map((action) => action.id)).toEqual([
      "fetch",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
    ]);
  });

  it("offers local merge when the selected local base starts with origin slash", () => {
    const actions = buildGitActions(
      createInput({
        isPaseoOwnedWorktree: true,
        ...readBaseBranchRelation({
          currentBranch: "release",
          baseRef: "refs/heads/origin/release",
          baseRefBranch: { branch: "origin/release", remote: null, isCurrent: false },
        }),
        baseRefLabel: "origin/release",
        aheadCount: 1,
        shipDefault: "merge",
      }),
    );
    expect(actions.primary?.id).toBe("merge-branch");
  });

  it("offers update but not local merge for a non-origin remote base", () => {
    const actions = buildGitActions(
      createInput({
        isPaseoOwnedWorktree: true,
        isOnBaseBranch: false,
        canMergeLocally: readBaseBranchRelation({
          currentBranch: "feature",
          baseRef: "refs/remotes/upstream/release",
          baseRefBranch: { branch: "release", remote: "upstream", isCurrent: false },
        }).canMergeLocally,
        baseRefLabel: "upstream/release",
        aheadCount: 1,
        behindBaseCount: 1,
        aheadOfOrigin: null,
        behindOfOrigin: null,
        shipDefault: "merge",
      }),
    );
    expect(actions.primary?.id).toBe("merge-from-base");
    expect(actionsWithoutPrimary(actions).map((action) => action.id)).not.toContain("merge-branch");
  });

  it("does not offer merging into the current local branch when the remote base shares its name", () => {
    const actions = buildGitActions(
      createInput({
        isPaseoOwnedWorktree: true,
        isOnBaseBranch: false,
        canMergeLocally: readBaseBranchRelation({
          currentBranch: "release",
          baseRef: "refs/remotes/origin/release",
          baseRefBranch: { branch: "release", remote: "origin", isCurrent: false },
        }).canMergeLocally,
        baseRefLabel: "release",
        aheadCount: 1,
        behindBaseCount: 1,
        aheadOfOrigin: null,
        behindOfOrigin: null,
        shipDefault: "merge",
      }),
    );
    expect(actions.primary?.id).toBe("merge-from-base");
    expect(actionsWithoutPrimary(actions).map((action) => action.id)).not.toContain("merge-branch");
  });

  it("offers update from the same-named remote base when it is ahead", () => {
    const actions = buildGitActions(
      createInput({
        isPaseoOwnedWorktree: true,
        isOnBaseBranch: readBaseBranchRelation({
          currentBranch: "release",
          baseRef: "refs/remotes/origin/release",
          baseRefBranch: { branch: "release", remote: "origin", isCurrent: false },
        }).isOnBaseBranch,
        baseRefLabel: "release",
        behindBaseCount: 1,
        aheadOfOrigin: null,
        behindOfOrigin: null,
      }),
    );
    expect(actions.primary?.id).toBe("merge-from-base");
  });

  it("drops a promoted merge action from the remaining menu actions", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: false,
            rebaseMergeAllowed: false,
            viewerDefaultMergeMethod: "SQUASH",
          },
        }),
        shipDefault: "pr",
      }),
    );

    expect(actions.primary).toMatchObject({ id: "merge-pr-merge", label: "Merge PR (merge)" });
    expect(actionsWithoutPrimary(actions).map((action) => action.id)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
      "commit-push-and-create-pr",
      "view-pr",
      "merge-branch",
      "merge-from-base",
    ]);
  });

  it("keeps push clickable with a clearer message when the branch diverged", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        aheadOfOrigin: 1,
        behindOfOrigin: 1,
      }),
    );
    const pushAction = actions.secondary.find((action) => action.id === "push");

    expect(pushAction).toMatchObject({
      disabled: false,
      unavailableMessage: "Pull newer changes before pushing.",
    });
  });

  it("keeps push available for a no-upstream Paseo worktree with local commits", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        upstream: "none",
        isPaseoOwnedWorktree: true,
        isOnBaseBranch: false,
        aheadCount: 1,
        aheadOfOrigin: null,
        behindOfOrigin: null,
      }),
    );
    const pushAction = actions.secondary.find((action) => action.id === "push");

    expect(pushAction).toMatchObject({
      disabled: false,
      unavailableMessage: undefined,
    });
  });

  it("re-publishes a Paseo worktree branch whose remote copy was deleted", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        upstream: "gone",
        isPaseoOwnedWorktree: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        aheadOfOrigin: null,
        behindOfOrigin: null,
        shipDefault: "pr",
      }),
    );
    const pushAction = actions.secondary.find((action) => action.id === "push");

    expect(actions.primary).toMatchObject({ id: "push", label: "Republish" });
    expect(pushAction).toMatchObject({ disabled: false, unavailableMessage: undefined });
  });

  describe("a never-pushed branch in a regular checkout", () => {
    const neverPushed = {
      hasRemote: true,
      upstream: "none",
      isOnBaseBranch: false,
      aheadCount: 1,
      aheadOfOrigin: null,
      behindOfOrigin: null,
    } as const;

    it("offers Publish first, ahead of Create PR", () => {
      const actions = buildGitActions(createInput({ ...neverPushed, shipDefault: "pr" }));

      expect(actions.primary).toMatchObject({ id: "push", label: "Publish" });
    });

    it("offers Publish first, ahead of Merge branch", () => {
      const actions = buildGitActions(
        createInput({ ...neverPushed, githubFeaturesEnabled: false, shipDefault: "merge" }),
      );

      expect(actions.primary).toMatchObject({ id: "push", label: "Publish" });
    });

    it("does not offer Push when the repository has no origin", () => {
      const actions = buildGitActions(createInput({ ...neverPushed, hasRemote: false }));
      const pushAction = pushActionOf(actions);

      expect(actions.primary?.id).not.toBe("push");
      expect(pushAction?.unavailableMessage).toBe("No remote configured for this branch.");
    });

    it("does not offer Push when Git pushes the branch to another remote", () => {
      const actions = buildGitActions(createInput({ ...neverPushed, hasPushRemote: false }));
      const pushAction = pushActionOf(actions);

      expect(actions.primary?.id).not.toBe("push");
      expect(pushAction?.unavailableMessage).toBe("No remote configured for this branch.");
    });
  });

  // The daemon reports where Pull and Push go for the branch, so the remote's name never matters.
  describe("a branch that tracks a remote other than origin", () => {
    const tracksDorasMono = readSyncRemotes({
      hasRemote: false,
      pullRemote: "doras-mono",
      pushRemote: "doras-mono",
      upstreamState: "tracked",
      aheadOfOrigin: 1,
      isPaseoOwnedWorktree: false,
    });

    it("offers Push when the branch is ahead", () => {
      const actions = buildGitActions(
        createInput({ ...tracksDorasMono, aheadOfOrigin: 1, behindOfOrigin: 0 }),
      );

      expect(actions.primary).toMatchObject({ id: "push", label: "Push" });
      expect(pushActionOf(actions)).toMatchObject({
        disabled: false,
        unavailableMessage: undefined,
      });
    });

    it("offers Pull when the branch is behind", () => {
      const actions = buildGitActions(
        createInput({ ...tracksDorasMono, aheadOfOrigin: 0, behindOfOrigin: 2 }),
      );

      expect(actions.primary).toMatchObject({ id: "pull", label: "Pull" });
    });

    it("offers Pull first and Sync when the branch is ahead and behind", () => {
      const actions = buildGitActions(
        createInput({ ...tracksDorasMono, aheadOfOrigin: 1, behindOfOrigin: 2 }),
      );

      expect(actions.primary).toMatchObject({ id: "pull", label: "Pull" });
      expect(actionOf(actions, "sync")).toMatchObject({
        disabled: false,
        unavailableMessage: undefined,
      });
      expect(pushActionOf(actions)?.unavailableMessage).toBe("Pull newer changes before pushing.");
    });

    // `feature` tracking `upstream/main`: the daemon reports a pull remote and no push remote.
    const pullOnly = readSyncRemotes({
      hasRemote: false,
      pullRemote: "upstream",
      pushRemote: null,
      upstreamState: "tracked",
      aheadOfOrigin: 1,
      isPaseoOwnedWorktree: false,
    });

    it("does not offer Push when it would land on a differently named upstream branch", () => {
      const actions = buildGitActions(
        createInput({ ...pullOnly, aheadOfOrigin: 1, behindOfOrigin: 0 }),
      );

      expect(actions.primary?.id).not.toBe("push");
      expect(pushActionOf(actions)?.unavailableMessage).toBe(
        "No remote configured for this branch.",
      );
    });

    it("still offers Pull for that branch, and not Sync", () => {
      const actions = buildGitActions(
        createInput({ ...pullOnly, aheadOfOrigin: 1, behindOfOrigin: 2 }),
      );

      expect(actions.primary).toMatchObject({ id: "pull", label: "Pull" });
      expect(actionOf(actions, "sync")?.unavailableMessage).toBe(
        "No remote configured for this branch.",
      );
    });
  });

  describe("readSyncRemotes", () => {
    it("uses the remotes the daemon reports", () => {
      expect(
        readSyncRemotes({
          hasRemote: true,
          pullRemote: null,
          pushRemote: "origin",
          upstreamState: "none",
          aheadOfOrigin: null,
          isPaseoOwnedWorktree: false,
        }),
      ).toEqual({ hasPullRemote: false, hasPushRemote: true });
    });

    // The rest covers a daemon that predates pullRemote and pushRemote.
    const tracked = {
      upstreamState: "tracked",
      aheadOfOrigin: 1,
      isPaseoOwnedWorktree: false,
    } as const;
    const neverPushed = {
      upstreamState: "none",
      aheadOfOrigin: null,
      isPaseoOwnedWorktree: false,
    } as const;

    it("pulls and pushes a tracked branch on an older daemon only when the checkout has origin", () => {
      expect(readSyncRemotes({ ...tracked, hasRemote: true })).toEqual({
        hasPullRemote: true,
        hasPushRemote: true,
      });
      expect(readSyncRemotes({ ...tracked, hasRemote: false })).toEqual({
        hasPullRemote: false,
        hasPushRemote: false,
      });
    });

    it("makes a regular checkout's first push only where an older daemon confirmed it", () => {
      expect(
        readSyncRemotes({ ...neverPushed, hasRemote: true, firstPushRemote: "origin" }),
      ).toMatchObject({ hasPushRemote: true });
      expect(
        readSyncRemotes({ ...neverPushed, hasRemote: true, firstPushRemote: null }),
      ).toMatchObject({ hasPushRemote: false });
    });

    it("keeps a Paseo worktree's first push on an older daemon that reports no first push remote", () => {
      expect(
        readSyncRemotes({
          ...neverPushed,
          hasRemote: true,
          firstPushRemote: null,
          isPaseoOwnedWorktree: true,
        }),
      ).toMatchObject({ hasPushRemote: true });
    });
  });

  describe("a published branch whose upstream the daemon cannot read", () => {
    const unreadableUpstream = {
      hasRemote: true,
      upstream: "unknown",
      isOnBaseBranch: false,
      aheadCount: 2,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      shipDefault: "pr",
    } as const;

    it("does not offer a first push in a regular checkout", () => {
      const actions = buildGitActions(createInput(unreadableUpstream));

      expect(actions.primary).toMatchObject({ id: "create-pr", label: "Create PR" });
      expect(pushActionOf(actions)?.unavailableMessage).toEqual(expect.any(String));
    });

    it("keeps offering Push in a Paseo worktree", () => {
      const actions = buildGitActions(
        createInput({ ...unreadableUpstream, isPaseoOwnedWorktree: true }),
      );

      expect(actions.primary).toMatchObject({ id: "push", label: "Push" });
      expect(pushActionOf(actions)).toMatchObject({
        disabled: false,
        unavailableMessage: undefined,
      });
    });
  });

  describe("readUpstreamState", () => {
    it("uses the upstream state the daemon reports", () => {
      expect(
        readUpstreamState({
          upstreamState: "none",
          aheadOfOrigin: null,
          isPaseoOwnedWorktree: false,
        }),
      ).toBe("none");
      expect(
        readUpstreamState({
          upstreamState: "gone",
          aheadOfOrigin: null,
          isPaseoOwnedWorktree: true,
        }),
      ).toBe("gone");
    });

    it("keeps the old guess for daemons that predate upstream states", () => {
      expect(
        readUpstreamState({
          upstreamState: undefined,
          aheadOfOrigin: 1,
          isPaseoOwnedWorktree: false,
        }),
      ).toBe("tracked");
      expect(
        readUpstreamState({
          upstreamState: undefined,
          aheadOfOrigin: null,
          isPaseoOwnedWorktree: true,
        }),
      ).toBe("none");
      expect(
        readUpstreamState({
          upstreamState: undefined,
          aheadOfOrigin: null,
          isPaseoOwnedWorktree: false,
        }),
      ).toBe("unknown");
    });

    it("keeps an old daemon's never-pushed regular branch off Push", () => {
      const actions = buildGitActions(
        createInput({
          hasRemote: true,
          upstream: readUpstreamState({
            upstreamState: undefined,
            aheadOfOrigin: null,
            isPaseoOwnedWorktree: false,
          }),
          isOnBaseBranch: false,
          aheadCount: 1,
          aheadOfOrigin: null,
          behindOfOrigin: null,
          githubFeaturesEnabled: false,
          shipDefault: "merge",
        }),
      );
      const pushAction = pushActionOf(actions);

      expect(actions.primary).toMatchObject({ id: "merge-branch" });
      expect(pushAction?.unavailableMessage).toBe("Nothing to push.");
    });
  });

  it("prioritizes push over pull request merge when local commits are unpushed", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        aheadOfOrigin: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
        shipDefault: "pr",
      }),
    );

    expect(actions.primary).toMatchObject({ id: "push", label: "Push" });
  });

  it("shows update-from-base only on feature branches that are behind the base branch", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        behindBaseCount: 3,
      }),
    );
    const updateAction = actions.secondary.find((action) => action.id === "merge-from-base");

    expect(updateAction).toMatchObject({
      label: "Update from main",
      disabled: false,
      unavailableMessage: undefined,
    });
  });

  it("uses a clear sentence when pull is unavailable", () => {
    const actions = buildGitActions(createInput({ hasRemote: true }));
    const pullAction = actions.secondary.find((action) => action.id === "pull");

    expect(pullAction).toMatchObject({
      disabled: false,
      unavailableMessage: "Already up to date.",
    });
  });

  it("keeps update-from-base off the base branch entirely", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        behindOfOrigin: 2,
      }),
    );

    expect(actions.secondary.some((action) => action.id === "merge-from-base")).toBe(false);
  });

  it("keeps feature branch actions available off the base branch", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        behindBaseCount: 1,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
      }),
    );

    expect(actions.secondary.map((action) => action.id)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
      "commit-push-and-create-pr",
      "view-pr",
      "merge-pr-squash",
      "merge-pr-merge",
      "merge-pr-rebase",
      "merge-branch",
      "merge-from-base",
    ]);
    expect(
      actions.secondary.some((action) => action.id === "view-pr" && action.label === "View PR"),
    ).toBe(true);
  });

  it("hides Git actions for a non-Git workspace", () => {
    const directory = buildGitActions(createInput({ isGit: false }));

    expect(directory).toEqual({ primary: null, secondary: [], menu: [] });
  });

  it("promotes squash-and-merge when an open PR is mergeable and the branch is in sync", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
        shipDefault: "pr",
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "merge-pr-squash",
      label: "Merge PR (squash)",
    });
  });

  it("uses GitHub merge state, not mergeable, for direct merge readiness", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "UNKNOWN",
        pullRequestGithub: githubStatus({ mergeStateStatus: "CLEAN" }),
        shipDefault: "pr",
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "merge-pr-squash",
      label: "Merge PR (squash)",
    });
  });

  it("offers direct PR merge when GitHub says the PR is mergeable even if the local branch is behind", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        behindBaseCount: 3,
        aheadOfOrigin: 0,
        behindOfOrigin: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({ mergeStateStatus: "CLEAN" }),
        shipDefault: "pr",
      }),
    );

    expect(actions.secondary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "merge-pr-squash",
          disabled: false,
          unavailableMessage: undefined,
        }),
        expect.objectContaining({
          id: "merge-pr-merge",
          disabled: false,
          unavailableMessage: undefined,
        }),
        expect.objectContaining({
          id: "merge-pr-rebase",
          disabled: false,
          unavailableMessage: undefined,
        }),
      ]),
    );
  });

  it("promotes ready PR merge over update-from-base", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        behindBaseCount: 3,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({ mergeStateStatus: "CLEAN" }),
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "merge-pr-squash",
      label: "Merge PR (squash)",
    });
  });

  it("promotes push over Create PR when local commits are unpushed", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        aheadOfOrigin: 2,
        behindBaseCount: 3,
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "push",
      label: "Push",
    });
  });

  it("uses the forge change-request noun in unavailable no-forge copy", () => {
    const createActions = buildGitActions(
      createInput({
        githubFeaturesEnabled: false,
        forgeBrandLabel: "GitLab",
        forgeChangeRequestNoun: "MR",
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 1,
      }),
    );
    const viewActions = buildGitActions(
      createInput({
        githubFeaturesEnabled: false,
        forgeBrandLabel: "GitLab",
        forgeChangeRequestNoun: "MR",
        hasRemote: true,
        isOnBaseBranch: false,
        hasPullRequest: true,
        pullRequestUrl: "https://gitlab.com/example/repo/-/merge_requests/1",
      }),
    );

    const createPrAction = [...createActions.secondary, ...createActions.menu].find(
      (action) => action.id === "create-pr",
    );
    const viewPrAction = [viewActions.primary, ...viewActions.secondary, ...viewActions.menu].find(
      (action) => action?.id === "view-pr",
    );

    expect(createPrAction?.unavailableMessage).toBe("Connect GitLab to create MRs.");
    expect(viewPrAction?.unavailableMessage).toBe("Connect GitLab to view MRs.");
  });

  it("uses local merge when merge is the stored ship default", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        behindBaseCount: 3,
        shipDefault: "merge",
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "merge-branch",
      label: "Merge branch",
    });
  });

  it("promotes ready PR merge over local merge", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "merge-pr-squash",
      label: "Merge PR (squash)",
    });
    expect(actions.secondary.some((action) => action.id === "merge-branch")).toBe(true);
  });

  it("keeps the merge-pr actions in the feature branch menu", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
      }),
    );

    expect(actions.secondary.map((action) => action.id)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
      "commit-push-and-create-pr",
      "view-pr",
      "merge-pr-squash",
      "merge-pr-merge",
      "merge-pr-rebase",
      "merge-branch",
      "merge-from-base",
    ]);
  });

  it("keeps the visible PR action model stable on feature branches", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
      }),
    );
    const pullRequestActions = actions.secondary
      .filter((action) =>
        ["view-pr", "merge-pr-squash", "merge-pr-merge", "merge-pr-rebase"].includes(action.id),
      )
      .map((action) => ({
        id: action.id,
        label: action.label,
        pendingLabel: action.pendingLabel,
        successLabel: action.successLabel,
        disabled: action.disabled,
        unavailableMessage: action.unavailableMessage,
        startsGroup: action.startsGroup,
      }));

    expect(pullRequestActions).toEqual([
      {
        id: "view-pr",
        label: "View PR",
        pendingLabel: "View PR",
        successLabel: "View PR",
        disabled: false,
        unavailableMessage: undefined,
        startsGroup: true,
      },
      {
        id: "merge-pr-squash",
        label: "Merge PR (squash)",
        pendingLabel: "Merging PR...",
        successLabel: "PR merged",
        disabled: false,
        unavailableMessage: undefined,
        startsGroup: false,
      },
      {
        id: "merge-pr-merge",
        label: "Merge PR (merge)",
        pendingLabel: "Merging PR...",
        successLabel: "PR merged",
        disabled: false,
        unavailableMessage: undefined,
        startsGroup: false,
      },
      {
        id: "merge-pr-rebase",
        label: "Merge PR (rebase)",
        pendingLabel: "Merging PR...",
        successLabel: "PR merged",
        disabled: false,
        unavailableMessage: undefined,
        startsGroup: false,
      },
    ]);
  });

  it("uses the active language for policy-owned action labels and unavailable messages", async () => {
    await i18n.changeLanguage("zh-CN");
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        behindOfOrigin: 1,
        isOnBaseBranch: false,
        aheadCount: 0,
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "pull",
      label: "拉取",
      pendingLabel: "正在拉取...",
      successLabel: "已拉取",
    });
    expect(actions.secondary.find((entry) => entry.id === "create-pr")).toMatchObject({
      label: "创建 PR",
      unavailableMessage: "此分支还没有新的提交。",
    });
  });

  it.each([
    ["draft", { pullRequestIsDraft: true }],
    ["merged", { pullRequestIsMerged: true }],
    ["closed", { pullRequestState: "closed" as const }],
    ["conflicting", { pullRequestMergeable: "CONFLICTING" as const }],
  ])("does not offer direct merge actions when the PR is %s", (_name, overrides) => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
        ...overrides,
      }),
    );
    const mergePrActions = actions.secondary.filter((action) =>
      ["merge-pr-squash", "merge-pr-merge", "merge-pr-rebase"].includes(action.id),
    );

    expect(mergePrActions).toEqual([]);
    expect(actions.secondary).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "view-pr", label: "View PR" })]),
    );
  });

  it("preserves legacy direct merge actions when old payloads have no GitHub facts", () => {
    const oldDaemonStatus = CheckoutPrStatusSchema.parse({
      number: 456,
      url: "https://example.com/pr/456",
      title: "Legacy payload",
      state: "open",
      baseRefName: "main",
      headRefName: "feature",
      isMerged: false,
      mergeable: "MERGEABLE",
    });
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: oldDaemonStatus.url,
        pullRequestState: "open",
        pullRequestIsDraft: oldDaemonStatus.isDraft,
        pullRequestIsMerged: oldDaemonStatus.isMerged,
        pullRequestMergeable: oldDaemonStatus.mergeable,
        pullRequestGithub: oldDaemonStatus.forgeSpecific,
        shipDefault: "pr",
      }),
    );

    expect(oldDaemonStatus.forgeSpecific).toBeUndefined();
    expect(actions.primary).toMatchObject({
      id: "merge-pr-squash",
      label: "Merge PR (squash)",
    });
    expect(actions.secondary.map((action) => action.id)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
      "commit-push-and-create-pr",
      "view-pr",
      "merge-pr-squash",
      "merge-pr-merge",
      "merge-pr-rebase",
      "merge-branch",
      "merge-from-base",
    ]);
  });

  it("requires GitHub's direct-merge allowlist before offering PR merge", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/993",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({
          mergeStateStatus: "BLOCKED",
          viewerCanEnableAutoMerge: true,
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: false,
            squashMergeAllowed: true,
            rebaseMergeAllowed: false,
            viewerDefaultMergeMethod: "SQUASH",
          },
        }),
        shipDefault: "pr",
      }),
    );

    expect(actions.primary?.id).toBe("fetch");
    expect(actions.secondary.map((action) => action.id)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
      "commit-push-and-create-pr",
      "view-pr",
      "enable-pr-auto-merge-squash",
      "merge-branch",
      "merge-from-base",
    ]);
    expect(
      actions.secondary.some((action) =>
        ["merge-pr-squash", "merge-pr-merge", "merge-pr-rebase"].includes(action.id),
      ),
    ).toBe(false);
  });

  it.each([
    ["SQUASH", "enable-pr-auto-merge-squash", "Auto merge (squash)"],
    ["MERGE", "enable-pr-auto-merge-merge", "Auto merge (merge)"],
    ["REBASE", "enable-pr-auto-merge-rebase", "Auto merge (rebase)"],
  ] as const)(
    "labels the %s auto-merge action with its method",
    (viewerDefaultMergeMethod, id, label) => {
      const actions = buildGitActions(
        createInput({
          hasRemote: true,
          isOnBaseBranch: false,
          aheadCount: 2,
          hasPullRequest: true,
          pullRequestUrl: "https://example.com/pr/993",
          pullRequestState: "open",
          pullRequestMergeable: "MERGEABLE",
          pullRequestGithub: githubStatus({
            mergeStateStatus: "BLOCKED",
            viewerCanEnableAutoMerge: true,
            repository: {
              autoMergeAllowed: true,
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: true,
              viewerDefaultMergeMethod,
            },
          }),
          shipDefault: "pr",
        }),
      );

      expect(actionOf(actions, id)).toMatchObject({ label });
    },
  );

  it("does not offer auto-merge when the daemon feature gate is missing", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/993",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({
          mergeStateStatus: "BLOCKED",
          viewerCanEnableAutoMerge: true,
        }),
        githubAutoMergeActionsEnabled: false,
        shipDefault: "pr",
      }),
    );

    expect(actions.primary?.id).toBe("fetch");
    expect(actions.secondary.some((action) => action.id.startsWith("enable-pr-auto-merge"))).toBe(
      false,
    );
  });

  it("shows existing auto-merge as state and disables it when the viewer can", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({
          autoMergeRequest: {
            enabledAt: "2026-05-13T12:00:00Z",
            mergeMethod: "SQUASH",
            enabledBy: "octocat",
          },
          viewerCanDisableAutoMerge: true,
        }),
      }),
    );

    expect(actions.primary?.id).toBe("fetch");
    expect(actions.secondary).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "disable-pr-auto-merge",
          label: "Auto-merge enabled",
          disabled: false,
          unavailableMessage: undefined,
        }),
      ]),
    );
    expect(
      actions.secondary.some((action) =>
        ["merge-pr-squash", "merge-pr-merge", "merge-pr-rebase"].includes(action.id),
      ),
    ).toBe(false);
  });

  it("respects repository merge method policy for direct merge actions", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: false,
            rebaseMergeAllowed: false,
            viewerDefaultMergeMethod: "SQUASH",
          },
        }),
        shipDefault: "pr",
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "merge-pr-merge",
      label: "Merge PR (merge)",
    });
    expect(actions.secondary.map((action) => action.id)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
      "commit-push-and-create-pr",
      "view-pr",
      "merge-pr-merge",
      "merge-branch",
      "merge-from-base",
    ]);
  });

  it("does not treat merge queue repositories as direct mergeable", () => {
    const actions = buildGitActions(
      createInput({
        hasRemote: true,
        isOnBaseBranch: false,
        aheadCount: 2,
        hasPullRequest: true,
        pullRequestUrl: "https://example.com/pr/456",
        pullRequestState: "open",
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({
          mergeStateStatus: "CLEAN",
          isMergeQueueEnabled: true,
        }),
        shipDefault: "pr",
      }),
    );

    expect(actions.primary?.id).toBe("fetch");
    expect(
      actions.secondary.some((action) =>
        ["merge-pr-squash", "merge-pr-merge", "merge-pr-rebase"].includes(action.id),
      ),
    ).toBe(false);
  });
});

function actionOf(actions: ReturnType<typeof buildGitActions>, id: GitActionId) {
  return actions.secondary.find((action) => action.id === id);
}

function idsOf(actions: ReturnType<typeof buildGitActions>) {
  return actions.secondary.map((action) => action.id);
}

const openPullRequest = {
  hasRemote: true,
  isOnBaseBranch: false,
  hasPullRequest: true,
  pullRequestUrl: "https://example.com/pr/1",
  pullRequestState: "open",
  aheadCount: 1,
} as const;

describe("Fetch floor", () => {
  it("leaves only the menu after merging a worktree with no configured remotes", () => {
    const actions = buildGitActions(
      createInput({
        isPaseoOwnedWorktree: true,
        isOnBaseBranch: false,
        hasConfiguredRemote: false,
      }),
    );

    expect(actions.primary).toBeNull();
    expect(idsOf(actions)).not.toContain("fetch");
  });

  it("keeps Fetch for a configured remote even when the branch has no sync target", () => {
    const actions = buildGitActions(createInput({ hasConfiguredRemote: true }));

    expect(actions.primary?.id).toBe("fetch");
  });

  it("is the primary action on a clean checkout at 0/0", () => {
    const actions = buildGitActions(createInput({ hasRemote: true }));

    expect(actions.primary).toMatchObject({ id: "fetch", label: "Fetch" });
  });

  it("replaces Archive on an idle Paseo worktree", () => {
    const actions = buildGitActions(
      createInput({ hasRemote: true, isPaseoOwnedWorktree: true, isOnBaseBranch: false }),
    );

    expect(actions.primary?.id).toBe("fetch");
    expect(actions.secondary.map((action) => action.label)).not.toContain("Archive workspace");
  });

  it("offers no remote operation a host without them would reject", () => {
    const actions = buildGitActions(createInput({ hasRemote: true, supportsRemoteOps: false }));

    expect(actions.primary).toBeNull();
    expect(idsOf(actions)).toEqual(["pull", "push", "commit", "commit-and-push"]);
  });
});

describe("Publish and Republish", () => {
  it("publishes a branch that has no upstream, even with no commits of its own", () => {
    const actions = buildGitActions(createInput({ hasRemote: true, upstream: "none" }));

    expect(actions.primary).toMatchObject({ id: "push", label: "Publish" });
    expect(actions.primary?.unavailableMessage).toBeUndefined();
  });

  it("republishes a branch whose upstream was deleted", () => {
    const actions = buildGitActions(createInput({ hasRemote: true, upstream: "gone" }));

    expect(actions.primary).toMatchObject({ id: "push", label: "Republish" });
    expect(actions.primary?.unavailableMessage).toBeUndefined();
  });

  it("offers neither without a remote to push to", () => {
    const actions = buildGitActions(createInput({ upstream: "none" }));

    expect(actions.primary?.id).toBe("fetch");
    expect(actionOf(actions, "push")?.label).toBe("Push");
  });
});

describe("unresolved conflicts", () => {
  const conflicted = {
    hasRemote: true,
    hasConflicts: true,
    hasUncommittedChanges: true,
    isOnBaseBranch: false,
    aheadCount: 1,
  };
  const reason = "Resolve merge conflicts before committing";

  it("keeps Commit as the primary action and explains why it cannot run", () => {
    const actions = buildGitActions(createInput(conflicted));

    expect(actions.primary).toMatchObject({ id: "commit", unavailableMessage: reason });
  });

  it("blocks every commit compound and Sync", () => {
    const actions = buildGitActions(createInput(conflicted));

    expect(actionOf(actions, "commit-and-push")?.unavailableMessage).toBe(reason);
    expect(actionOf(actions, "commit-push-and-create-pr")?.unavailableMessage).toBe(reason);
    expect(actionOf(actions, "sync")?.unavailableMessage).toBe(
      "Resolve merge conflicts before syncing.",
    );
  });
});

describe("an open pull request that cannot merge yet", () => {
  it("shows Fetch and keeps View PR in the menu", () => {
    const actions = buildGitActions(createInput(openPullRequest));

    expect(actions.primary?.id).toBe("fetch");
    expect(actionOf(actions, "view-pr")?.label).toBe("View PR");
  });

  it("does not promote auto-merge in place of Fetch", () => {
    const actions = buildGitActions(
      createInput({
        ...openPullRequest,
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus({
          mergeStateStatus: "BLOCKED",
          viewerCanEnableAutoMerge: true,
        }),
      }),
    );

    expect(actionOf(actions, "enable-pr-auto-merge-squash")).toBeDefined();
    expect(actions.primary?.id).toBe("fetch");
  });

  it("does not fall through to Merge locally or Update from base", () => {
    const actions = buildGitActions(
      createInput({ ...openPullRequest, shipDefault: "merge", behindBaseCount: 3 }),
    );

    expect(actions.primary?.id).toBe("fetch");
  });

  it("shows nothing as primary on a host without Fetch", () => {
    const actions = buildGitActions(createInput({ ...openPullRequest, supportsRemoteOps: false }));

    expect(actions.primary).toBeNull();
  });
});

describe("Git action menu", () => {
  it("groups sync, commit, pull request, then branch operations", () => {
    const actions = buildGitActions(createInput({ hasRemote: true, isOnBaseBranch: false }));

    expect(idsOf(actions)).toEqual([
      "fetch",
      "pull",
      "pull-rebase",
      "push",
      "force-push",
      "sync",
      "commit",
      "commit-and-push",
      "commit-push-and-create-pr",
      "create-pr",
      "merge-branch",
      "merge-from-base",
    ]);
    expect(
      actions.secondary.filter((action) => action.startsGroup).map((action) => action.id),
    ).toEqual(["commit", "create-pr", "merge-branch"]);
  });

  it("uses plain labels without commit counts", () => {
    const actions = buildGitActions(
      createInput({ hasRemote: true, isOnBaseBranch: false, behindOfOrigin: 2, aheadOfOrigin: 3 }),
    );

    expect(actions.secondary.map((action) => action.label)).toEqual([
      "Fetch",
      "Pull",
      "Pull (Rebase)",
      "Push",
      "Force Push",
      "Sync",
      "Commit",
      "Commit & Push",
      "Commit, Push & Create PR",
      "Create PR",
      "Merge branch",
      "Update from main",
    ]);
  });

  it("names every command the action registry exposes", () => {
    const withPullRequest = buildGitActions(
      createInput({
        ...openPullRequest,
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
      }),
    );
    const withoutPullRequest = buildGitActions(
      createInput({ hasRemote: true, isOnBaseBranch: false }),
    );
    const commandsOf = (actions: ReturnType<typeof buildGitActions>) =>
      actions.secondary.flatMap((action) => (action.commandId ? [action.commandId] : []));

    expect(commandsOf(withPullRequest)).toContain("paseo.git.pr.view");
    expect(commandsOf(withPullRequest).filter((id) => id === "paseo.git.pr.merge")).toEqual([
      "paseo.git.pr.merge",
    ]);
    expect(commandsOf(withoutPullRequest)).toEqual([
      "paseo.git.fetch",
      "paseo.git.pull",
      "paseo.git.pull.rebase",
      "paseo.git.push",
      "paseo.git.push.force",
      "paseo.git.sync",
      "paseo.git.commit",
      "paseo.git.commit.push",
      "paseo.git.commit.pr",
      "paseo.git.pr.create",
      "paseo.git.branch.merge",
      "paseo.git.branch.update",
    ]);
  });

  it("shortens the merge button to Merge PR and keeps the method in the menu", () => {
    const actions = buildGitActions(
      createInput({
        ...openPullRequest,
        pullRequestMergeable: "MERGEABLE",
        pullRequestGithub: githubStatus(),
      }),
    );

    expect(actions.primary).toMatchObject({
      id: "merge-pr-squash",
      label: "Merge PR (squash)",
      buttonLabel: "Merge PR",
    });
  });
});

describe("Force Push and Sync availability", () => {
  it("force pushes a diverged branch", () => {
    const actions = buildGitActions(
      createInput({ hasRemote: true, behindOfOrigin: 2, aheadOfOrigin: 1 }),
    );

    expect(actionOf(actions, "force-push")?.unavailableMessage).toBeUndefined();
    expect(actionOf(actions, "sync")?.unavailableMessage).toBeUndefined();
  });

  it("explains why neither applies", () => {
    const inSync = buildGitActions(createInput({ hasRemote: true }));
    const dirty = buildGitActions(
      createInput({ hasRemote: true, hasUncommittedChanges: true, aheadOfOrigin: 1 }),
    );
    const unpublished = buildGitActions(createInput({ hasRemote: true, upstream: "none" }));

    expect(actionOf(inSync, "force-push")?.unavailableMessage).toBe("Nothing to push.");
    expect(actionOf(inSync, "sync")?.unavailableMessage).toBe("Branch is already in sync.");
    expect(actionOf(dirty, "sync")?.unavailableMessage).toBe(
      "Commit or discard local changes before syncing.",
    );
    expect(actionOf(unpublished, "sync")?.unavailableMessage).toBe(
      "Publish the branch before syncing.",
    );
    expect(actionOf(unpublished, "force-push")?.unavailableMessage).toBe(
      "Publish the branch before force pushing.",
    );
  });
});

describe("commit compounds", () => {
  it("need something to commit", () => {
    const actions = buildGitActions(createInput({ hasRemote: true, isOnBaseBranch: false }));

    for (const id of ["commit", "commit-and-push", "commit-push-and-create-pr"] as const) {
      expect(actionOf(actions, id)?.unavailableMessage).toBe("No changes to commit.");
    }
  });

  it("cannot create a second pull request", () => {
    const actions = buildGitActions(
      createInput({ ...openPullRequest, hasUncommittedChanges: true }),
    );

    expect(actionOf(actions, "commit-push-and-create-pr")?.unavailableMessage).toBe(
      "This branch already has a PR.",
    );
    expect(actionOf(actions, "commit-and-push")?.unavailableMessage).toBeUndefined();
  });
});
