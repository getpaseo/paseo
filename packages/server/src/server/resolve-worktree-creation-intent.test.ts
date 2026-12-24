import { describe, expect, test } from "vitest";

import type { ForgeService } from "../services/forge-service.js";
import { buildForkLocalBranchName } from "../utils/change-request-checkout.js";
import {
  CheckoutSourceForgeMismatchError,
  MissingCheckoutTargetError,
  resolveWorktreeCreationIntent,
  type ResolveWorktreeCreationIntentDeps,
  UnsupportedForgeCheckoutTargetError,
} from "./resolve-worktree-creation-intent.js";

interface GitHubHeadRefLookup {
  cwd: string;
  number: number;
}

interface ResolverHarness {
  forge: string;
  forgeService: ForgeService;
  headRefLookups: GitHubHeadRefLookup[];
  resolveDefaultBaseRef: ResolveWorktreeCreationIntentDeps["resolveDefaultBaseRef"];
  resolveDefaultBranch: ResolveWorktreeCreationIntentDeps["resolveDefaultBranch"];
  fetchRef: ResolveWorktreeCreationIntentDeps["fetchRef"];
  resolveRemoteBranchBaseRef: ResolveWorktreeCreationIntentDeps["resolveRemoteBranchBaseRef"];
}

function createResolverHarness(overrides?: {
  forge?: string;
  forgeService?: Partial<ForgeService>;
}): ResolverHarness {
  const forge = overrides?.forge ?? "github";
  const headRefLookups: GitHubHeadRefLookup[] = [];
  const githubCapabilities: Partial<ForgeService> =
    forge === "github"
      ? {
          defaultCheckoutRefs: ({ changeRequestNumber }) => [
            { remoteName: "origin", remoteRef: `refs/pull/${changeRequestNumber}/head` },
          ],
          buildPrLocalBranchName: ({ headRef, checkoutTarget }) =>
            buildForkLocalBranchName({ headRef, ...checkoutTarget }),
          supportsCrossRepoCheckoutWithoutRefs: true,
        }
      : {};
  const forgeService: ForgeService = {
    listPullRequests: async () => [],
    listIssues: async () => [],
    searchIssuesAndPrs: async () => ({
      items: [],
      featuresEnabled: true,
      githubFeaturesEnabled: true,
    }),
    getPullRequest: async ({ number }) => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/acme/repo/pull/${number}`,
      state: "OPEN",
      body: null,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      labels: [],
    }),
    getPullRequestHeadRef: async ({ cwd, number }) => {
      headRefLookups.push({ cwd, number });
      return `pr-${number}`;
    },
    getPullRequestCheckoutTarget: async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: `pr-${number}`,
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
      headTrust: { trusted: true },
    }),
    getCurrentPullRequestStatus: async () => null,
    createPullRequest: async () => ({
      number: 1,
      url: "https://github.com/acme/repo/pull/1",
    }),
    mergePullRequest: async () => ({ success: true }),
    isAuthenticated: async () => true,
    invalidate: () => {},
    ...githubCapabilities,
    ...overrides?.forgeService,
  };

  return {
    forge,
    forgeService,
    headRefLookups,
    resolveDefaultBaseRef: async () => "refs/remotes/origin/main",
    resolveDefaultBranch: async () => "main",
    fetchRef: async () => "origin",
    resolveRemoteBranchBaseRef: async (_repoRoot, { remote, branch }) =>
      `refs/remotes/${remote}/${branch}`,
  };
}

describe("resolveWorktreeCreationIntent", () => {
  const repoRoot = "/tmp/repo";

  test("branches off the repo default branch when no explicit fields are set", async () => {
    const deps = createResolverHarness();

    await expect(
      resolveWorktreeCreationIntent({ worktreeSlug: "generated-worktree" }, repoRoot, deps),
    ).resolves.toEqual({
      kind: "branch-off",
      baseBranch: "refs/remotes/origin/main",
      branchName: "generated-worktree",
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("branches off the explicit refName when action is branch-off", async () => {
    const deps = createResolverHarness();

    await expect(
      resolveWorktreeCreationIntent(
        { action: "branch-off", refName: "dev", worktreeSlug: "feature" },
        repoRoot,
        deps,
      ),
    ).resolves.toEqual({
      kind: "branch-off",
      baseBranch: "dev",
      branchName: "feature",
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("checks out an explicit branch target", async () => {
    const deps = createResolverHarness();

    await expect(
      resolveWorktreeCreationIntent({ action: "checkout", refName: "dev" }, repoRoot, deps),
    ).resolves.toEqual({
      kind: "checkout-branch",
      branchName: "dev",
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("checks out a GitHub PR target and resolves its head ref", async () => {
    const deps = createResolverHarness();

    await expect(
      resolveWorktreeCreationIntent({ action: "checkout", githubPrNumber: 42 }, repoRoot, deps),
    ).resolves.toEqual({
      kind: "checkout-change-request",
      forge: "github",
      changeRequestNumber: 42,
      headRef: "pr-42",
      baseRefName: "main",
      checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/pull/42/head" }],
      trackOriginHead: true,
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("does not configure a synthetic push remote for same-repo PR targets", async () => {
    const deps = createResolverHarness();
    deps.forgeService.getPullRequestCheckoutTarget = async () => ({
      number: 1790,
      baseRefName: "main",
      headRefName: "daemon-shutdown-diagnostics",
      headOwnerLogin: "getpaseo",
      headRepositorySshUrl: "git@github.com:getpaseo/paseo.git",
      headRepositoryUrl: "https://github.com/getpaseo/paseo",
      isCrossRepository: false,
      headTrust: { trusted: true },
    });

    await expect(
      resolveWorktreeCreationIntent({ action: "checkout", githubPrNumber: 1790 }, repoRoot, deps),
    ).resolves.toEqual({
      kind: "checkout-change-request",
      forge: "github",
      changeRequestNumber: 1790,
      headRef: "daemon-shutdown-diagnostics",
      baseRefName: "main",
      checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/pull/1790/head" }],
      trackOriginHead: true,
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("does not track origin for a same-repo head with no origin branch", async () => {
    const deps = createResolverHarness();
    deps.forgeService.getPullRequestCheckoutTarget = async () => ({
      number: 42,
      baseRefName: "main",
      headRefName: "ford/towel",
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
      headTrust: { trusted: true },
      headRefKind: "pull-ref",
    });

    const intent = await resolveWorktreeCreationIntent(
      { action: "checkout", githubPrNumber: 42 },
      repoRoot,
      deps,
    );

    expect(intent).not.toHaveProperty("trackOriginHead");
  });

  test("configures the contributor remote for fork PR targets", async () => {
    const deps = createResolverHarness();
    deps.forgeService.getPullRequestCheckoutTarget = async () => ({
      number: 526,
      baseRefName: "main",
      headRefName: "main",
      headOwnerLogin: "therainisme",
      headRepositorySshUrl: "git@github.com:therainisme/paseo.git",
      headRepositoryUrl: "https://github.com/therainisme/paseo",
      isCrossRepository: true,
      headTrust: { trusted: false, headRepository: "therainisme/paseo" },
    });

    await expect(
      resolveWorktreeCreationIntent({ action: "checkout", githubPrNumber: 526 }, repoRoot, deps),
    ).resolves.toEqual({
      kind: "checkout-change-request",
      forge: "github",
      changeRequestNumber: 526,
      headRef: "main",
      baseRefName: "main",
      checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/pull/526/head" }],
      headRepositoryOwner: "therainisme",
      headRepository: "therainisme/paseo",
      untrustedSource: {
        kind: "change_request",
        forge: "github",
        number: 526,
        headRepository: "therainisme/paseo",
      },
      localBranchName: "therainisme/main",
      pushRemoteUrl: "git@github.com:therainisme/paseo.git",
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("prefixes the pr number when the fork was deleted", async () => {
    const deps = createResolverHarness();
    deps.forgeService.getPullRequestCheckoutTarget = async () => ({
      number: 42,
      baseRefName: "main",
      headRefName: "towel",
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: true,
      headTrust: { trusted: false, headRepository: "unknown repository" },
    });

    const intent = await resolveWorktreeCreationIntent(
      { action: "checkout", githubPrNumber: 42 },
      repoRoot,
      deps,
    );

    expect(intent).toMatchObject({ headRef: "towel", localBranchName: "pr-42/towel" });
    expect(intent).not.toHaveProperty("pushRemoteUrl");
    expect(intent).not.toHaveProperty("trackOriginHead");
  });

  test("uses an adapter-selected push URL before the generic SSH preference", async () => {
    const deps = createResolverHarness({
      forge: "acme",
      forgeService: {
        getPullRequestCheckoutTarget: async () => ({
          number: 7,
          baseRefName: "main",
          headRefName: "feature/acme",
          checkoutRefs: [
            {
              remoteUrl: "https://forge.example.com/org/contributor/repo.git",
              remoteRef: "refs/heads/feature/acme",
            },
          ],
          headOwnerLogin: "org/contributor/repo",
          preferredPushUrl: "https://forge.example.com/org/contributor/repo.git",
          headRepositorySshUrl: "git@forge.example.com:org/contributor/repo.git",
          headRepositoryUrl: "https://forge.example.com/org/contributor/repo.git",
          isCrossRepository: true,
          headTrust: { trusted: false, headRepository: "org/contributor/repo" },
        }),
      },
    });

    await expect(
      resolveWorktreeCreationIntent(
        {
          action: "checkout",
          checkoutSource: { kind: "change_request", forge: "acme", number: 7 },
        },
        repoRoot,
        deps,
      ),
    ).resolves.toMatchObject({
      kind: "checkout-change-request",
      forge: "acme",
      changeRequestNumber: 7,
      pushRemoteUrl: "https://forge.example.com/org/contributor/repo.git",
    });
  });

  test("uses an explicit PR head ref without calling GitHub", async () => {
    const deps = createResolverHarness();

    await expect(
      resolveWorktreeCreationIntent(
        { action: "checkout", githubPrNumber: 42, refName: "head-ref" },
        repoRoot,
        deps,
      ),
    ).resolves.toEqual({
      kind: "checkout-change-request",
      forge: "github",
      changeRequestNumber: 42,
      headRef: "head-ref",
      baseRefName: "main",
      checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/pull/42/head" }],
      trackOriginHead: true,
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("checks out a GitLab MR source branch from the checkout target", async () => {
    const deps = createResolverHarness({
      forge: "gitlab",
      forgeService: {
        getPullRequestCheckoutTarget: async ({ number }) => ({
          number,
          baseRefName: "main",
          headRefName: "feature/mr-source",
          headOwnerLogin: null,
          headRepositorySshUrl: null,
          headRepositoryUrl: null,
          isCrossRepository: false,
          headTrust: { trusted: true },
        }),
      },
    });

    await expect(
      resolveWorktreeCreationIntent({ action: "checkout", githubPrNumber: 7 }, repoRoot, deps),
    ).resolves.toEqual({
      kind: "checkout-change-request",
      forge: "gitlab",
      changeRequestNumber: 7,
      headRef: "feature/mr-source",
      baseRefName: "main",
      checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/heads/feature/mr-source" }],
      trackOriginHead: true,
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("checks out a cross-repository GitLab MR when the adapter provides a checkout ref", async () => {
    const deps = createResolverHarness({
      forge: "gitlab",
      forgeService: {
        getPullRequestCheckoutTarget: async ({ number }) => ({
          number,
          baseRefName: "main",
          headRefName: "feature/mr-source",
          headOwnerLogin: null,
          headRepositorySshUrl: null,
          headRepositoryUrl: null,
          checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/merge-requests/7/head" }],
          isCrossRepository: true,
          headTrust: { trusted: false, headRepository: "unknown repository" },
        }),
      },
    });

    await expect(
      resolveWorktreeCreationIntent({ action: "checkout", githubPrNumber: 7 }, repoRoot, deps),
    ).resolves.toEqual({
      kind: "checkout-change-request",
      forge: "gitlab",
      changeRequestNumber: 7,
      headRef: "feature/mr-source",
      headRepository: "unknown repository",
      untrustedSource: {
        kind: "change_request",
        forge: "gitlab",
        number: 7,
        headRepository: "unknown repository",
      },
      baseRefName: "main",
      checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/merge-requests/7/head" }],
    });
    expect(deps.headRefLookups).toEqual([]);
  });

  test("names the local branch pr-<number> for a gitea pull-ref-only head", async () => {
    const deps = createResolverHarness({
      forge: "gitea",
      forgeService: {
        defaultCheckoutRefs: ({ changeRequestNumber }) => [
          { remoteName: "origin", remoteRef: `refs/pull/${changeRequestNumber}/head` },
          { remoteName: "upstream", remoteRef: `refs/pull/${changeRequestNumber}/head` },
        ],
        buildPrLocalBranchName: ({ headRef, checkoutTarget }) =>
          buildForkLocalBranchName({ headRef, ...checkoutTarget }),
        getPullRequestCheckoutTarget: async ({ number }) => ({
          number,
          baseRefName: "main",
          headRefName: `refs/pull/${number}/head`,
          headOwnerLogin: null,
          headRepositorySshUrl: null,
          headRepositoryUrl: null,
          isCrossRepository: false,
          headTrust: { trusted: true },
          headRefKind: "pull-ref",
        }),
      },
    });

    const intent = await resolveWorktreeCreationIntent(
      { action: "checkout", checkoutSource: { kind: "change_request", number: 3 } },
      repoRoot,
      deps,
    );

    expect(intent).toMatchObject({ localBranchName: "pr-3" });
    expect(intent).not.toHaveProperty("trackOriginHead");
  });

  test("names the local branch owner/pr-<number> for a gitea fork pull-ref-only head", async () => {
    const deps = createResolverHarness({
      forge: "gitea",
      forgeService: {
        defaultCheckoutRefs: ({ changeRequestNumber }) => [
          { remoteName: "origin", remoteRef: `refs/pull/${changeRequestNumber}/head` },
          { remoteName: "upstream", remoteRef: `refs/pull/${changeRequestNumber}/head` },
        ],
        buildPrLocalBranchName: ({ headRef, checkoutTarget }) =>
          buildForkLocalBranchName({ headRef, ...checkoutTarget }),
        supportsCrossRepoCheckoutWithoutRefs: true,
        getPullRequestCheckoutTarget: async ({ number }) => ({
          number,
          baseRefName: "main",
          headRefName: `refs/pull/${number}/head`,
          headOwnerLogin: "contributor",
          headRepositorySshUrl: "git@gitea.test:contributor/repo.git",
          headRepositoryUrl: "https://gitea.test/contributor/repo",
          isCrossRepository: true,
          headTrust: { trusted: false, headRepository: "contributor/repo" },
          headRefKind: "pull-ref",
        }),
      },
    });

    const intent = await resolveWorktreeCreationIntent(
      { action: "checkout", checkoutSource: { kind: "change_request", number: 3 } },
      repoRoot,
      deps,
    );

    expect(intent).toMatchObject({ localBranchName: "contributor/pr-3" });
  });

  test("does not double the pr number for a gitea deleted fork's pull-ref-only head", async () => {
    const deps = createResolverHarness({
      forge: "gitea",
      forgeService: {
        defaultCheckoutRefs: ({ changeRequestNumber }) => [
          { remoteName: "origin", remoteRef: `refs/pull/${changeRequestNumber}/head` },
          { remoteName: "upstream", remoteRef: `refs/pull/${changeRequestNumber}/head` },
        ],
        buildPrLocalBranchName: ({ headRef, checkoutTarget }) =>
          buildForkLocalBranchName({ headRef, ...checkoutTarget }),
        supportsCrossRepoCheckoutWithoutRefs: true,
        getPullRequestCheckoutTarget: async ({ number }) => ({
          number,
          baseRefName: "main",
          headRefName: `refs/pull/${number}/head`,
          headOwnerLogin: null,
          headRepositorySshUrl: null,
          headRepositoryUrl: null,
          isCrossRepository: true,
          headTrust: { trusted: false, headRepository: "unknown repository" },
          headRefKind: "pull-ref",
        }),
      },
    });

    const intent = await resolveWorktreeCreationIntent(
      { action: "checkout", checkoutSource: { kind: "change_request", number: 3 } },
      repoRoot,
      deps,
    );

    expect(intent).toMatchObject({ localBranchName: "pr-3" });
  });

  test("reports unsupported cross-repository checkout targets without a checkout ref", async () => {
    const deps = createResolverHarness({
      forge: "gitea",
      forgeService: {
        getPullRequestCheckoutTarget: async ({ number }) => ({
          number,
          baseRefName: "main",
          headRefName: "feature/fork",
          headOwnerLogin: null,
          headRepositorySshUrl: null,
          headRepositoryUrl: null,
          isCrossRepository: true,
          headTrust: { trusted: false, headRepository: "unknown repository" },
        }),
      },
    });

    await expect(
      resolveWorktreeCreationIntent({ action: "checkout", githubPrNumber: 7 }, repoRoot, deps),
    ).rejects.toThrow(UnsupportedForgeCheckoutTargetError);
  });

  test("rejects change request checkout when the source forge differs from the workspace forge", async () => {
    const deps = createResolverHarness({ forge: "github" });

    await expect(
      resolveWorktreeCreationIntent(
        {
          action: "checkout",
          checkoutSource: { kind: "change_request", forge: "gitlab", number: 7 },
        },
        repoRoot,
        deps,
      ),
    ).rejects.toThrow(CheckoutSourceForgeMismatchError);
  });

  test("rejects checkout without a target", async () => {
    const deps = createResolverHarness();

    await expect(
      resolveWorktreeCreationIntent({ action: "checkout" }, repoRoot, deps),
    ).rejects.toBeInstanceOf(MissingCheckoutTargetError);
  });
});
