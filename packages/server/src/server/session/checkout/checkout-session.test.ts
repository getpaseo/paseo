import { SessionDelivery } from "../owned-subscriptions/index.js";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import pino from "pino";
import {
  type CheckoutDiffSubscriber,
  CheckoutSession,
  type CheckoutSessionHost,
} from "./checkout-session.js";
import {
  createGitMutationService,
  type GitMutationService,
} from "../git-mutation/git-mutation-service.js";
import { WorkspaceGitServiceImpl } from "../../workspace-git-service.js";
import { GitCommandError } from "../../../utils/run-git-command.js";
import {
  CheckoutConflictError,
  RemoteFetchError,
  getCheckoutShortstat,
  getCheckoutSnapshotFacts,
  renameCurrentBranch,
} from "../../../utils/checkout-git.js";
import { createGitHubService } from "../../../services/github-service.js";
import { ForgeCliMissingError } from "../../../services/forge-cli-command.js";
import type { ForgeService } from "../../../services/forge-service.js";
import type { SessionOutboundMessage } from "../../messages.js";
import type {
  CheckoutDiffCompareInput,
  CheckoutDiffSnapshotPayload,
} from "../../checkout-diff-manager.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
} from "../../workspace-git-service.js";
import {
  createNoGitWorkspaceRuntimeSnapshot,
  createNoopWorkspaceGitService,
} from "../../test-utils/workspace-git-service-stub.js";
import { createGitFixture } from "../../../test-utils/git-fixture.js";
import { createTestProjectConfigStore } from "../../../test-utils/project-config-store.js";
import { createWorktree, deletePaseoWorktree } from "../../../utils/worktree.js";
import { expandTilde } from "../../../utils/path.js";
import type { GitMetadataGenerator } from "./git-metadata-generator.js";
import { capturePrCheckoutState, createPullRequest } from "../../../utils/checkout-git.js";

function isCheckDetailsResponse(msg: SessionOutboundMessage): boolean {
  return msg.type === "checkout.forge.get_check_details.response";
}

function isTimelineResponse(msg: SessionOutboundMessage): boolean {
  return msg.type === "pull_request_timeline_response";
}

interface FakeDiffSubscription {
  cwd: string;
  compare: CheckoutDiffCompareInput;
  emit(snapshot: CheckoutDiffSnapshotPayload): void;
  unsubscribeCalls: number;
}

function createFakeDiffSubscriber(initial: CheckoutDiffSnapshotPayload) {
  const subscriptions: FakeDiffSubscription[] = [];
  const refreshedCwds: string[] = [];
  const subscriber: CheckoutDiffSubscriber = {
    readCommitFile: async () => null,
    read: async (params) => ({ ...initial, cwd: params.cwd }),
    subscribe: async (params, listener) => {
      let isSubscribed = true;
      const subscription: FakeDiffSubscription = {
        cwd: params.cwd,
        compare: params.compare,
        unsubscribeCalls: 0,
        emit: (snapshot) => {
          if (isSubscribed) {
            listener(snapshot);
          }
        },
      };
      const unsubscribe = () => {
        if (!isSubscribed) {
          return;
        }
        isSubscribed = false;
        subscription.unsubscribeCalls += 1;
      };
      params.signal?.addEventListener("abort", unsubscribe, { once: true });
      subscriptions.push(subscription);
      return {
        initial: { ...initial, cwd: params.cwd },
        unsubscribe,
      };
    },
    scheduleRefreshForCwd: async (cwd) => {
      refreshedCwds.push(cwd);
    },
  };
  return { subscriber, subscriptions, refreshedCwds };
}

interface RecordedHostCalls {
  emitWorkspaceUpdateForCwd: string[];
  handleWorkspaceGitBranchSnapshot: Array<{ cwd: string; branchName: string | null }>;
  renameCurrentBranch: Array<{ cwd: string; branch: string }>;
}

type GitMutationFake = Pick<GitMutationService, "checkoutExistingBranch" | "notifyGitMutation">;

interface RecordedGitMutationCalls {
  notifyGitMutation: Array<{
    cwd: string;
    reason: string;
    options?: { invalidateForge?: boolean };
  }>;
  checkoutExistingBranch: Array<{ cwd: string; branch: string }>;
}

interface RecordedGeneratorCalls {
  generateCommitMessage: string[];
  generatePullRequestText: Array<{ cwd: string; baseRef?: string }>;
}

function makeCheckoutSession(options?: {
  paseoHome?: string;
  git?: Partial<WorkspaceGitService>;
  diff?: CheckoutDiffSubscriber;
  github?: Partial<ForgeService>;
  host?: Partial<CheckoutSessionHost>;
  gitMutation?: Partial<GitMutationFake>;
  gitMetadataGenerator?: Partial<GitMetadataGenerator>;
}) {
  const emitted: SessionOutboundMessage[] = [];
  const hostCalls: RecordedHostCalls = {
    emitWorkspaceUpdateForCwd: [],
    handleWorkspaceGitBranchSnapshot: [],
    renameCurrentBranch: [],
  };
  const gitMutationCalls: RecordedGitMutationCalls = {
    notifyGitMutation: [],
    checkoutExistingBranch: [],
  };
  const generatorCalls: RecordedGeneratorCalls = {
    generateCommitMessage: [],
    generatePullRequestText: [],
  };
  const host: CheckoutSessionHost = {
    emit: (msg) => emitted.push(msg),
    emitWorkspaceUpdateForCwd: async (cwd) => {
      hostCalls.emitWorkspaceUpdateForCwd.push(cwd);
    },
    handleWorkspaceGitBranchSnapshot: (cwd, branchName) => {
      hostCalls.handleWorkspaceGitBranchSnapshot.push({ cwd, branchName });
    },
    renameCurrentBranch: async (cwd, branch) => {
      hostCalls.renameCurrentBranch.push({ cwd, branch });
      return { previousBranch: null, currentBranch: branch };
    },
    isWorkspaceObserved: () => true,
    noteWorkspaceDemand: () => {},
    retainWorkspaceDemand: () => () => {},
    ...options?.host,
  };
  const gitMutation: GitMutationFake = {
    notifyGitMutation: async (cwd, reason, opts) => {
      gitMutationCalls.notifyGitMutation.push({ cwd, reason, options: opts });
    },
    checkoutExistingBranch: async (cwd, branch) => {
      gitMutationCalls.checkoutExistingBranch.push({ cwd, branch });
      return { source: "local" };
    },
    ...options?.gitMutation,
  };
  const gitMetadataGenerator: GitMetadataGenerator = {
    generateCommitMessage: async (cwd) => {
      generatorCalls.generateCommitMessage.push(cwd);
      return "";
    },
    generatePullRequestText: async (cwd, baseRef) => {
      generatorCalls.generatePullRequestText.push({ cwd, baseRef });
      return { title: "", body: "", draft: false };
    },
    ...options?.gitMetadataGenerator,
  };
  const github: ForgeService = { ...createGitHubService(), ...options?.github };
  const checkout = new CheckoutSession({
    host,
    gitMutation,
    workspaceGitService: createNoopWorkspaceGitService(options?.git),
    github,
    checkoutDiffManager:
      options?.diff ?? createFakeDiffSubscriber({ cwd: "", files: [], error: null }).subscriber,
    gitMetadataGenerator,
    paseoHome: options?.paseoHome ?? "/tmp/paseo-home",
    worktreesRoot: undefined,
    logger: pino({ level: "silent" }),
  });
  const delivery = new SessionDelivery((_source, message) => emitted.push(message));
  return {
    checkout,
    emitted,
    hostCalls,
    gitMutationCalls,
    generatorCalls,
    subscribe: (request: Parameters<CheckoutSession["handleSubscribeDiffRequest"]>[0]) =>
      delivery.request(undefined, request, () =>
        checkout.handleSubscribeDiffRequest(request, delivery),
      ),
    unsubscribe: (request: Parameters<CheckoutSession["handleUnsubscribeDiffRequest"]>[0]) =>
      delivery.request(undefined, request, () =>
        checkout.handleUnsubscribeDiffRequest(request, delivery),
      ),
    close: () => delivery.close(),
  };
}

function createGitSnapshot(
  cwd: string,
  currentBranch: string,
  overrides?: { isDirty?: boolean },
): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: cwd,
      currentBranch,
      remoteUrl: null,
      isPaseoOwnedWorktree: false,
      isDirty: overrides?.isDirty ?? false,
      baseRef: null,
      aheadBehind: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      hasRemote: false,
      diffStat: null,
    },
    forge: { featuresEnabled: false, pullRequest: null, error: null },
  };
}

