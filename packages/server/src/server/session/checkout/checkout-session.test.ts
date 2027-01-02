import { SessionDelivery } from "../owned-subscriptions/index.js";
import { execFileSync } from "node:child_process";
import {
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
import {
  buildCheckoutPrStatusPayloadFromSnapshot,
  buildCheckoutStatusPayloadFromSnapshot,
} from "../../checkout/status-projection.js";
import type { GitMetadataGenerator } from "./git-metadata-generator.js";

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
      return { title: "", body: "" };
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
    function createRichSnapshot(
      cwd = "/repo",
      overrides?: {
        git?: Partial<WorkspaceGitRuntimeSnapshot["git"]>;
        forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]>;
        forgeWeb?: WorkspaceGitRuntimeSnapshot["forgeWeb"];
        fetchState?: WorkspaceGitRuntimeSnapshot["fetchState"];
      },
    ): WorkspaceGitRuntimeSnapshot {
      return {
        cwd,
        git: {
          isGit: true,
          repoRoot: cwd,
          mainRepoRoot: "/main-repo",
          currentBranch: "feat/status-dedup",
          headSha: "1111111111111111111111111111111111111111",
          remoteUrl: "https://github.com/acme/paseo.git",
          isPaseoOwnedWorktree: true,
          isDirty: false,
          conflictedCount: 0,
          baseRef: "origin/main",
          baseRefExact: "refs/remotes/origin/main",
          comparisonBaseRef: "refs/remotes/origin/main",
          defaultBaseRef: "refs/remotes/origin/main",
          baseRefBranch: { branch: "main", remote: "origin", isCurrent: false },
          aheadBehind: { ahead: 2, behind: 1 },
          upstreamRef: "refs/remotes/origin/feat/status-dedup",
          aheadOfOrigin: 2,
          behindOfOrigin: 0,
          upstreamState: "tracked",
          hasRemote: true,
          pullRemote: "origin",
          pushRemote: "origin",
          firstPushRemote: "origin",
          diffStat: { additions: 10, deletions: 3 },
          ...overrides?.git,
        },
        forge: {
          featuresEnabled: true,
          authState: "authenticated",
          forge: "github",
          pullRequest: {
            number: 42,
            repoOwner: "acme",
            repoName: "paseo",
            projectPath: "acme/paseo",
            url: "https://github.com/acme/paseo/pull/42",
            title: "Optimize status updates",
            state: "OPEN",
            baseRefName: "main",
            headRefName: "feat/status-dedup",
            headSha: "1111111111111111111111111111111111111111",
            isMerged: false,
            isDraft: false,
            mergeable: "MERGEABLE",
            checks: [
              {
                name: "unit-tests",
                status: "success",
                url: "https://github.com/acme/paseo/runs/1001",
                workflow: "CI",
                duration: "1m 12s",
                checkRunId: 1001,
                workflowRunId: 2001,
                traits: ["required"],
              },
            ],
            checksStatus: "success",
            reviewDecision: "approved",
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: {
                enabledAt: "2026-01-01T00:00:00Z",
                mergeMethod: "SQUASH",
                enabledBy: "alice",
              },
              viewerCanEnableAutoMerge: true,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: true,
              viewerCanUpdateBranch: false,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: false,
                squashMergeAllowed: true,
                rebaseMergeAllowed: false,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
          error: null,
          ...overrides?.forge,
        },
        forgeWeb:
          overrides && "forgeWeb" in overrides
            ? overrides.forgeWeb
            : { host: "github.com", referenceRepository: "acme/paseo" },
        fetchState:
          overrides && "fetchState" in overrides
            ? overrides.fetchState
            : {
                status: "idle",
                lastFetchedAt: "2026-01-01T00:00:00.000Z",
                lastError: null,
              },
      };
    }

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

    it("does not emit the same checkout status twice for identical snapshot reference", () => {
      const { checkout, emitted } = makeCheckoutSession();
      const snapshot = createRichSnapshot("/repo");

      checkout.emitStatusUpdate("/repo", snapshot);
      checkout.emitStatusUpdate("/repo", snapshot);

      expect(emitted).toHaveLength(1);
    });

    it("suppresses structurally equal new snapshot objects and normalized-equivalent fields", () => {
      const { checkout, emitted } = makeCheckoutSession();
      const first = createRichSnapshot("/repo");
      const second = createRichSnapshot("/repo");

      checkout.emitStatusUpdate("/repo", first);
      checkout.emitStatusUpdate("/repo", second);
      expect(emitted).toHaveLength(1);

      // Non-projected snapshot fields (cwd, headSha suffix beyond 7 chars, diffStat, pullRequest.headSha)
      checkout.emitStatusUpdate(
        "/repo",
        createRichSnapshot("/other-snapshot-cwd", {
          git: {
            repoRoot: "/repo",
            headSha: "1111111222222222222222222222222222222222",
            diffStat: { additions: 99, deletions: 50 },
          },
          forge: {
            pullRequest: {
              ...first.forge.pullRequest!,
              headSha: "2222222222222222222222222222222222222222",
            },
          },
        }),
      );
      expect(emitted).toHaveLength(1);

      // Normalized-equivalent PR fields: projectPath derived from repoOwner/repoName,
      // isDraft undefined vs false, undefined properties in forgeSpecific
      checkout.emitStatusUpdate(
        "/repo",
        createRichSnapshot("/repo", {
          forge: {
            pullRequest: {
              ...first.forge.pullRequest!,
              projectPath: undefined,
              isDraft: undefined,
              forgeSpecific: {
                ...first.forge.pullRequest!.forgeSpecific!,
                extraOmitted: undefined,
              },
            },
          },
        }),
      );
      expect(emitted).toHaveLength(1);

      // mergeable undefined vs "UNKNOWN", checks undefined vs [], forge undefined vs ""
      const minimalA = createRichSnapshot("/repo-minimal", {
        forge: {
          forge: undefined,
          pullRequest: {
            url: "https://example.com/pr/1",
            title: "Minimal",
            state: "OPEN",
            baseRefName: "main",
            headRefName: "feat",
            isMerged: false,
            isDraft: false,
            mergeable: "UNKNOWN",
            checks: [],
          },
        },
        forgeWeb: { host: "github.com", referenceRepository: undefined },
      });
      const minimalB = createRichSnapshot("/repo-minimal", {
        forge: {
          forge: "",
          pullRequest: {
            url: "https://example.com/pr/1",
            title: "Minimal",
            state: "OPEN",
            baseRefName: "main",
            headRefName: "feat",
            isMerged: false,
            isDraft: undefined,
            mergeable: undefined,
            checks: undefined,
          },
        },
        forgeWeb: { host: "github.com" },
      });
      checkout.emitStatusUpdate("/repo-minimal", minimalA);
      checkout.emitStatusUpdate("/repo-minimal", minimalB);
      expect(emitted).toHaveLength(2);
    });

    it("emits on single-field changes across every status and PR field", () => {
      const base = createRichSnapshot("/repo");
      const basePr = base.forge.pullRequest!;
      const baseCheck = basePr.checks![0]!;

      const mutations: Array<{ label: string; mutate: () => WorkspaceGitRuntimeSnapshot }> = [
        {
          label: "git.isGit",
          mutate: () => createRichSnapshot("/repo", { git: { isGit: false } }),
        },
        {
          label: "git.repoRoot",
          mutate: () => createRichSnapshot("/repo", { git: { repoRoot: "/repo-2" } }),
        },
        {
          label: "git.mainRepoRoot",
          mutate: () => createRichSnapshot("/repo", { git: { mainRepoRoot: "/main-repo-2" } }),
        },
        {
          label: "git.currentBranch",
          mutate: () => createRichSnapshot("/repo", { git: { currentBranch: "other" } }),
        },
        {
          label: "git.isDirty",
          mutate: () => createRichSnapshot("/repo", { git: { isDirty: true } }),
        },
        {
          label: "git.headSha prefix",
          mutate: () =>
            createRichSnapshot("/repo", {
              git: { headSha: "2222222111111111111111111111111111111111" },
            }),
        },
        {
          label: "git.headSha null",
          mutate: () => createRichSnapshot("/repo", { git: { headSha: null } }),
        },
        {
          label: "git.conflictedCount count",
          mutate: () => createRichSnapshot("/repo", { git: { conflictedCount: 2 } }),
        },
        {
          label: "git.conflictedCount undefined",
          mutate: () => createRichSnapshot("/repo", { git: { conflictedCount: undefined } }),
        },
        {
          label: "fetchState.status",
          mutate: () =>
            createRichSnapshot("/repo", {
              fetchState: {
                status: "fetching",
                lastFetchedAt: "2026-01-01T00:00:00.000Z",
                lastError: null,
              },
            }),
        },
        {
          label: "fetchState.lastFetchedAt",
          mutate: () =>
            createRichSnapshot("/repo", {
              fetchState: {
                status: "idle",
                lastFetchedAt: "2026-01-02T00:00:00.000Z",
                lastError: null,
              },
            }),
        },
        {
          label: "fetchState.lastError",
          mutate: () =>
            createRichSnapshot("/repo", {
              fetchState: {
                status: "idle",
                lastFetchedAt: "2026-01-01T00:00:00.000Z",
                lastError: "auth failed",
              },
            }),
        },
        {
          label: "fetchState undefined",
          mutate: () => createRichSnapshot("/repo", { fetchState: undefined }),
        },
        {
          label: "git.baseRef",
          mutate: () => createRichSnapshot("/repo", { git: { baseRef: "origin/develop" } }),
        },
        {
          label: "git.baseRefExact",
          mutate: () =>
            createRichSnapshot("/repo", { git: { baseRefExact: "refs/remotes/origin/develop" } }),
        },
        {
          label: "git.comparisonBaseRef",
          mutate: () =>
            createRichSnapshot("/repo", {
              git: { comparisonBaseRef: "refs/remotes/origin/develop" },
            }),
        },
        {
          label: "git.defaultBaseRef",
          mutate: () =>
            createRichSnapshot("/repo", { git: { defaultBaseRef: "refs/remotes/origin/develop" } }),
        },
        {
          label: "git.baseRefBranch.branch",
          mutate: () =>
            createRichSnapshot("/repo", {
              git: { baseRefBranch: { branch: "develop", remote: "origin", isCurrent: false } },
            }),
        },
        {
          label: "git.baseRefBranch.remote",
          mutate: () =>
            createRichSnapshot("/repo", {
              git: { baseRefBranch: { branch: "main", remote: null, isCurrent: false } },
            }),
        },
        {
          label: "git.baseRefBranch.isCurrent",
          mutate: () =>
            createRichSnapshot("/repo", {
              git: { baseRefBranch: { branch: "main", remote: "origin", isCurrent: true } },
            }),
        },
        {
          label: "git.baseRefBranch null",
          mutate: () => createRichSnapshot("/repo", { git: { baseRefBranch: null } }),
        },
        {
          label: "git.aheadBehind.ahead",
          mutate: () =>
            createRichSnapshot("/repo", { git: { aheadBehind: { ahead: 3, behind: 1 } } }),
        },
        {
          label: "git.aheadBehind.behind",
          mutate: () =>
            createRichSnapshot("/repo", { git: { aheadBehind: { ahead: 2, behind: 2 } } }),
        },
        {
          label: "git.aheadBehind null",
          mutate: () => createRichSnapshot("/repo", { git: { aheadBehind: null } }),
        },
        {
          label: "git.upstreamRef",
          mutate: () => createRichSnapshot("/repo", { git: { upstreamRef: null } }),
        },
        {
          label: "git.aheadOfOrigin",
          mutate: () => createRichSnapshot("/repo", { git: { aheadOfOrigin: 5 } }),
        },
        {
          label: "git.behindOfOrigin",
          mutate: () => createRichSnapshot("/repo", { git: { behindOfOrigin: 1 } }),
        },
        {
          label: "git.upstreamState",
          mutate: () => createRichSnapshot("/repo", { git: { upstreamState: "gone" } }),
        },
        {
          label: "git.hasRemote",
          mutate: () => createRichSnapshot("/repo", { git: { hasRemote: false } }),
        },
        {
          label: "git.pullRemote",
          mutate: () => createRichSnapshot("/repo", { git: { pullRemote: "upstream" } }),
        },
        {
          label: "git.pushRemote",
          mutate: () => createRichSnapshot("/repo", { git: { pushRemote: "fork" } }),
        },
        {
          label: "git.firstPushRemote",
          mutate: () => createRichSnapshot("/repo", { git: { firstPushRemote: null } }),
        },
        {
          label: "git.remoteUrl",
          mutate: () =>
            createRichSnapshot("/repo", {
              git: { remoteUrl: "https://github.com/acme/other.git" },
            }),
        },
        {
          label: "git.isPaseoOwnedWorktree",
          mutate: () => createRichSnapshot("/repo", { git: { isPaseoOwnedWorktree: false } }),
        },
        {
          label: "forgeWeb.host",
          mutate: () =>
            createRichSnapshot("/repo", {
              forgeWeb: { host: "gitlab.com", referenceRepository: "acme/paseo" },
            }),
        },
        {
          label: "forgeWeb.referenceRepository",
          mutate: () =>
            createRichSnapshot("/repo", {
              forgeWeb: { host: "github.com", referenceRepository: "acme/parent" },
            }),
        },
        {
          label: "forgeWeb undefined",
          mutate: () => createRichSnapshot("/repo", { forgeWeb: undefined }),
        },
        {
          label: "forge.featuresEnabled",
          mutate: () => createRichSnapshot("/repo", { forge: { featuresEnabled: false } }),
        },
        {
          label: "forge.authState",
          mutate: () => createRichSnapshot("/repo", { forge: { authState: "unauthenticated" } }),
        },
        {
          label: "forge.forge",
          mutate: () => createRichSnapshot("/repo", { forge: { forge: "gitlab" } }),
        },
        {
          label: "forge.error",
          mutate: () =>
            createRichSnapshot("/repo", { forge: { error: { message: "rate limited" } } }),
        },
        {
          label: "forge.pullRequest null",
          mutate: () => createRichSnapshot("/repo", { forge: { pullRequest: null } }),
        },
        {
          label: "pr.number",
          mutate: () =>
            createRichSnapshot("/repo", { forge: { pullRequest: { ...basePr, number: 43 } } }),
        },
        {
          label: "pr.url",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, url: "https://github.com/acme/paseo/pull/43" } },
            }),
        },
        {
          label: "pr.title",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, title: "Updated title" } },
            }),
        },
        {
          label: "pr.state",
          mutate: () =>
            createRichSnapshot("/repo", { forge: { pullRequest: { ...basePr, state: "MERGED" } } }),
        },
        {
          label: "pr.repoOwner",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, repoOwner: "other-org" } },
            }),
        },
        {
          label: "pr.repoName",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, repoName: "other-repo" } },
            }),
        },
        {
          label: "pr.projectPath",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, projectPath: "acme/sub/paseo" } },
            }),
        },
        {
          label: "pr.baseRefName",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, baseRefName: "release" } },
            }),
        },
        {
          label: "pr.headRefName",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, headRefName: "feat/other" } },
            }),
        },
        {
          label: "pr.isMerged",
          mutate: () =>
            createRichSnapshot("/repo", { forge: { pullRequest: { ...basePr, isMerged: true } } }),
        },
        {
          label: "pr.isDraft",
          mutate: () =>
            createRichSnapshot("/repo", { forge: { pullRequest: { ...basePr, isDraft: true } } }),
        },
        {
          label: "pr.mergeable",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, mergeable: "CONFLICTING" } },
            }),
        },
        {
          label: "pr.checksStatus",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, checksStatus: "failure" } },
            }),
        },
        {
          label: "pr.reviewDecision",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, reviewDecision: "changes_requested" } },
            }),
        },
        {
          label: "pr.checks length",
          mutate: () =>
            createRichSnapshot("/repo", { forge: { pullRequest: { ...basePr, checks: [] } } }),
        },
        {
          label: "pr.checks[0].name",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, checks: [{ ...baseCheck, name: "lint" }] } },
            }),
        },
        {
          label: "pr.checks[0].status",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, checks: [{ ...baseCheck, status: "failure" }] } },
            }),
        },
        {
          label: "pr.checks[0].url",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, checks: [{ ...baseCheck, url: null }] } },
            }),
        },
        {
          label: "pr.checks[0].workflow",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: {
                pullRequest: { ...basePr, checks: [{ ...baseCheck, workflow: "Release" }] },
              },
            }),
        },
        {
          label: "pr.checks[0].duration",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, checks: [{ ...baseCheck, duration: "2m 05s" }] } },
            }),
        },
        {
          label: "pr.checks[0].checkRunId",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: { pullRequest: { ...basePr, checks: [{ ...baseCheck, checkRunId: 1002 }] } },
            }),
        },
        {
          label: "pr.checks[0].workflowRunId",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: {
                pullRequest: { ...basePr, checks: [{ ...baseCheck, workflowRunId: 2002 }] },
              },
            }),
        },
        {
          label: "pr.checks[0].traits",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: {
                pullRequest: {
                  ...basePr,
                  checks: [{ ...baseCheck, traits: ["required", "warning"] }],
                },
              },
            }),
        },
        {
          label: "pr.forgeSpecific nested field",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: {
                pullRequest: {
                  ...basePr,
                  forgeSpecific: {
                    ...basePr.forgeSpecific!,
                    autoMergeRequest: {
                      enabledAt: "2026-01-01T00:00:00Z",
                      mergeMethod: "REBASE",
                      enabledBy: "alice",
                    },
                  },
                },
              },
            }),
        },
        {
          label: "pr.forgeSpecific undefined vs null property",
          mutate: () =>
            createRichSnapshot("/repo", {
              forge: {
                pullRequest: {
                  ...basePr,
                  forgeSpecific: {
                    ...basePr.forgeSpecific!,
                    extraNull: null,
                  },
                },
              },
            }),
        },
      ];

      for (const { label, mutate } of mutations) {
        const { checkout, emitted } = makeCheckoutSession();
        checkout.emitStatusUpdate("/repo", base);
        checkout.emitStatusUpdate("/repo", mutate());
        expect(emitted, `expected emit when mutating ${label}`).toHaveLength(2);
      }
    });

    it("re-emits when force is true and clears cached state on cleanup", () => {
      const { checkout, emitted } = makeCheckoutSession();
      const snapshot = createRichSnapshot("/repo");

      checkout.emitStatusUpdate("/repo", snapshot);
      checkout.emitStatusUpdate("/repo", snapshot);
      expect(emitted).toHaveLength(1);

      checkout.emitStatusUpdate("/repo", snapshot, { force: true });
      expect(emitted).toHaveLength(2);

      checkout.emitStatusUpdate("/repo", createRichSnapshot("/repo"), { force: true });
      expect(emitted).toHaveLength(3);

      checkout.emitStatusUpdate("/repo", snapshot);
      expect(emitted).toHaveLength(3);

      checkout.cleanup();
      checkout.emitStatusUpdate("/repo", snapshot);
      expect(emitted).toHaveLength(4);
    });

    it("tracks deduplication independently per cwd", () => {
      const { checkout, emitted } = makeCheckoutSession();
      const snapshot = createRichSnapshot("/repo-a");

      checkout.emitStatusUpdate("/repo-a", snapshot);
      checkout.emitStatusUpdate("/repo-b", snapshot);
      checkout.emitStatusUpdate("/repo-a", snapshot);
      checkout.emitStatusUpdate("/repo-b", snapshot);

      expect(emitted).toHaveLength(2);
      expect(emitted[0]).toMatchObject({
        type: "checkout_status_update",
        payload: { cwd: "/repo-a" },
      });
      expect(emitted[1]).toMatchObject({
        type: "checkout_status_update",
        payload: { cwd: "/repo-b" },
      });
    });

    it("matches JSON.stringify baseline deduplication across a full transition sequence", () => {
      const { checkout, emitted } = makeCheckoutSession();
      const baselineFingerprints = new Map<string, string>();
      const baselineEmitted: SessionOutboundMessage[] = [];

      const emitBaseline = (
        cwd: string,
        snapshot: WorkspaceGitRuntimeSnapshot,
        options?: { force: boolean },
      ) => {
        try {
          const requestId = `subscription:${cwd}`;
          const payload = {
            ...buildCheckoutStatusPayloadFromSnapshot({ cwd, requestId, snapshot }),
            prStatus: buildCheckoutPrStatusPayloadFromSnapshot({ cwd, requestId, snapshot }),
          };
          const fingerprint = JSON.stringify(payload);
          if (!options?.force && baselineFingerprints.get(cwd) === fingerprint) return;
          baselineFingerprints.set(cwd, fingerprint);
          baselineEmitted.push({ type: "checkout_status_update", payload });
        } catch {
          // mirrors CheckoutSession warning-and-drop behavior
        }
      };

      const notGitA = createNoGitWorkspaceRuntimeSnapshot("/repo");
      const notGitB: WorkspaceGitRuntimeSnapshot = {
        ...createNoGitWorkspaceRuntimeSnapshot("/repo"),
        git: {
          ...createNoGitWorkspaceRuntimeSnapshot("/repo").git,
          currentBranch: "ignored-when-not-git",
        },
        forgeWeb: { host: "ignored.example.com" },
      };
      const rich1 = createRichSnapshot("/repo");
      const rich1Clone = createRichSnapshot("/repo");
      const richDirty = createRichSnapshot("/repo", { git: { isDirty: true } });
      const richError = createRichSnapshot("/repo", {
        git: { isDirty: true },
        forge: { error: { message: "boom" } },
      });
      const richErrorSame = createRichSnapshot("/repo", {
        git: { isDirty: true },
        forge: { error: { message: "boom" } },
      });
      const richErrorDifferent = createRichSnapshot("/repo", {
        git: { isDirty: true },
        forge: { error: { message: "boom 2" } },
      });
      const invalidGit = createRichSnapshot("/repo", { git: { repoRoot: null } });
      const gitlabPr = createRichSnapshot("/repo", {
        forge: {
          forge: "gitlab",
          pullRequest: {
            ...rich1.forge.pullRequest!,
            forgeSpecific: {
              forge: "gitlab",
              detailedMergeStatus: "mergeable",
              hasConflicts: false,
            },
          },
        },
      });

      const sequence: Array<{
        cwd: string;
        snapshot: WorkspaceGitRuntimeSnapshot;
        options?: { force: boolean };
      }> = [
        { cwd: "/repo", snapshot: notGitA },
        { cwd: "/repo", snapshot: notGitA },
        { cwd: "/repo", snapshot: notGitB },
        { cwd: "/repo", snapshot: rich1 },
        { cwd: "/repo", snapshot: rich1 },
        { cwd: "/repo", snapshot: rich1Clone },
        { cwd: "/repo", snapshot: rich1Clone, options: { force: true } },
        { cwd: "/repo", snapshot: rich1 },
        { cwd: "/repo", snapshot: invalidGit },
        { cwd: "/repo", snapshot: rich1 },
        { cwd: "/repo", snapshot: richDirty },
        { cwd: "/repo", snapshot: richError },
        { cwd: "/repo", snapshot: richErrorSame },
        { cwd: "/repo", snapshot: richErrorDifferent },
        { cwd: "/repo", snapshot: gitlabPr },
        { cwd: "/repo", snapshot: structuredClone(gitlabPr) },
        { cwd: "/repo-2", snapshot: rich1 },
        { cwd: "/repo-2", snapshot: rich1Clone },
        { cwd: "/repo", snapshot: notGitA },
      ];

      for (const step of sequence) {
        checkout.emitStatusUpdate(step.cwd, step.snapshot, step.options);
        emitBaseline(step.cwd, step.snapshot, step.options);
      }

      expect(emitted).toEqual(baselineEmitted);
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
      },
    ]);
    expect(git(remote, "rev-parse", `refs/heads/${created.branchName}`)).toBe(
      git(restored.worktreePath, "rev-parse", "HEAD"),
    );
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