describe("CheckoutSession", () => {
  describe("status", () => {
    it("emits a checkout status response built from the git snapshot", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: { getGitSnapshot: async () => createGitSnapshot("/repo", "main") },
      });

      await checkout.handleStatusRequest({
        type: "checkout_status_request",
        cwd: "/repo",
        requestId: "r1",
      });

      expect(emitted).toEqual([
        {
          type: "checkout_status_response",
          payload: expect.objectContaining({
            cwd: "/repo",
            requestId: "r1",
            isGit: true,
            currentBranch: "main",
          }),
        },
      ]);
    });

    it("emits an error status response when the git snapshot read fails", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          getGitSnapshot: async () => {
            throw new Error("boom");
          },
        },
      });

      await checkout.handleStatusRequest({
        type: "checkout_status_request",
        cwd: "/repo",
        requestId: "r2",
      });

      expect(emitted).toEqual([
        {
          type: "checkout_status_response",
          payload: expect.objectContaining({
            cwd: "/repo",
            requestId: "r2",
            isGit: false,
            error: { code: "UNKNOWN", message: "boom" },
          }),
        },
      ]);
    });

    it("promotes unobserved workspaces and forces a fresh catch-up read on status request", async () => {
      const demandCalls: Array<{ cwd: string; ensureObserved?: boolean }> = [];
      const snapshotCalls: Array<{ cwd: string; options: unknown }> = [];
      let observed = false;

      const { checkout } = makeCheckoutSession({
        host: {
          isWorkspaceObserved: () => observed,
          noteWorkspaceDemand: (cwd, options) => {
            demandCalls.push({ cwd, ensureObserved: options?.ensureObserved });
            observed = true;
          },
        },
        git: {
          getGitSnapshot: async (cwd, options) => {
            snapshotCalls.push({ cwd, options });
            return createGitSnapshot(cwd, "caught-up");
          },
        },
      });

      await checkout.handleStatusRequest({
        type: "checkout_status_request",
        cwd: "/repo",
        requestId: "r-cold",
      });
      expect(demandCalls).toEqual([{ cwd: "/repo", ensureObserved: true }]);
      expect(snapshotCalls).toEqual([
        { cwd: "/repo", options: { force: true, reason: "checkout-status-catchup" } },
      ]);

      await checkout.handleStatusRequest({
        type: "checkout_status_request",
        cwd: "/repo",
        requestId: "r-warm",
      });
      expect(demandCalls).toEqual([
        { cwd: "/repo", ensureObserved: true },
        { cwd: "/repo", ensureObserved: false },
      ]);
      expect(snapshotCalls).toEqual([
        { cwd: "/repo", options: { force: true, reason: "checkout-status-catchup" } },
        { cwd: "/repo", options: undefined },
      ]);
    });
  });

  describe("validate branch", () => {
    it.each(["feature", "fix/#123-login"])("validates local branch %s", async (name) => {
      const { checkout, emitted } = makeCheckoutSession({
        git: { validateBranchRef: async () => ({ kind: "local", name: name }) },
      });

      await checkout.handleValidateBranchRequest({
        type: "validate_branch_request",
        cwd: "/repo",
        branchName: name,
        requestId: "r3",
      });

      expect(emitted).toEqual([
        {
          type: "validate_branch_response",
          payload: {
            exists: true,
            resolvedRef: name,
            isRemote: false,
            error: null,
            requestId: "r3",
          },
        },
      ]);
    });

    it("reports a missing branch as not found", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: { validateBranchRef: async () => ({ kind: "not-found" }) },
      });

      await checkout.handleValidateBranchRequest({
        type: "validate_branch_request",
        cwd: "/repo",
        branchName: "ghost",
        requestId: "r4",
      });

      expect(emitted).toEqual([
        {
          type: "validate_branch_response",
          payload: {
            exists: false,
            resolvedRef: null,
            isRemote: false,
            error: null,
            requestId: "r4",
          },
        },
      ]);
    });

    it("reports an invalid branch from the Git service", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          validateBranchRef: async () => {
            throw new Error("Invalid branch: bad ref!");
          },
        },
      });

      await checkout.handleValidateBranchRequest({
        type: "validate_branch_request",
        cwd: "/repo",
        branchName: "bad ref!",
        requestId: "r5",
      });

      expect(emitted).toEqual([
        {
          type: "validate_branch_response",
          payload: {
            exists: false,
            resolvedRef: null,
            isRemote: false,
            error: "Invalid branch: bad ref!",
            requestId: "r5",
          },
        },
      ]);
    });
  });

  describe("branch suggestions", () => {
    it("emits branch names and details", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          suggestBranchesForCwd: async () => [
            { name: "main", committerDate: 1, hasLocal: true, hasRemote: true },
            { name: "dev", committerDate: 2, hasLocal: true, hasRemote: false },
          ],
        },
      });

      await checkout.handleBranchSuggestionsRequest({
        type: "branch_suggestions_request",
        cwd: "/repo",
        requestId: "r6",
      });

      expect(emitted).toEqual([
        {
          type: "branch_suggestions_response",
          payload: {
            branches: ["main", "dev"],
            branchDetails: [
              { name: "main", committerDate: 1, hasLocal: true, hasRemote: true },
              { name: "dev", committerDate: 2, hasLocal: true, hasRemote: false },
            ],
            error: null,
            requestId: "r6",
          },
        },
      ]);
    });
  });

  describe("refresh", () => {
    it("forces a github-inclusive snapshot, nudges diffs, and confirms success", async () => {
      const snapshotCalls: Array<{ cwd: string; options: unknown }> = [];
      const { subscriber, refreshedCwds } = createFakeDiffSubscriber({
        cwd: "",
        files: [],
        error: null,
      });
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          getSnapshot: async (cwd, snapshotOptions) => {
            snapshotCalls.push({ cwd, options: snapshotOptions });
            return createNoGitWorkspaceRuntimeSnapshot(cwd);
          },
        },
        diff: subscriber,
      });

      await checkout.handleRefreshRequest({
        type: "checkout.refresh.request",
        cwd: "/repo",
        requestId: "r7",
      });

      expect(snapshotCalls).toEqual([
        {
          cwd: "/repo",
          options: {
            force: true,
            includeForge: true,
            reason: "manual-refresh",
            afterInFlight: true,
          },
        },
      ]);
      expect(refreshedCwds).toEqual(["/repo"]);
      expect(emitted).toEqual([
        {
          type: "checkout.refresh.response",
          payload: { cwd: "/repo", success: true, error: null, requestId: "r7" },
        },
      ]);
    });

    it("expands a tilde cwd before refreshing git and diffs", async () => {
      const snapshotCalls: string[] = [];
      const { subscriber, refreshedCwds } = createFakeDiffSubscriber({
        cwd: "",
        files: [],
        error: null,
      });
      const { checkout } = makeCheckoutSession({
        git: {
          getSnapshot: async (cwd) => {
            snapshotCalls.push(cwd);
            return createNoGitWorkspaceRuntimeSnapshot(cwd);
          },
        },
        diff: subscriber,
      });

      await checkout.handleRefreshRequest({
        type: "checkout.refresh.request",
        cwd: "~/repo",
        requestId: "r-tilde",
      });

      const resolvedCwd = expandTilde("~/repo");
      expect(snapshotCalls).toEqual([resolvedCwd]);
      expect(refreshedCwds).toEqual([resolvedCwd]);
    });

    it.each(["getCheckoutSnapshotFacts", "getCheckoutShortstat"] as const)(
      "reports an edit made after a running refresh finished %s",
      async (heldRead) => {
        const fixture = await createGitFixture({ withRemote: true });
        const repo = fixture.dir;

        const readFinished = Promise.withResolvers<void>();
        const releaseRead = Promise.withResolvers<void>();
        async function holdRead<T>(read: typeof heldRead, result: Promise<T>): Promise<T> {
          const value = await result;
          if (read === heldRead) {
            readFinished.resolve();
            await releaseRead.promise;
          }
          return value;
        }
        const workspaceGitService = new WorkspaceGitServiceImpl({
          logger: pino({ level: "silent" }),
          paseoHome: join(repo, "..", ".paseo"),
          deps: {
            getCheckoutSnapshotFacts: (...args) =>
              holdRead("getCheckoutSnapshotFacts", getCheckoutSnapshotFacts(...args)),
            getCheckoutShortstat: (...args) =>
              holdRead("getCheckoutShortstat", getCheckoutShortstat(...args)),
          },
        });
        const refreshRequested = Promise.withResolvers<void>();
        const { checkout, emitted } = makeCheckoutSession({
          git: {
            resolveForge: (cwd) => workspaceGitService.resolveForge(cwd),
            getSnapshot: (cwd, snapshotOptions) => {
              const snapshot = workspaceGitService.getSnapshot(cwd, snapshotOptions);
              refreshRequested.resolve();
              return snapshot;
            },
          },
        });

        try {
          const openProject = workspaceGitService.getSnapshot(repo, {
            force: true,
            includeForge: true,
            reason: "open_project",
          });
          // Racing each signal with its operation reports an early failure instead of a timeout.
          await Promise.race([readFinished.promise, openProject]);
          appendFileSync(join(repo, "README.md"), "one\ntwo\n");
          const refresh = checkout.handleRefreshRequest({
            type: "checkout.refresh.request",
            cwd: repo,
            requestId: "r-in-flight",
          });
          await Promise.race([refreshRequested.promise, refresh]);
          releaseRead.resolve();
          await Promise.all([openProject, refresh]);

          expect(emitted).toEqual([
            {
              type: "checkout.refresh.response",
              payload: { cwd: repo, success: true, error: null, requestId: "r-in-flight" },
            },
          ]);
          const snapshot = await workspaceGitService.getSnapshot(repo, { includeForge: false });
          expect(snapshot.git.diffStat).toEqual({ additions: 2, deletions: 0 });
        } finally {
          releaseRead.resolve();
          await workspaceGitService.dispose();
        }
      },
    );
  });

  describe("discard changes", () => {
    it("discards the paths, notifies git mutation, refreshes diffs, and confirms success", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "checkout-session-discard-"));
      const cwd = realpathSync(tempDir);
      try {
        execFileSync("git", ["init", "-q"], { cwd });
        execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
        execFileSync("git", ["config", "user.name", "Test User"], { cwd });
        writeFileSync(join(cwd, "file.txt"), "original\n");
        execFileSync("git", ["add", "file.txt"], { cwd });
        execFileSync("git", ["commit", "-qm", "initial"], { cwd });
        writeFileSync(join(cwd, "file.txt"), "changed\n");

        const { subscriber, refreshedCwds } = createFakeDiffSubscriber({
          cwd: "",
          files: [],
          error: null,
        });
        const { checkout, emitted, gitMutationCalls } = makeCheckoutSession({ diff: subscriber });

        await checkout.handleCheckoutDiscardChangesRequest({
          type: "checkout.discard_changes.request",
          cwd,
          paths: ["file.txt"],
          requestId: "discard-1",
        });

        expect(readFileSync(join(cwd, "file.txt"), "utf8").replaceAll("\r\n", "\n")).toBe(
          "original\n",
        );
        expect(gitMutationCalls.notifyGitMutation).toEqual([
          { cwd, reason: "discard-changes", options: undefined },
        ]);
        expect(refreshedCwds).toEqual([cwd]);
        expect(emitted).toEqual([
          {
            type: "checkout.discard_changes.response",
            payload: { cwd, success: true, error: null, requestId: "discard-1" },
          },
        ]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("returns the checkout error without notifying git or refreshing diffs", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "checkout-session-discard-error-"));
      const cwd = realpathSync(tempDir);
      try {
        const { subscriber, refreshedCwds } = createFakeDiffSubscriber({
          cwd: "",
          files: [],
          error: null,
        });
        const { checkout, emitted, gitMutationCalls } = makeCheckoutSession({ diff: subscriber });

        await checkout.handleCheckoutDiscardChangesRequest({
          type: "checkout.discard_changes.request",
          cwd,
          paths: ["file.txt"],
          requestId: "discard-error",
        });

        expect(gitMutationCalls.notifyGitMutation).toEqual([]);
        expect(refreshedCwds).toEqual([]);
        expect(emitted).toEqual([
          {
            type: "checkout.discard_changes.response",
            payload: {
              cwd,
              success: false,
              error: { code: "NOT_GIT_REPO", message: `Not a git repository: ${cwd}` },
              requestId: "discard-error",
            },
          },
        ]);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });

  describe("fetch and sync", () => {
    const summary = { summary: "Fetched new changes.", output: "main -> origin/main" };

    /** Sends the request to a checkout whose Git operation resolves or rejects as given. */
    async function runOperation(
      operation: "fetch" | "sync",
      outcome: typeof summary | Error,
    ): Promise<{ payload: unknown; refreshed: unknown[]; refreshedDiffs: string[] }> {
      const { subscriber, refreshedCwds } = createFakeDiffSubscriber({
        cwd: "",
        files: [],
        error: null,
      });
      const run = async () => {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      };
      const { checkout, emitted, gitMutationCalls } = makeCheckoutSession({
        diff: subscriber,
        git: { fetchRemotes: run, syncCurrentBranch: run },
      });
      const request = { cwd: "/repo", requestId: "remote-1" };
      if (operation === "fetch") {
        await checkout.handleCheckoutFetchRequest({ type: "checkout.fetch.request", ...request });
      } else {
        await checkout.handleCheckoutSyncRequest({ type: "checkout.sync.request", ...request });
      }
      expect(emitted.map((message) => message.type)).toEqual([`checkout.${operation}.response`]);
      return {
        payload: (emitted[0] as { payload: unknown }).payload,
        refreshed: gitMutationCalls.notifyGitMutation,
        refreshedDiffs: refreshedCwds,
      };
    }

    it.each(["fetch", "sync"] as const)("%s refreshes the checkout and reports", async (reason) => {
      expect(await runOperation(reason, summary)).toEqual({
        payload: { cwd: "/repo", success: true, ...summary, error: null, requestId: "remote-1" },
        refreshed: [{ cwd: "/repo", reason, options: { invalidateForge: true } }],
        refreshedDiffs: ["/repo"],
      });
    });

    it("sends the Git output of a fetch that failed, leaving any refresh to the Git service", async () => {
      const cause = new GitCommandError("git fetch failed", {
        stdout: "",
        stderr: "\u001b[31mfatal: Could not resolve host\u001b[0m\n",
      });

      const result = await runOperation(
        "fetch",
        new RemoteFetchError("Could not fetch 'origin'.", { cause }),
      );

      expect(result).toEqual({
        payload: {
          cwd: "/repo",
          success: false,
          error: {
            code: "UNKNOWN",
            message: "Could not fetch 'origin'.",
            output: "fatal: Could not resolve host",
          },
          requestId: "remote-1",
        },
        refreshed: [],
        refreshedDiffs: [],
      });
    });

    it("reports a sync that stopped on a conflict", async () => {
      expect(await runOperation("sync", new CheckoutConflictError("Sync stopped."))).toMatchObject({
        payload: { success: false, error: { code: "MERGE_CONFLICT", message: "Sync stopped." } },
      });
    });
  });

  describe("diff subscriptions", () => {
    it("opens a subscription, streams updates tagged with the id, and tears down on unsubscribe", async () => {
      const { subscriber, subscriptions } = createFakeDiffSubscriber({
        cwd: "/repo",
        files: [],
        error: null,
      });
      const { subscribe, unsubscribe, emitted } = makeCheckoutSession({ diff: subscriber });

      await subscribe({
        type: "subscribe_checkout_diff_request",
        subscriptionId: "s1",
        cwd: "/repo",
        compare: { mode: "uncommitted" },
        requestId: "r8",
      });

      expect(emitted).toEqual([
        {
          type: "subscribe_checkout_diff_response",
          payload: { subscriptionId: "s1", cwd: "/repo", files: [], error: null, requestId: "r8" },
        },
      ]);
      expect(subscriptions).toHaveLength(1);

      subscriptions[0].emit({
        cwd: "/repo",
        files: [],
        error: { code: "UNKNOWN", message: "transient" },
      });

      expect(emitted[1]).toEqual({
        type: "checkout_diff_update",
        payload: {
          subscriptionId: "s1",
          cwd: "/repo",
          files: [],
          error: { code: "UNKNOWN", message: "transient" },
        },
      });

      await unsubscribe({
        type: "unsubscribe_checkout_diff_request",
        subscriptionId: "s1",
      });

      expect(subscriptions[0].unsubscribeCalls).toBe(1);
    });

    it("preserves legacy replacement when an existing id when the same id subscribes again", async () => {
      const { subscriber, subscriptions } = createFakeDiffSubscriber({
        cwd: "/repo",
        files: [],
        error: null,
      });
      const { subscribe } = makeCheckoutSession({ diff: subscriber });

      await subscribe({
        type: "subscribe_checkout_diff_request",
        subscriptionId: "s1",
        cwd: "/repo",
        compare: { mode: "uncommitted" },
        requestId: "first",
      });
      await subscribe({
        type: "subscribe_checkout_diff_request",
        subscriptionId: "s1",
        cwd: "/repo",
        compare: { mode: "uncommitted" },
        requestId: "second",
      });

      expect(subscriptions).toHaveLength(2);
      expect(subscriptions[0].unsubscribeCalls).toBe(1);
      expect(subscriptions[1].unsubscribeCalls).toBe(0);
    });

    it("unsubscribes every live subscription on cleanup", async () => {
      const { subscriber, subscriptions } = createFakeDiffSubscriber({
        cwd: "/repo",
        files: [],
        error: null,
      });
      const { subscribe, close } = makeCheckoutSession({ diff: subscriber });

      await subscribe({
        type: "subscribe_checkout_diff_request",
        subscriptionId: "s1",
        cwd: "/repo",
        compare: { mode: "uncommitted" },
        requestId: "r",
      });
      await subscribe({
        type: "subscribe_checkout_diff_request",
        subscriptionId: "s2",
        cwd: "/repo",
        compare: { mode: "uncommitted" },
        requestId: "r",
      });

      await close();

      expect(subscriptions[0].unsubscribeCalls).toBe(1);
      expect(subscriptions[1].unsubscribeCalls).toBe(1);
    });
  });

  describe("status updates", () => {
    it("emits a checkout status update for a workspace git snapshot", () => {
      const { checkout, emitted } = makeCheckoutSession();

      checkout.emitStatusUpdate("/repo", createGitSnapshot("/repo", "main"));

      expect(emitted).toEqual([
        {
          type: "checkout_status_update",
          payload: expect.objectContaining({ cwd: "/repo", currentBranch: "main" }),
        },
      ]);
    });

    it("does not emit the same checkout status twice", () => {
      const { checkout, emitted } = makeCheckoutSession();
      const snapshot = createGitSnapshot("/repo", "main");

      checkout.emitStatusUpdate("/repo", snapshot);
      checkout.emitStatusUpdate("/repo", snapshot);

      expect(emitted).toHaveLength(1);
    });
  });

  describe("switch branch", () => {
    it("checks out the branch, refreshes the diff and workspace, then confirms success", async () => {
      const { subscriber, refreshedCwds } = createFakeDiffSubscriber({
        cwd: "",
        files: [],
        error: null,
      });
      const { checkout, emitted, hostCalls, gitMutationCalls } = makeCheckoutSession({
        diff: subscriber,
      });

      await checkout.handleCheckoutSwitchBranchRequest({
        type: "checkout_switch_branch_request",
        cwd: "/repo",
        branch: "feature",
        requestId: "sw1",
      });

      expect(gitMutationCalls.checkoutExistingBranch).toEqual([
        { cwd: "/repo", branch: "feature" },
      ]);
      expect(refreshedCwds).toEqual(["/repo"]);
      expect(hostCalls.emitWorkspaceUpdateForCwd).toEqual(["/repo"]);
      expect(emitted).toEqual([
        {
          type: "checkout_switch_branch_response",
          payload: {
            cwd: "/repo",
            success: true,
            branch: "feature",
            source: "local",
            error: null,
            requestId: "sw1",
          },
        },
      ]);
    });

    it("emits an error response when the checkout fails", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        gitMutation: {
          checkoutExistingBranch: async () => {
            throw new Error("branch missing");
          },
        },
      });

      await checkout.handleCheckoutSwitchBranchRequest({
        type: "checkout_switch_branch_request",
        cwd: "/repo",
        branch: "ghost",
        requestId: "sw2",
      });

      expect(emitted).toEqual([
        {
          type: "checkout_switch_branch_response",
          payload: {
            cwd: "/repo",
            success: false,
            branch: "ghost",
            error: { code: "UNKNOWN", message: "branch missing" },
            requestId: "sw2",
          },
        },
      ]);
    });
  });

  describe("rename branch", () => {
    it("rejects an invalid slug without renaming", async () => {
      const { checkout, emitted, hostCalls } = makeCheckoutSession();

      await checkout.handleCheckoutRenameBranchRequest({
        type: "checkout.rename_branch.request",
        cwd: "/repo",
        branch: "bad branch!",
        requestId: "rn1",
      });

      expect(hostCalls.renameCurrentBranch).toEqual([]);
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        type: "checkout.rename_branch.response",
        payload: { cwd: "/repo", success: false, currentBranch: null, requestId: "rn1" },
      });
    });

    it("renames, refreshes git state, and confirms the new branch", async () => {
      const { subscriber, refreshedCwds } = createFakeDiffSubscriber({
        cwd: "",
        files: [],
        error: null,
      });
      const { checkout, emitted, hostCalls, gitMutationCalls } = makeCheckoutSession({
        diff: subscriber,
      });

      await checkout.handleCheckoutRenameBranchRequest({
        type: "checkout.rename_branch.request",
        cwd: "/repo",
        branch: "feature-renamed",
        requestId: "rn2",
      });

      expect(hostCalls.renameCurrentBranch).toEqual([{ cwd: "/repo", branch: "feature-renamed" }]);
      expect(gitMutationCalls.notifyGitMutation).toEqual([
        { cwd: "/repo", reason: "rename-branch", options: { invalidateForge: true } },
      ]);
      expect(refreshedCwds).toEqual(["/repo"]);
      expect(hostCalls.handleWorkspaceGitBranchSnapshot).toEqual([
        { cwd: "/repo", branchName: "feature-renamed" },
      ]);
      expect(hostCalls.emitWorkspaceUpdateForCwd).toEqual(["/repo"]);
      expect(emitted).toEqual([
        {
          type: "checkout.rename_branch.response",
          payload: {
            cwd: "/repo",
            success: true,
            currentBranch: "feature-renamed",
            error: null,
            requestId: "rn2",
          },
        },
      ]);
    });
  });

  describe("commit", () => {
    it("fails when no message is supplied and none can be generated", async () => {
      const { checkout, emitted, generatorCalls } = makeCheckoutSession();

      await checkout.handleCheckoutCommitRequest({
        type: "checkout_commit_request",
        cwd: "/repo",
        message: "",
        addAll: true,
        requestId: "c1",
      });

      expect(generatorCalls.generateCommitMessage).toEqual(["/repo"]);
      expect(emitted).toEqual([
        {
          type: "checkout_commit_response",
          payload: {
            cwd: "/repo",
            success: false,
            error: { code: "UNKNOWN", message: "Commit message is required" },
            requestId: "c1",
          },
        },
      ]);
    });
  });

  describe("merge preflight", () => {
    it("fails when the target is not a git repository", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: { getGitSnapshot: async (cwd) => createNoGitWorkspaceRuntimeSnapshot(cwd) },
      });

      await checkout.handleCheckoutMergeRequest({
        type: "checkout_merge_request",
        cwd: "/repo",
        baseRef: "main",
        requestId: "m1",
      });

      expect(emitted).toEqual([
        {
          type: "checkout_merge_response",
          payload: {
            cwd: "/repo",
            success: false,
            error: { code: "UNKNOWN", message: "Not a git repository: /repo" },
            requestId: "m1",
          },
        },
      ]);
    });

    it("fails a clean-required merge when the working tree is dirty", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          getGitSnapshot: async () => createGitSnapshot("/repo", "feature", { isDirty: true }),
        },
      });

      await checkout.handleCheckoutMergeRequest({
        type: "checkout_merge_request",
        cwd: "/repo",
        baseRef: "main",
        requireCleanTarget: true,
        requestId: "m2",
      });

      expect(emitted).toEqual([
        {
          type: "checkout_merge_response",
          payload: {
            cwd: "/repo",
            success: false,
            error: { code: "UNKNOWN", message: "Working directory has uncommitted changes." },
            requestId: "m2",
          },
        },
      ]);
    });
  });

  describe("pr merge", () => {
    it("fails when no pull request number can be determined", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: { getSnapshot: async (cwd) => createGitSnapshot(cwd, "feature") },
      });

      await checkout.handleCheckoutPrMergeRequest({
        type: "checkout_pr_merge_request",
        cwd: "/repo",
        mergeMethod: "merge",
        requestId: "pm1",
      });

      expect(emitted).toEqual([
        {
          type: "checkout_pr_merge_response",
          payload: {
            cwd: "/repo",
            success: false,
            error: {
              code: "UNKNOWN",
              message: "Unable to determine current change request number for merge",
            },
            requestId: "pm1",
          },
        },
      ]);
    });
  });

  describe("auto-merge routing", () => {
    function createGitLabPrSnapshot(
      cwd: string,
      mergeWhenPipelineSucceeds: boolean,
    ): WorkspaceGitRuntimeSnapshot {
      return {
        ...createGitSnapshot(cwd, "feature/gitlab-auto-merge"),
        forge: {
          featuresEnabled: true,
          error: null,
          pullRequest: {
            number: 14,
            url: "https://gitlab.example.com/g/r/-/merge_requests/14",
            title: "GitLab MR",
            state: "open",
            baseRefName: "main",
            headRefName: "feature/gitlab-auto-merge",
            isMerged: false,
            isDraft: false,
            mergeable: "UNKNOWN",
            checks: [],
            checksStatus: "pending",
            reviewDecision: null,
            forgeSpecific: {
              forge: "gitlab",
              detailedMergeStatus: "ci_still_running",
              hasConflicts: false,
              blockingDiscussionsResolved: true,
              approvalsRequired: 0,
              approvalsGiven: 0,
              pipelineStatus: "running",
              pipelineId: 306,
              pipelineUrl: "https://gitlab.example.com/g/r/-/pipelines/306",
              mergeWhenPipelineSucceeds,
            },
          },
        },
      };
    }

    it("routes GitLab set-auto-merge enable and disable through the resolved adapter", async () => {
      const githubCalls: string[] = [];
      const gitlabCalls: Array<{ operation: "enable" | "disable"; prNumber: number }> = [];
      const gitlabService: Partial<ForgeService> = {
        async enablePullRequestAutoMerge(input) {
          gitlabCalls.push({ operation: "enable", prNumber: input.prNumber });
          return { success: true };
        },
        async disablePullRequestAutoMerge(input) {
          gitlabCalls.push({ operation: "disable", prNumber: input.prNumber });
          return { success: true };
        },
      };
      const { checkout, emitted } = makeCheckoutSession({
        github: {
          async enablePullRequestAutoMerge() {
            githubCalls.push("enable");
            throw new Error("github adapter should not be reached for a gitlab cwd");
          },
          async disablePullRequestAutoMerge() {
            githubCalls.push("disable");
            throw new Error("github adapter should not be reached for a gitlab cwd");
          },
        },
        git: {
          getSnapshot: async (cwd) => createGitLabPrSnapshot(cwd, false),
          resolveForge: async () => ({
            forge: "gitlab",
            host: "gitlab.example.com",
            service: gitlabService as ForgeService,
          }),
        },
      });

      await checkout.handleCheckoutForgeSetAutoMergeRequest({
        type: "checkout.forge.set_auto_merge.request",
        cwd: "/repo",
        enabled: true,
        mergeMethod: "squash",
        requestId: "am-enable",
      });
      await checkout.handleCheckoutForgeSetAutoMergeRequest({
        type: "checkout.forge.set_auto_merge.request",
        cwd: "/repo",
        enabled: false,
        requestId: "am-disable",
      });

      expect(githubCalls).toEqual([]);
      expect(gitlabCalls).toEqual([
        { operation: "enable", prNumber: 14 },
        { operation: "disable", prNumber: 14 },
      ]);
      expect(emitted).toEqual([
        {
          type: "checkout.forge.set_auto_merge.response",
          payload: {
            cwd: "/repo",
            enabled: true,
            success: true,
            error: null,
            requestId: "am-enable",
          },
        },
        {
          type: "checkout.forge.set_auto_merge.response",
          payload: {
            cwd: "/repo",
            enabled: false,
            success: true,
            error: null,
            requestId: "am-disable",
          },
        },
      ]);
    });
  });

  describe("check details routing", () => {
    it("routes get-check-details through the resolved GitLab adapter", async () => {
      const githubCalls: number[] = [];
      const gitlabCalls: Array<{ cwd: string; checkRunId: number }> = [];
      const gitlabService: Partial<ForgeService> = {
        async getCheckDetails(input) {
          gitlabCalls.push({ cwd: input.cwd, checkRunId: input.checkRunId });
          return {
            checkRunId: input.checkRunId,
            name: "Pipeline (feat/x)",
            annotations: [],
            failedJobs: [],
            truncated: false,
            pipeline: {
              id: input.checkRunId,
              status: "success",
              rawStatus: "success",
              url: "https://gitlab.example.com/g/r/-/pipelines/306",
              ref: "feat/x",
              sha: "abc",
              stages: [
                {
                  name: "test",
                  status: "success",
                  jobs: [
                    {
                      id: 1,
                      name: "unit",
                      stage: "test",
                      status: "success",
                      rawStatus: "success",
                      url: null,
                      allowFailure: false,
                      durationSeconds: 4,
                    },
                  ],
                },
              ],
            },
          };
        },
      };
      const { checkout, emitted } = makeCheckoutSession({
        github: {
          async getCheckDetails(input) {
            githubCalls.push(input.checkRunId);
            throw new Error("github adapter should not be reached for a gitlab cwd");
          },
        },
        git: {
          resolveForge: async () => ({
            forge: "gitlab",
            host: "gitlab.example.com",
            service: gitlabService as ForgeService,
          }),
        },
      });

      await checkout.handleCheckoutForgeGetCheckDetailsRequest({
        type: "checkout.forge.get_check_details.request",
        cwd: "/repo",
        checkRunId: 306,
        requestId: "cd1",
      });

      expect(githubCalls).toEqual([]);
      expect(gitlabCalls).toEqual([{ cwd: "/repo", checkRunId: 306 }]);
      const response = emitted.find(isCheckDetailsResponse);
      expect(response).toMatchObject({
        payload: {
          success: true,
          details: { pipeline: { id: 306, stages: [{ name: "test" }] } },
        },
      });
    });
  });

  describe("timeline routing", () => {
    it("routes the timeline request through the resolved GitLab adapter", async () => {
      const gitlabCalls: Array<{ cwd: string; prNumber: number }> = [];
      const gitlabService: Partial<ForgeService> = {
        async isAuthenticated() {
          return true;
        },
        async getPullRequestTimeline(input) {
          gitlabCalls.push({ cwd: input.cwd, prNumber: input.prNumber });
          return {
            prNumber: input.prNumber,
            repoOwner: input.repoOwner,
            repoName: input.repoName,
            items: [
              {
                kind: "comment",
                id: "401",
                author: "reviewer-a",
                authorUrl: "https://gl/reviewer-a",
                avatarUrl: null,
                body: "Looks good",
                createdAt: 1710000000000,
                url: "https://gl/g/r/-/merge_requests/14#note_401",
              },
            ],
            truncated: false,
            error: null,
          };
        },
      };
      const { checkout, emitted } = makeCheckoutSession({
        github: {
          async isAuthenticated() {
            throw new Error("github adapter should not be reached for a gitlab cwd");
          },
          async getPullRequestTimeline() {
            throw new Error("github adapter should not be reached for a gitlab cwd");
          },
        },
        git: {
          resolveForge: async () => ({
            forge: "gitlab",
            host: "gitlab.example.com",
            service: gitlabService as ForgeService,
          }),
        },
      });

      await checkout.handlePullRequestTimelineRequest({
        type: "pull_request_timeline_request",
        cwd: "/repo",
        prNumber: 14,
        repoOwner: "g",
        repoName: "r",
        requestId: "tl1",
      });

      expect(gitlabCalls).toEqual([{ cwd: "/repo", prNumber: 14 }]);
      const response = emitted.find(isTimelineResponse);
      expect(response).toMatchObject({
        payload: {
          prNumber: 14,
          items: [{ id: "401", kind: "comment", author: "reviewer-a" }],
          githubFeaturesEnabled: true,
          error: null,
        },
      });
    });

    it("routes the timeline request through the resolved Gitea adapter", async () => {
      const giteaCalls: Array<{ cwd: string; prNumber: number }> = [];
      const giteaService: Partial<ForgeService> = {
        async isAuthenticated() {
          return true;
        },
        async getPullRequestTimeline(input) {
          giteaCalls.push({ cwd: input.cwd, prNumber: input.prNumber });
          return {
            prNumber: input.prNumber,
            repoOwner: input.repoOwner,
            repoName: input.repoName,
            items: [
              {
                kind: "review",
                id: "2001",
                author: "reviewer-a",
                authorUrl: "https://gitea.com/reviewer-a",
                avatarUrl: null,
                body: "Approved",
                createdAt: 1710000000000,
                url: "https://gitea.com/g/r/pulls/12#issuecomment-2001",
                reviewState: "approved",
              },
            ],
            truncated: false,
            error: null,
          };
        },
      };
      const { checkout, emitted } = makeCheckoutSession({
        github: {
          async isAuthenticated() {
            throw new Error("github adapter should not be reached for a gitea cwd");
          },
          async getPullRequestTimeline() {
            throw new Error("github adapter should not be reached for a gitea cwd");
          },
        },
        git: {
          resolveForge: async () => ({
            forge: "gitea",
            host: "gitea.com",
            service: giteaService as ForgeService,
          }),
        },
      });

      await checkout.handlePullRequestTimelineRequest({
        type: "pull_request_timeline_request",
        cwd: "/repo",
        prNumber: 12,
        repoOwner: "g",
        repoName: "r",
        requestId: "tl-gitea",
      });

      expect(giteaCalls).toEqual([{ cwd: "/repo", prNumber: 12 }]);
      const response = emitted.find(isTimelineResponse);
      expect(response).toMatchObject({
        payload: {
          prNumber: 12,
          items: [{ id: "2001", kind: "review", author: "reviewer-a" }],
          githubFeaturesEnabled: true,
          error: null,
        },
      });
    });

    it("derives the unauthenticated timeline error label from the forge brand for GitLab", async () => {
      const gitlabService: Partial<ForgeService> = {
        async isAuthenticated() {
          return false;
        },
        async getPullRequestTimeline() {
          throw new Error("timeline fetch should not run while unauthenticated");
        },
      };
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          resolveForge: async () => ({
            forge: "gitlab",
            host: "gitlab.example.com",
            service: gitlabService as ForgeService,
          }),
        },
      });

      await checkout.handlePullRequestTimelineRequest({
        type: "pull_request_timeline_request",
        cwd: "/repo",
        prNumber: 14,
        repoOwner: "g",
        repoName: "r",
        requestId: "tl2",
      });

      const unauthenticatedResponse = emitted.find(isTimelineResponse);
      expect(unauthenticatedResponse).toMatchObject({
        payload: {
          githubFeaturesEnabled: false,
          error: {
            kind: "unknown",
            message: "GitLab CLI is unavailable or not authenticated",
          },
        },
      });
      expect(unauthenticatedResponse?.payload).not.toHaveProperty("authState");
    });

    it("carries the precise authState when the auth probe throws a classified error", async () => {
      const githubService: Partial<ForgeService> = {
        async isAuthenticated() {
          throw new ForgeCliMissingError("gh not found");
        },
        async getPullRequestTimeline() {
          throw new Error("timeline fetch should not run while unauthenticated");
        },
      };
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          resolveForge: async () => ({
            forge: "github",
            host: "github.com",
            service: githubService as ForgeService,
          }),
        },
      });

      await checkout.handlePullRequestTimelineRequest({
        type: "pull_request_timeline_request",
        cwd: "/repo",
        prNumber: 14,
        repoOwner: "g",
        repoName: "r",
        requestId: "tl-cli-missing",
      });

      expect(emitted.find(isTimelineResponse)).toMatchObject({
        payload: {
          githubFeaturesEnabled: false,
          authState: "cli_missing",
        },
      });
    });

    it("keeps features enabled when the timeline fetch fails for non-auth reasons", async () => {
      const gitlabService: Partial<ForgeService> = {
        async isAuthenticated() {
          return true;
        },
        async getPullRequestTimeline() {
          throw new Error("glab timed out");
        },
      };
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          resolveForge: async () => ({
            forge: "gitlab",
            host: "gitlab.example.com",
            service: gitlabService as ForgeService,
          }),
        },
      });

      await checkout.handlePullRequestTimelineRequest({
        type: "pull_request_timeline_request",
        cwd: "/repo",
        prNumber: 14,
        repoOwner: "g",
        repoName: "r",
        requestId: "tl-error",
      });

      expect(emitted.find(isTimelineResponse)).toMatchObject({
        payload: {
          githubFeaturesEnabled: true,
          error: {
            kind: "unknown",
            message: "glab timed out",
          },
          authState: "error",
        },
      });
    });

    it("reports features disabled with the precise authState when the timeline fetch hits an auth error", async () => {
      const gitlabService: Partial<ForgeService> = {
        async isAuthenticated() {
          return true;
        },
        async getPullRequestTimeline() {
          throw new ForgeCliMissingError("glab not found");
        },
      };
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          resolveForge: async () => ({
            forge: "gitlab",
            host: "gitlab.example.com",
            service: gitlabService as ForgeService,
          }),
        },
      });

      await checkout.handlePullRequestTimelineRequest({
        type: "pull_request_timeline_request",
        cwd: "/repo",
        prNumber: 14,
        repoOwner: "g",
        repoName: "r",
        requestId: "tl-fetch-auth-error",
      });

      expect(emitted.find(isTimelineResponse)).toMatchObject({
        payload: {
          githubFeaturesEnabled: false,
          authState: "cli_missing",
        },
      });
    });
  });

  describe("stash list", () => {
    it("returns stash entries scoped to paseo stashes by default", async () => {
      const listStashesCalls: Array<{ cwd: string; paseoOnly: boolean | undefined }> = [];
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          listStashes: async (cwd, opts) => {
            listStashesCalls.push({ cwd, paseoOnly: opts?.paseoOnly });
            return [];
          },
        },
      });

      await checkout.handleStashListRequest({
        type: "stash_list_request",
        cwd: "/repo",
        requestId: "sl1",
      });

      expect(listStashesCalls).toEqual([{ cwd: "/repo", paseoOnly: true }]);
      expect(emitted).toEqual([
        {
          type: "stash_list_response",
          payload: { cwd: "/repo", entries: [], error: null, requestId: "sl1" },
        },
      ]);
    });
  });

  describe("pr status", () => {
    it("builds a pr status response from the git snapshot", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: { getSnapshot: async (cwd) => createGitSnapshot(cwd, "main") },
      });

      await checkout.handleCheckoutPrStatusRequest({
        type: "checkout_pr_status_request",
        cwd: "/repo",
        requestId: "ps1",
      });

      expect(emitted).toEqual([
        {
          type: "checkout_pr_status_response",
          payload: expect.objectContaining({ cwd: "/repo", requestId: "ps1" }),
        },
      ]);
    });

    it("reports non-auth status errors as errors instead of sign-in setup", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        git: {
          getSnapshot: async () => {
            throw new Error("glab returned invalid JSON");
          },
          resolveForge: async () => ({
            forge: "gitlab",
            host: "gitlab.example.com",
            service: {} as ForgeService,
          }),
        },
      });

      await checkout.handleCheckoutPrStatusRequest({
        type: "checkout_pr_status_request",
        cwd: "/repo",
        requestId: "ps-error",
      });

      expect(emitted).toEqual([
        {
          type: "checkout_pr_status_response",
          payload: expect.objectContaining({
            cwd: "/repo",
            status: null,
            githubFeaturesEnabled: true,
            authState: "error",
            forge: "gitlab",
            requestId: "ps-error",
            error: expect.objectContaining({ message: "glab returned invalid JSON" }),
          }),
        },
      ]);
    });

    it("resolves the forge once when reporting a non-auth status error", async () => {
      let resolveForgeCalls = 0;
      const resolveForge: WorkspaceGitService["resolveForge"] = async () => {
        resolveForgeCalls += 1;
        return { forge: "gitlab", host: "gitlab.example.com", service: {} as ForgeService };
      };
      const { checkout } = makeCheckoutSession({
        git: {
          getSnapshot: async () => {
            throw new Error("glab returned invalid JSON");
          },
          resolveForge,
        },
      });

      await checkout.handleCheckoutPrStatusRequest({
        type: "checkout_pr_status_request",
        cwd: "/repo",
        requestId: "ps-error-2",
      });

      expect(resolveForgeCalls).toBe(1);
    });
  });

  describe("github search", () => {
    it("returns search results and the github-features flag", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        github: {
          searchIssuesAndPrs: async () => ({
            items: [],
            featuresEnabled: false,
            authState: "unauthenticated",
            githubFeaturesEnabled: false,
          }),
        },
      });

      await checkout.handleForgeSearchRequest({
        type: "github_search_request",
        cwd: "/repo",
        query: "fix",
        requestId: "gs1",
      });

      expect(emitted).toEqual([
        {
          type: "github_search_response",
          payload: {
            items: [],
            featuresEnabled: false,
            authState: "unauthenticated",
            githubFeaturesEnabled: false,
            error: null,
            requestId: "gs1",
          },
        },
      ]);
    });

    it("converts neutral change-request items for the legacy github search response", async () => {
      const { checkout, emitted } = makeCheckoutSession({
        github: {
          searchIssuesAndPrs: async () => ({
            items: [
              {
                kind: "change_request",
                number: 17,
                title: "Fix search",
                url: "https://github.com/acme/repo/pull/17",
                state: "open",
                body: null,
                labels: ["bug"],
                baseRefName: "main",
                headRefName: "fix-search",
                updatedAt: "2026-06-28T10:00:00.000Z",
              },
              {
                kind: "issue",
                number: 22,
                title: "Track search",
                url: "https://github.com/acme/repo/issues/22",
                state: "open",
                body: null,
                labels: ["triage"],
                baseRefName: null,
                headRefName: null,
                updatedAt: "2026-06-28T11:00:00.000Z",
              },
            ],
            featuresEnabled: true,
            authState: "authenticated",
            githubFeaturesEnabled: true,
          }),
        },
      });

      await checkout.handleForgeSearchRequest({
        type: "github_search_request",
        cwd: "/repo",
        query: "fix",
        requestId: "gs-legacy-items",
      });

      expect(emitted).toEqual([
        {
          type: "github_search_response",
          payload: {
            items: [
              {
                kind: "pr",
                forge: "github",
                number: 17,
                title: "Fix search",
                url: "https://github.com/acme/repo/pull/17",
                state: "open",
                body: null,
                labels: ["bug"],
                baseRefName: "main",
                headRefName: "fix-search",
                updatedAt: "2026-06-28T10:00:00.000Z",
              },
              {
                kind: "issue",
                forge: "github",
                number: 22,
                title: "Track search",
                url: "https://github.com/acme/repo/issues/22",
                state: "open",
                body: null,
                labels: ["triage"],
                baseRefName: null,
                headRefName: null,
                updatedAt: "2026-06-28T11:00:00.000Z",
              },
            ],
            featuresEnabled: true,
            authState: "authenticated",
            githubFeaturesEnabled: true,
            error: null,
            requestId: "gs-legacy-items",
          },
        },
      ]);
    });

    it("routes search through the resolved GitLab service without running gh", async () => {
      let githubCalled = false;
      const gitlabSearches: unknown[] = [];
      const { checkout, emitted } = makeCheckoutSession({
        github: {
          searchIssuesAndPrs: async () => {
            githubCalled = true;
            return {
              items: [],
              featuresEnabled: true,
              authState: "authenticated",
              githubFeaturesEnabled: true,
            };
          },
        },
        git: {
          resolveForge: async () => ({
            forge: "gitlab",
            host: "gitlab.com",
            service: {
              searchIssuesAndPrs: async (input) => {
                gitlabSearches.push(input);
                return {
                  items: [
                    {
                      kind: "change_request",
                      number: 17,
                      title: "GitLab result",
                      url: "https://gitlab.com/acme/repo/-/merge_requests/17",
                      state: "opened",
                      body: null,
                      labels: [],
                      baseRefName: "main",
                      headRefName: "feature",
                      updatedAt: "2026-06-28T10:00:00.000Z",
                    },
                  ],
                  featuresEnabled: true,
                  authState: "authenticated",
                  githubFeaturesEnabled: true,
                };
              },
            } as never,
          }),
        },
      });

      await checkout.handleForgeSearchRequest({
        type: "forge.search.request",
        cwd: "/repo",
        query: "fix",
        requestId: "gs2",
      });

      expect(githubCalled).toBe(false);
      expect(gitlabSearches).toEqual([
        {
          cwd: "/repo",
          query: "fix",
          limit: undefined,
          kinds: undefined,
        },
      ]);
      expect(emitted).toEqual([
        {
          type: "forge.search.response",
          payload: {
            items: [
              {
                kind: "change_request",
                forge: "gitlab",
                number: 17,
                title: "GitLab result",
                url: "https://gitlab.com/acme/repo/-/merge_requests/17",
                state: "opened",
                body: null,
                labels: [],
                baseRefName: "main",
                headRefName: "feature",
                updatedAt: "2026-06-28T10:00:00.000Z",
              },
            ],
            authState: "authenticated",
            error: null,
            requestId: "gs2",
          },
        },
      ]);
    });
  });
});

it("creates a PR from a restored exact base using the host metadata and a forge branch name", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-restored-pr-")));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const paseoHome = join(root, "home");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  try {
    git(root, "init", "-b", "main", repo);
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "commit", "--allow-empty", "-m", "base");
    git(root, "init", "--bare", remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-u", "origin", "main");
    const baseRef = "refs/remotes/origin/main";
    const created = await createWorktree({
      cwd: repo,
      paseoHome,
      worktreeSlug: "restored-pr",
      source: { kind: "branch-off", baseBranch: baseRef, branchName: "restored-pr" },
    });
    writeFileSync(join(created.worktreePath, "feature.txt"), "feature\n");
    git(created.worktreePath, "add", ".");
    git(created.worktreePath, "commit", "-m", "feature");
    await deletePaseoWorktree({
      cwd: repo,
      paseoHome,
      worktreePath: created.worktreePath,
      projectConfigStore: createTestProjectConfigStore(),
    });
    const restored = await createWorktree({
      cwd: repo,
      paseoHome,
      worktreeSlug: "restored-pr",
      source: { kind: "restore", branchName: created.branchName, baseRef },
    });
    const requests: Array<Parameters<ForgeService["createPullRequest"]>[0]> = [];
    const service: ForgeService = {
      ...createGitHubService(),
      createPullRequest: async (input) => {
        requests.push(input);
        return { url: "https://example.com/pull/1", number: 1 };
      },
    };
    const { checkout, emitted } = makeCheckoutSession({
      paseoHome,
      git: { resolveForge: async () => ({ forge: "github", host: "github.com", service }) },
    });
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: restored.worktreePath,
      baseRef: "refs/heads/main",
      title: "Feature",
      body: "Description",
      requestId: "wrong-base",
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "checkout_pr_create_response",
      payload: { error: { message: expect.stringContaining("Base ref mismatch") } },
    });
    expect(requests).toHaveLength(0);
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: restored.worktreePath,
      baseRef: "main",
      title: "Feature",
      body: "Description",
      draft: true,
      requestId: "right-base",
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "checkout_pr_create_response",
      payload: { error: null, number: 1 },
    });
    expect(requests).toEqual([
      {
        cwd: restored.worktreePath,
        base: "main",
        head: created.branchName,
        title: "Feature",
        body: "Description",
        draft: true,
      },
    ]);
    expect(git(remote, "rev-parse", `refs/heads/${created.branchName}`)).toBe(
      git(restored.worktreePath, "rev-parse", "HEAD"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("pins the resolved Gitea SSH host before the approved push", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-gitea-preview-")));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  try {
    git(root, "init", "-b", "main", repo);
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "commit", "--allow-empty", "-m", "base");
    git(root, "init", "--bare", remote);
    const repositoryUrl = "git@work-alias:team/project.git";
    git(repo, "remote", "add", "origin", repositoryUrl);
    git(repo, "remote", "set-url", "--push", "origin", remote);
    git(repo, "push", "origin", "main");
    git(repo, "switch", "-c", "feature");
    git(repo, "commit", "--allow-empty", "-m", "feature");

    const requests: Array<Parameters<ForgeService["createPullRequest"]>[0]> = [];
    const service: ForgeService = {
      ...createGitHubService(),
      resolvePullRequestCreateTarget: undefined,
      createPullRequest: async (input) => {
        requests.push(input);
        return { url: "https://forge.example/team/project/pulls/1", number: 1 };
      },
    };
    let host = "forge.example";
    const { checkout, emitted } = makeCheckoutSession({
      git: { resolveForge: async () => ({ forge: "gitea", host, service }) },
      gitMetadataGenerator: {
        generatePullRequestText: async () => ({ title: "Feature", body: "", draft: false }),
      },
    });
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: repo,
      baseRef: "main",
      previewOnly: true,
      requestId: "preview",
    });
    const preview = emitted.at(-1) as Extract<
      SessionOutboundMessage,
      { type: "checkout_pr_create_response" }
    >;
    expect(preview.payload).toMatchObject({ error: null, proposal: { title: "Feature" } });
    host = "different.example";
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: repo,
      proposalId: preview.payload.proposal?.id,
      requestId: "approve",
    });
    expect(emitted.at(-1)).toMatchObject({ payload: { error: null, number: 1 } });
    expect(requests).toEqual([
      expect.objectContaining({ repositoryUrl, repositoryApiHost: "forge.example" }),
    ]);
    expect(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature")).toBe(
      git(repo, "rev-parse", "HEAD"),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("previews related issues and creates only explicitly approved issue links", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-pr-preview-")));
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  const paseoHome = join(root, "home");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  try {
    git(root, "init", "-b", "main", repo);
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "commit", "--allow-empty", "-m", "base");
    git(root, "init", "--bare", remote);
    git(repo, "remote", "add", "origin", remote);
    git(repo, "push", "-u", "origin", "main");
    const created = await createWorktree({
      cwd: repo,
      paseoHome,
      worktreeSlug: "preview-pr",
      source: {
        kind: "branch-off",
        baseBranch: "refs/remotes/origin/main",
        branchName: "preview-pr",
      },
    });
    writeFileSync(join(created.worktreePath, "feature.txt"), "feature\n");
    git(created.worktreePath, "add", "feature.txt");
    git(created.worktreePath, "commit", "-m", "feature");
    const repositoryUrl = "https://github.com/fork-owner/repo.git";
    git(repo, "remote", "set-url", "--push", "origin", remote);
    git(repo, "remote", "set-url", "origin", repositoryUrl);
    const requests: Array<Parameters<ForgeService["createPullRequest"]>[0]> = [];
    const searches: Array<Parameters<ForgeService["listIssues"]>[0]> = [];
    let issueOpen = true;
    let generatedBody = "Retries transient failures.";
    let duringGeneration = () => {};
    let defaultRepository = "upstream-owner/repo";
    const service: ForgeService = {
      ...createGitHubService(),
      resolvePullRequestCreateTarget: async ({ repositoryUrl: origin, apiHost, head }) => {
        expect(origin).toBe(repositoryUrl);
        expect(apiHost).toBe("github.com");
        return { repository: defaultRepository, head: `fork-owner:${head}` };
      },
      listIssues: async (input) => {
        searches.push(input);
        return [
          {
            number: 7,
            title: "Retry failure",
            url: "https://example.com/issues/7",
            state: issueOpen ? "open" : "closed",
            body: null,
            labels: [],
            updatedAt: "2026-10-23T00:00:00Z",
          },
          {
            number: 8,
            title: "Old retry failure",
            url: "https://example.com/issues/8",
            state: "closed",
            body: null,
            labels: [],
            updatedAt: "2026-10-23T00:00:00Z",
          },
        ];
      },
      createPullRequest: async (input) => {
        requests.push(input);
        return { url: "https://example.com/pull/1", number: 1 };
      },
    };
    const { checkout, emitted } = makeCheckoutSession({
      paseoHome,
      git: { resolveForge: async () => ({ forge: "github", host: "github.com", service }) },
      gitMetadataGenerator: {
        generatePullRequestText: async () => {
          duringGeneration();
          return {
            title: "Fix retry failure",
            body: generatedBody,
            draft: true,
            issueSearchQuery: "retry failure",
          };
        },
      },
    });
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      requestId: "legacy-create",
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "checkout_pr_create_response",
      payload: { error: { message: "Project PR instructions require a preview before creation" } },
    });
    expect(requests).toEqual([]);
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      previewOnly: true,
      requestId: "preview",
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "checkout_pr_create_response",
      payload: {
        error: null,
        url: null,
        proposal: {
          title: "Fix retry failure",
          draft: true,
          issues: [{ number: 7, title: "Retry failure" }],
        },
      },
    });
    expect(requests).toEqual([]);
    const previewResponse = emitted.at(-1) as Extract<
      SessionOutboundMessage,
      { type: "checkout_pr_create_response" }
    >;
    const proposalId = previewResponse.payload.proposal?.id ?? "";
    defaultRepository = "another-owner/repo";
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      proposalId,
      issueLinks: [{ number: 8, relation: "close" }],
      requestId: "unapproved",
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "checkout_pr_create_response",
      payload: { error: { message: "Issue links must be selected from the PR preview" } },
    });
    expect(requests).toEqual([]);
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      proposalId,
      issueLinks: [{ number: 7, relation: "close" }],
      requestId: "approved",
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "checkout_pr_create_response",
      payload: { error: null, number: 1 },
    });
    expect(searches).toHaveLength(1);
    expect(requests).toEqual([
      {
        cwd: created.worktreePath,
        base: "main",
        head: created.branchName,
        title: "Fix retry failure",
        body: "Retries transient failures.\n\nCloses https://example.com/issues/7",
        draft: true,
        repositoryUrl,
        repositoryApiHost: "github.com",
        approvedTarget: {
          repository: "upstream-owner/repo",
          head: `fork-owner:${created.branchName}`,
        },
      },
    ]);
    expect(git(root, "--git-dir", remote, "rev-parse", `refs/heads/${created.branchName}`)).toBe(
      git(created.worktreePath, "rev-parse", "HEAD"),
    );

    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      previewOnly: true,
      requestId: "preview-before-close",
    });
    const freshProposal = (
      emitted.at(-1) as Extract<SessionOutboundMessage, { type: "checkout_pr_create_response" }>
    ).payload.proposal;
    issueOpen = false;
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      proposalId: freshProposal?.id,
      issueLinks: [{ number: 7, relation: "close" }],
      requestId: "issue-closed",
    });
    expect(emitted.at(-1)).toMatchObject({
      payload: { error: null, number: 1 },
    });
    // A closed or lower-ranked issue is still the same approved identity.
    expect(requests).toHaveLength(2);
    expect(git(created.worktreePath, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe(
      `origin/${created.branchName}`,
    );
    for (const directive of [
      "Closing #7",
      "Fixing #7",
      "Implements #7",
      "Resolving issue #7",
      "Implemented group/subgroup/project#7",
      "Implementing https://gitlab.example/project/-/issues/7",
      "Fixes https://github.com/owner/repo/issues/7",
      "Closes https://gitlab.example/groups/team/-/work_items/7",
      "Closed PROJ-7",
    ]) {
      generatedBody = directive;
      await checkout.handleCheckoutPrCreateRequest({
        type: "checkout_pr_create_request",
        cwd: created.worktreePath,
        previewOnly: true,
        requestId: "gitlab-directive",
      });
      expect(emitted.at(-1)).toMatchObject({
        payload: { error: { message: expect.stringContaining("issue-closing directives") } },
      });
    }
    expect(requests).toHaveLength(2);
    generatedBody = "Closes\n#7";
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      previewOnly: true,
      requestId: "unsafe-body",
    });
    expect(emitted.at(-1)).toMatchObject({
      payload: {
        error: { message: expect.stringContaining("issue-closing directives") },
      },
    });
    for (const description of [
      "Fixes UTF-8 rendering with emoji.",
      "Implements ISO-8601 dates.",
      "Change the background to #123456 and #0f172a.",
      "Fixes https://paseo.sh/docs/setup to use the current installation command.",
    ]) {
      generatedBody = description;
      await checkout.handleCheckoutPrCreateRequest({
        type: "checkout_pr_create_request",
        cwd: created.worktreePath,
        previewOnly: true,
        requestId: "color-literals",
      });
      expect(emitted.at(-1)).toMatchObject({
        payload: { error: null, proposal: { body: generatedBody } },
      });
    }
    generatedBody = "Retries transient failures.";
    duringGeneration = () => {
      git(created.worktreePath, "commit", "--allow-empty", "-m", "concurrent change");
    };
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      previewOnly: true,
      requestId: "generation-race",
    });
    expect(emitted.at(-1)).toMatchObject({
      payload: {
        error: { message: "Branch or base changed during PR generation; preview the PR again" },
      },
    });
    duringGeneration = () => {};

    issueOpen = true;
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      previewOnly: true,
      requestId: "preview-before-commit",
    });
    const staleProposal = (
      emitted.at(-1) as Extract<SessionOutboundMessage, { type: "checkout_pr_create_response" }>
    ).payload.proposal;
    git(created.worktreePath, "commit", "--allow-empty", "-m", "new change");
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      proposalId: staleProposal?.id,
      requestId: "branch-changed",
    });
    expect(emitted.at(-1)).toMatchObject({
      payload: { error: { message: "Branch changed since the PR preview; preview the PR again" } },
    });
    expect(requests).toHaveLength(2);
    git(repo, "checkout", "--detach");
    const otherRemote = join(root, "other.git");
    git(root, "init", "--bare", otherRemote);
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      previewOnly: true,
      requestId: "before-pushurl-change",
    });
    const destinationProposal = (
      emitted.at(-1) as Extract<SessionOutboundMessage, { type: "checkout_pr_create_response" }>
    ).payload.proposal;
    git(repo, "config", "remote.origin.pushurl", otherRemote);
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: created.worktreePath,
      proposalId: destinationProposal?.id,
      requestId: "pushurl-changed",
    });
    expect(emitted.at(-1)).toMatchObject({
      payload: { error: { message: "Branch changed since the PR preview; preview the PR again" } },
    });
    expect(requests).toHaveLength(2);
    git(repo, "remote", "set-url", "origin", remote);
    git(repo, "config", "--unset", "remote.origin.pushurl");
    git(repo, "branch", "-D", "main");
    const receivePack = join(root, "receive-pack");
    const marker = join(root, "receive-pack-invoked");
    writeFileSync(
      receivePack,
      `#!/bin/sh\nprintf invoked > "${marker}"\nexec git-receive-pack "$@"\n`,
    );
    chmodSync(receivePack, 0o755);
    git(repo, "config", "remote.origin.receivepack", receivePack);
    const approved = await capturePrCheckoutState(created.worktreePath, "main", { paseoHome });
    expect(approved.baseSha).toBe(git(repo, "rev-parse", "origin/main"));
    expect(approved.pushUrls).toEqual([remote]);
    // Simulate a destination change after approval validation but before push.
    git(repo, "config", "remote.origin.pushurl", otherRemote);
    git(created.worktreePath, "commit", "--allow-empty", "-m", "after approval");
    git(repo, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    git(repo, "update-ref", "-d", `refs/remotes/origin/${created.branchName}`);
    const hook = join(repo, ".git", "hooks", "pre-push");
    writeFileSync(hook, `#!/bin/sh\ngit remote set-url origin "${otherRemote}"\n`);
    chmodSync(hook, 0o755);
    await createPullRequest(
      created.worktreePath,
      {
        title: "Approved change",
        body: "Approved only",
        head: approved.head,
        base: approved.base,
        approvedHeadSha: approved.headSha,
        approvedPushUrls: approved.pushUrls,
        approvedRepositoryUrl: approved.origin,
        approvedOriginConfig: approved.originConfig,
      },
      service,
      { paseoHome },
    );
    expect(git(root, "--git-dir", remote, "rev-parse", `refs/heads/${created.branchName}`)).toBe(
      approved.headSha,
    );
    expect(git(created.worktreePath, "rev-parse", "HEAD")).not.toBe(approved.headSha);
    expect(git(created.worktreePath, "config", `branch.${created.branchName}.remote`)).toBe(
      "origin",
    );
    expect(git(created.worktreePath, "config", `branch.${created.branchName}.merge`)).toBe(
      `refs/heads/${created.branchName}`,
    );
    expect(requests).toHaveLength(3);
    expect(requests.at(-1)?.repositoryUrl).toBe(remote);
    expect(git(repo, "remote", "get-url", "origin")).toBe(otherRemote);
    expect(readFileSync(marker, "utf8")).toBe("invoked");
    expect(() =>
      git(root, "--git-dir", otherRemote, "rev-parse", `refs/heads/${created.branchName}`),
    ).toThrow();
    mkdirSync(join(root, "nested", "nested"), { recursive: true });
    const expandedRemote = join(root, "nested", "remote.git");
    const doubleExpandedRemote = join(root, "nested", "nested", "remote.git");
    git(root, "init", "--bare", expandedRemote);
    git(root, "init", "--bare", doubleExpandedRemote);
    git(repo, "remote", "set-url", "origin", remote);
    git(repo, "config", "remote.origin.pushurl", remote);
    git(repo, "config", `url.${root}/nested/.insteadOf`, `${root}/`);
    git(repo, "config", `url.${root}/nested/.pushInsteadOf`, `${root}/`);
    const rewritten = await capturePrCheckoutState(created.worktreePath, "main", { paseoHome });
    expect(rewritten.pushUrls).toEqual([expandedRemote]);
    await createPullRequest(
      created.worktreePath,
      {
        title: "One expansion",
        head: rewritten.head,
        base: rewritten.base,
        approvedHeadSha: rewritten.headSha,
        approvedPushUrls: rewritten.pushUrls,
        approvedOriginConfig: rewritten.originConfig,
        approvedRepositoryUrl: rewritten.origin,
      },
      service,
      { paseoHome },
    );
    expect(
      git(root, "--git-dir", expandedRemote, "rev-parse", `refs/heads/${created.branchName}`),
    ).toBe(rewritten.headSha);
    expect(() =>
      git(root, "--git-dir", doubleExpandedRemote, "rev-parse", `refs/heads/${created.branchName}`),
    ).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("blocks branch switch, rename, commit, and stash mutations on non-git managed directories inside an enclosing git repo", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-checkout-managed-escape-")));
  const logger = pino({ level: "silent" });
  const paseoHome = join(root, ".dev", "paseo-home");
  const managedDir = join(paseoHome, "workspaces", "wks_1111111111111111");
  mkdirSync(managedDir, { recursive: true });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Paseo Test");
  writeFileSync(join(root, "README.md"), "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-m", "init");
  git(root, "branch", "feature");
  writeFileSync(join(managedDir, "notes.txt"), "untracked inside managed\n");

  const workspaceGitService = new WorkspaceGitServiceImpl({ logger, paseoHome });
  const emitted: SessionOutboundMessage[] = [];
  try {
    const gitMutation = createGitMutationService({
      workspaceGitService,
      logger,
    });
    const checkout = new CheckoutSession({
      host: {
        emit: (msg) => emitted.push(msg),
        emitWorkspaceUpdateForCwd: async () => {},
        handleWorkspaceGitBranchSnapshot: () => {},
        renameCurrentBranch: (cwd, branch) => renameCurrentBranch(cwd, branch, { paseoHome }),
        isWorkspaceObserved: () => true,
        noteWorkspaceDemand: () => {},
        retainWorkspaceDemand: () => () => {},
      },
      gitMutation,
      workspaceGitService,
      github: createGitHubService(),
      checkoutDiffManager: createFakeDiffSubscriber({ cwd: "", files: [], error: null }).subscriber,
      gitMetadataGenerator: {
        generateCommitMessage: async () => "",
        generatePullRequestText: async () => ({ title: "", body: "" }),
      },
      paseoHome,
      worktreesRoot: undefined,
      logger,
    });

    await checkout.handleCheckoutSwitchBranchRequest({
      type: "checkout_switch_branch_request",
      cwd: managedDir,
      branch: "feature",
      requestId: "sw-managed",
    });
    await checkout.handleCheckoutRenameBranchRequest({
      type: "checkout.rename_branch.request",
      cwd: managedDir,
      branch: "renamed-outer",
      requestId: "rn-managed",
    });
    await checkout.handleCheckoutCommitRequest({
      type: "checkout_commit_request",
      cwd: managedDir,
      message: "Should not commit to outer repo",
      requestId: "cm-managed",
    });
    await checkout.handleStashSaveRequest({
      type: "stash_save_request",
      cwd: managedDir,
      requestId: "st-managed",
    });

    expect(git(root, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(root, "log", "-n", "1", "--format=%s")).toBe("init");
    expect(git(root, "stash", "list")).toBe("");
    expect(
      emitted.map((m) =>
        m.type === "checkout_switch_branch_response" ||
        m.type === "checkout.rename_branch.response" ||
        m.type === "checkout_commit_response" ||
        m.type === "stash_save_response"
          ? m.payload.success
          : null,
      ),
    ).toEqual([false, false, false, false]);
    await checkout.handleCheckoutPrCreateRequest({
      type: "checkout_pr_create_request",
      cwd: managedDir,
      previewOnly: true,
      requestId: "pr-preview-managed",
    });
    expect(emitted.at(-1)).toMatchObject({
      type: "checkout_pr_create_response",
      payload: { url: null, number: null, error: { code: "NOT_GIT_REPO" } },
    });
  } finally {
    workspaceGitService.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("checkout_status_request vs checkout_pr_status_request forge hydration", () => {
  it("checkout_status_request skips forge CLI calls while still populating sync-derived forgeWeb, and checkout_pr_status_request hydrates forge", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-checkout-status-forge-")));
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();
    git(root, "init", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Paseo Test");
    git(root, "remote", "add", "origin", "https://github.com/acme/repo.git");
    writeFileSync(join(root, "README.md"), "hello\n");
    git(root, "add", "-A");
    git(root, "commit", "-m", "init");

    let forgeCalls = 0;
    let referenceRepoCalls = 0;
    const logger = pino({ level: "silent" });
    const fakeGithub = {
      ...createGitHubService(),
      isAuthenticated: async () => true,
      invalidate: () => {},
      getReferenceRepository: async () => {
        referenceRepoCalls += 1;
        return null;
      },
    };
    const workspaceGitService = new WorkspaceGitServiceImpl({
      logger,
      paseoHome: join(root, ".paseo"),
      deps: {
        forgeOverrides: { github: fakeGithub },
        getPullRequestStatus: async () => {
          forgeCalls += 1;
          return {
            status: {
              number: 42,
              url: "https://github.com/acme/repo/pull/42",
              title: "Test PR",
              state: "open",
              baseRefName: "main",
              headRefName: "main",
              isMerged: false,
            },
            authState: "authenticated",
            featuresEnabled: true,
            githubFeaturesEnabled: true,
          };
        },
      },
    });
    const emitted: SessionOutboundMessage[] = [];
    try {
      const checkout = new CheckoutSession({
        host: {
          emit: (msg) => emitted.push(msg),
          emitWorkspaceUpdateForCwd: async () => {},
          handleWorkspaceGitBranchSnapshot: () => {},
          renameCurrentBranch: async () => ({ previousBranch: null, currentBranch: "main" }),
          isWorkspaceObserved: () => true,
          noteWorkspaceDemand: () => {},
          retainWorkspaceDemand: () => () => {},
        },
        gitMutation: createGitMutationService({ workspaceGitService, logger }),
        workspaceGitService,
        github: fakeGithub,
        checkoutDiffManager: createFakeDiffSubscriber({ cwd: "", files: [], error: null })
          .subscriber,
        gitMetadataGenerator: {
          generateCommitMessage: async () => "",
          generatePullRequestText: async () => ({ title: "", body: "" }),
        },
        paseoHome: join(root, ".paseo"),
        worktreesRoot: undefined,
        logger,
      });

      await checkout.handleStatusRequest({
        type: "checkout_status_request",
        cwd: root,
        requestId: "status-1",
      });

      expect(forgeCalls).toBe(0);
      expect(referenceRepoCalls).toBe(0);
      const statusResponse = emitted.find((m) => m.type === "checkout_status_response");
      expect(statusResponse).toMatchObject({
        type: "checkout_status_response",
        payload: {
          cwd: root,
          isGit: true,
          remoteUrl: "https://github.com/acme/repo.git",
          forgeWeb: { host: "github.com" },
          requestId: "status-1",
        },
      });

      await checkout.handleCheckoutPrStatusRequest({
        type: "checkout_pr_status_request",
        cwd: root,
        requestId: "pr-1",
      });

      expect(forgeCalls).toBe(1);
      const prResponse = emitted.find((m) => m.type === "checkout_pr_status_response");
      expect(prResponse).toMatchObject({
        type: "checkout_pr_status_response",
        payload: {
          cwd: root,
          status: {
            number: 42,
            url: "https://github.com/acme/repo/pull/42",
          },
          requestId: "pr-1",
        },
      });
    } finally {
      await workspaceGitService.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
