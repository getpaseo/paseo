import type pino from "pino";
import type { SessionDelivery } from "../owned-subscriptions/index.js";
import { isAbsolute } from "node:path";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import { getForgeDefinitionOrNeutral } from "@getpaseo/protocol/forge-manifest";
import { validateBranchSlug } from "@getpaseo/protocol/branch-slug";
import type {
  BranchSuggestionsRequest,
  CheckoutCommitsListRequest,
  CheckoutCommitFileDiffRequest,
  CheckoutRefreshRequest,
  CheckoutRenameBranchRequest,
  CheckoutStatusRequest,
  CheckoutWorktreesListRequest,
  SessionInboundMessage,
  SessionOutboundMessage,
  SubscribeCheckoutDiffRequest,
  UnsubscribeCheckoutDiffRequest,
  ValidateBranchRequest,
} from "../../messages.js";
import type {
  CheckoutDiffSnapshotPayload,
  CheckoutDiffSubscription,
  CheckoutDiffSubscriptionRequest,
} from "../../checkout-diff-manager.js";
import { toCheckoutError, type CheckoutErrorPayload } from "../../checkout-git-utils.js";
import {
  buildCheckoutPrStatusPayloadFromSnapshot,
  buildCheckoutStatusPayloadFromSnapshot,
} from "../../checkout/status-projection.js";
import type {
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
  WorkspaceGitSnapshotOptions,
} from "../../workspace-git-service.js";
import { assertSafeGitRef } from "../../worktree-session.js";
import type { GitMutationService } from "../git-mutation/git-mutation-service.js";
import type {
  ForgeAuthState,
  ForgeService,
  PullRequestTimelineItem,
  SearchResult,
} from "../../../services/forge-service.js";
import {
  type GitOperationSummary,
  NotGitRepoError,
  commitChanges,
  createPullRequest,
  discardChanges,
  forgeAuthStateFromError,
  isForgeAuthError,
  mergeFromBase,
  mergeToBase,
  pullCurrentBranch,
  pushCurrentBranch,
  popStash,
  pushStash,
  listCheckoutCommits,
} from "../../../utils/checkout-git.js";
import { resolveManagedWorkspaceScopeAsync } from "../../../utils/managed-workspace.js";
import { expandTilde } from "../../../utils/path.js";
import { listGitWorktrees } from "../../../utils/worktree.js";
import type { GitMetadataGenerator } from "./git-metadata-generator.js";

/**
 * The collaborators a checkout command reaches that are NOT part of the checkout
 * domain and stay owned by the Session shell: client emit, workspace-update
 * emission, the git branch-snapshot notifier, and the current-branch rename
 * primitive. CheckoutSession orchestrates them but does not own them. The
 * git-mutation primitives it performs (switch branch, force snapshot refresh) are
 * injected separately as `gitMutation`, since they are shared with worktree and
 * workspace creation.
 */
export interface CheckoutSessionHost {
  emit(msg: SessionOutboundMessage): void;
  emitWorkspaceUpdateForCwd(cwd: string): Promise<void>;
  handleWorkspaceGitBranchSnapshot(cwd: string, branchName: string | null): void;
  renameCurrentBranch(
    cwd: string,
    branch: string,
  ): Promise<{ previousBranch: string | null; currentBranch: string | null }>;
  isWorkspaceObserved(cwd: string): boolean;
  noteWorkspaceDemand(cwd: string, options?: { ensureObserved?: boolean }): Promise<void> | void;
  retainWorkspaceDemand(key: string, cwd: string): () => void;
  isPathAllowed?(cwd: string): boolean;
}

type CurrentWorkspacePullRequest = NonNullable<
  WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]
> & {
  number: number;
};

class NoResolvedForgeServiceError extends Error {
  readonly authState = "no_remote" satisfies ForgeAuthState;

  constructor(cwd: string) {
    super(`No supported forge remote is configured for ${cwd}`);
    this.name = "NoResolvedForgeServiceError";
  }
}

type ForgeSearchResultItem = SearchResult["items"][number];
type LegacyGithubSearchResultItem = Omit<ForgeSearchResultItem, "kind"> & { kind: "issue" | "pr" };

function toLegacyGithubSearchItems(items: ForgeSearchResultItem[]): LegacyGithubSearchResultItem[] {
  return items.map((item) => {
    if (item.kind === "change_request") {
      return { ...item, kind: "pr" };
    }
    return { ...item, kind: "issue" };
  });
}

/**
 * The slice of CheckoutDiffManager that CheckoutSession needs: open a live diff
 * subscription, and nudge open subscriptions to recompute after a mutation. The
 * real CheckoutDiffManager satisfies this structurally; tests supply a fake.
 */
export interface CheckoutDiffSubscriber {
  readCommitFile: import("../../diff/index.js").DiffSubscriptions["readCommitFile"];
  read(
    params: Omit<CheckoutDiffSubscriptionRequest, "signal">,
  ): Promise<CheckoutDiffSnapshotPayload>;
  subscribe(
    params: CheckoutDiffSubscriptionRequest,
    listener: (snapshot: CheckoutDiffSnapshotPayload) => void,
  ): Promise<CheckoutDiffSubscription>;
  scheduleRefreshForCwd(cwd: string): Promise<void>;
}

export interface CheckoutSessionOptions {
  host: CheckoutSessionHost;
  gitMutation: Pick<GitMutationService, "checkoutExistingBranch" | "notifyGitMutation">;
  workspaceGitService: WorkspaceGitService;
  github: ForgeService;
  checkoutDiffManager: CheckoutDiffSubscriber;
  gitMetadataGenerator: GitMetadataGenerator;
  paseoHome: string;
  worktreesRoot: string | undefined;
  logger: pino.Logger;
}

/**
 * A client's checkout view, both sides: the read & live-stream side (status
 * queries, branch validation/suggestions, manual refresh, live git-diff and
 * checkout-status subscriptions) and the command side (switch/rename/commit/
 * merge/pull/push/stash and the GitHub-PR operations).
 *
 * Command operations keep the live diff in sync by calling scheduleDiffRefresh()
 * and refresh the workspace git snapshot through gitMutation.notifyGitMutation(); the
 * workspace git observer streams branch changes through emitStatusUpdate().
 */
export class CheckoutSession {
  private static readonly PASEO_STASH_PREFIX = "paseo-auto-stash:";

  private readonly host: CheckoutSessionHost;
  private readonly gitMutation: Pick<
    GitMutationService,
    "checkoutExistingBranch" | "notifyGitMutation"
  >;
  private readonly workspaceGitService: WorkspaceGitService;
  private readonly github: ForgeService;
  private readonly checkoutDiffManager: CheckoutDiffSubscriber;
  private readonly gitMetadataGenerator: GitMetadataGenerator;
  private readonly paseoHome: string;
  private readonly worktreesRoot: string | undefined;
  private readonly logger: pino.Logger;
  private readonly lastStatusUpdates = new Map<string, LastEmittedStatusUpdate>();

  constructor(options: CheckoutSessionOptions) {
    this.host = options.host;
    this.gitMutation = options.gitMutation;
    this.workspaceGitService = options.workspaceGitService;
    this.github = options.github;
    this.checkoutDiffManager = options.checkoutDiffManager;
    this.gitMetadataGenerator = options.gitMetadataGenerator;
    this.paseoHome = options.paseoHome;
    this.worktreesRoot = options.worktreesRoot;
    this.logger = options.logger;
  }

  private async checkoutContextForCwd(cwd: string) {
    return (await resolveManagedWorkspaceScopeAsync(cwd, this.paseoHome))
      ? { paseoHome: this.paseoHome, worktreesRoot: this.worktreesRoot }
      : undefined;
  }

  private async ensureCheckoutGitRepository(cwd: string): Promise<void> {
    if (!(await resolveManagedWorkspaceScopeAsync(cwd, this.paseoHome))) {
      return;
    }
    const snapshot = await this.workspaceGitService.getGitSnapshot(cwd);
    if (!snapshot.git.isGit) {
      throw new NotGitRepoError(cwd);
    }
  }

  private async resolveForgeService(
    cwd: string,
  ): Promise<{ forge: string; service: ForgeService } | null> {
    const resolution = await this.workspaceGitService.resolveForge(cwd);
    if (!resolution) {
      return null;
    }
    return { forge: resolution.forge, service: resolution.service };
  }

  private async requireForgeService(
    cwd: string,
  ): Promise<{ forge: string; service: ForgeService }> {
    const resolution = await this.resolveForgeService(cwd);
    if (!resolution) {
      throw new NoResolvedForgeServiceError(cwd);
    }
    return resolution;
  }

  private async resolveForgeIdForError(cwd: string): Promise<string> {
    try {
      return (await this.workspaceGitService.resolveForge(cwd))?.forge ?? "github";
    } catch {
      return "github";
    }
  }

  private async resolveAuthStateForError(cwd: string, error: unknown): Promise<ForgeAuthState> {
    if (error instanceof NoResolvedForgeServiceError) {
      return error.authState;
    }
    try {
      return (await this.workspaceGitService.resolveForge(cwd)) ? "error" : "no_remote";
    } catch {
      return "error";
    }
  }

  /**
   * Combines resolveForgeIdForError + resolveAuthStateForError into a single
   * resolveForge(cwd) call for the (common) case where the failure isn't a
   * NoResolvedForgeServiceError — both helpers otherwise resolve the same cwd
   * independently in the same error path.
   */
  private async resolveForgeContextForError(
    cwd: string,
    error: unknown,
  ): Promise<{ forge: string; authState: ForgeAuthState }> {
    if (error instanceof NoResolvedForgeServiceError) {
      return { forge: await this.resolveForgeIdForError(cwd), authState: error.authState };
    }
    try {
      const resolution = await this.workspaceGitService.resolveForge(cwd);
      return {
        forge: resolution?.forge ?? "github",
        authState: resolution ? "error" : "no_remote",
      };
    } catch {
      return { forge: "github", authState: "error" };
    }
  }

  async handleStatusRequest(msg: CheckoutStatusRequest): Promise<void> {
    const { cwd, requestId } = msg;
    const resolvedCwd = expandTilde(cwd);

    try {
      const wasLiveObserved = this.host.isWorkspaceObserved(resolvedCwd);
      await this.host.noteWorkspaceDemand(resolvedCwd, { ensureObserved: !wasLiveObserved });
      const snapshot = wasLiveObserved
        ? await this.workspaceGitService.getGitSnapshot(resolvedCwd)
        : await this.workspaceGitService.getGitSnapshot(resolvedCwd, {
            force: true,
            reason: "checkout-status-catchup",
          });
      this.host.emit({
        type: "checkout_status_response",
        payload: buildCheckoutStatusPayloadFromSnapshot({
          cwd,
          requestId,
          snapshot,
        }),
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_status_response",
        payload: {
          cwd,
          isGit: false,
          repoRoot: null,
          currentBranch: null,
          isDirty: null,
          baseRef: null,
          aheadBehind: null,
          aheadOfOrigin: null,
          behindOfOrigin: null,
          hasRemote: false,
          remoteUrl: null,
          isPaseoOwnedWorktree: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCommitsListRequest(msg: CheckoutCommitsListRequest): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      const { baseRef, commits } = await listCheckoutCommits({
        cwd: expandTilde(cwd),
        context: { paseoHome: this.paseoHome, worktreesRoot: this.worktreesRoot },
      });
      this.host.emit({
        type: "checkout.commits.list.response",
        payload: { cwd, baseRef, commits, error: null, requestId },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout.commits.list.response",
        payload: { cwd, baseRef: null, commits: [], error: toCheckoutError(error), requestId },
      });
    }
  }

  async handleWorktreesListRequest(msg: CheckoutWorktreesListRequest): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      const resolvedCwd = expandTilde(cwd);
      if (await resolveManagedWorkspaceScopeAsync(resolvedCwd, this.paseoHome)) {
        const snapshot = await this.workspaceGitService.getGitSnapshot(resolvedCwd);
        if (!snapshot.git.isGit) {
          this.host.emit({
            type: "checkout.worktrees.list.response",
            payload: { cwd, worktrees: [], error: null, requestId },
          });
          return;
        }
      }
      const worktrees = await listGitWorktrees({ cwd: resolvedCwd });
      this.host.emit({
        type: "checkout.worktrees.list.response",
        payload: { cwd, worktrees, error: null, requestId },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout.worktrees.list.response",
        payload: { cwd, worktrees: [], error: toCheckoutError(error), requestId },
      });
    }
  }

  async handleCommitFileDiffRequest(
    msg: CheckoutCommitFileDiffRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const { cwd, sha, path, requestId } = msg;

    try {
      assertSafeGitRef(sha, "commit");
      if (path.length === 0 || isAbsolute(path) || path.split(/[\\/]/).includes("..")) {
        throw new Error(`Invalid path: ${path}`);
      }
      const file = await this.checkoutDiffManager.readCommitFile({
        cwd: expandTilde(cwd),
        sha,
        path,
        signal,
      });
      this.host.emit({
        type: "checkout.commits.file_diff.response",
        payload: { cwd, sha, path, file, error: null, requestId },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout.commits.file_diff.response",
        payload: { cwd, sha, path, file: null, error: toCheckoutError(error), requestId },
      });
    }
  }

  async handleValidateBranchRequest(msg: ValidateBranchRequest): Promise<void> {
    const { cwd, branchName, requestId } = msg;

    try {
      const resolvedCwd = expandTilde(cwd);

      const resolution = await this.workspaceGitService.validateBranchRef(resolvedCwd, branchName);
      switch (resolution.kind) {
        case "local":
          this.host.emit({
            type: "validate_branch_response",
            payload: {
              exists: true,
              resolvedRef: resolution.name,
              isRemote: false,
              error: null,
              requestId,
            },
          });
          return;
        case "remote-only":
          this.host.emit({
            type: "validate_branch_response",
            payload: {
              exists: true,
              resolvedRef: resolution.remoteRef,
              isRemote: true,
              error: null,
              requestId,
            },
          });
          return;
        case "not-found":
          this.host.emit({
            type: "validate_branch_response",
            payload: {
              exists: false,
              resolvedRef: null,
              isRemote: false,
              error: null,
              requestId,
            },
          });
          return;
        default: {
          const exhaustiveCheck: never = resolution;
          throw new Error(`Unhandled branch resolution: ${getErrorMessage(exhaustiveCheck)}`);
        }
      }
    } catch (error) {
      this.host.emit({
        type: "validate_branch_response",
        payload: {
          exists: false,
          resolvedRef: null,
          isRemote: false,
          error: error instanceof Error ? error.message : String(error),
          requestId,
        },
      });
    }
  }

  async handleBranchSuggestionsRequest(msg: BranchSuggestionsRequest): Promise<void> {
    const { cwd, query, limit, refMode, requestId } = msg;

    try {
      const resolvedCwd = expandTilde(cwd);
      const branchDetails = await this.workspaceGitService.suggestBranchesForCwd(resolvedCwd, {
        query,
        limit,
        refMode,
      });
      this.host.emit({
        type: "branch_suggestions_response",
        payload: {
          branches: branchDetails.map((branch) => branch.name),
          branchDetails,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "branch_suggestions_response",
        payload: {
          branches: [],
          branchDetails: [],
          error: error instanceof Error ? error.message : String(error),
          requestId,
        },
      });
    }
  }

  async handleReadDiffRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout.diff.get.request" }>,
  ): Promise<void> {
    const snapshot = await this.checkoutDiffManager.read({
      cwd: expandTilde(msg.cwd),
      compare: msg.compare,
    });
    this.host.emit({
      type: "checkout.diff.get.response",
      payload: { ...snapshot, requestId: msg.requestId },
    });
  }

  async handleSubscribeDiffRequest(
    msg: SubscribeCheckoutDiffRequest,
    ownership: SessionDelivery,
  ): Promise<void> {
    const resolvedCwd = expandTilde(msg.cwd);
    let bootstrap: Promise<CheckoutDiffSubscription> | undefined;
    let releaseDemand: (() => void) | undefined;
    const owner = ownership.begin(
      "diffs",
      msg.subscriptionId,
      async () => {
        releaseDemand?.();
        await bootstrap?.then(
          (subscription) => subscription.unsubscribe(),
          () => undefined,
        );
      },
      `diff:${msg.subscriptionId}`,
      this.host.isPathAllowed ? { allow: () => this.host.isPathAllowed!(resolvedCwd) } : undefined,
    );
    if (!owner.signal.aborted) {
      releaseDemand = this.host.retainWorkspaceDemand(`checkout-diff:${owner.id}`, resolvedCwd);
    }
    let ready = false;
    let pending: CheckoutDiffSnapshotPayload | null = null;
    const emitSnapshot = (snapshot: CheckoutDiffSnapshotPayload) =>
      owner.emit({
        type: "checkout_diff_update",
        payload: { ...snapshot, subscriptionId: owner.responseId },
      });
    try {
      bootstrap = this.checkoutDiffManager.subscribe(
        { cwd: resolvedCwd, compare: msg.compare, signal: owner.signal },
        (snapshot) => {
          if (owner.signal.aborted) return;
          if (ready) emitSnapshot(snapshot);
          else pending = snapshot;
        },
      );
      const subscription = await bootstrap;
      if (owner.signal.aborted) {
        subscription.unsubscribe();
        return;
      }
      this.host.emit({
        type: "subscribe_checkout_diff_response",
        payload: {
          ...subscription.initial,
          subscriptionId: owner.responseId,
          requestId: msg.requestId,
        },
      });
      ready = true;
      if (pending) emitSnapshot(pending);
    } catch (error) {
      await owner.release();
      throw error;
    }
  }

  async handleUnsubscribeDiffRequest(
    msg: UnsubscribeCheckoutDiffRequest,
    ownership: SessionDelivery,
  ): Promise<void> {
    await ownership.release(msg.subscriptionId);
  }

  async handleRefreshRequest(msg: CheckoutRefreshRequest): Promise<void> {
    const { cwd, requestId } = msg;
    const resolvedCwd = expandTilde(cwd);

    try {
      await this.host.noteWorkspaceDemand(resolvedCwd);
      (await this.resolveForgeService(resolvedCwd))?.service.invalidate({ cwd: resolvedCwd });
      await this.workspaceGitService.getSnapshot(resolvedCwd, {
        force: true,
        includeForge: true,
        reason: "manual-refresh",
        // A refresh already running may have read the checkout before the caller changed it.
        afterInFlight: true,
      });
      await this.checkoutDiffManager.scheduleRefreshForCwd(resolvedCwd);
      this.host.emit({
        type: "checkout.refresh.response",
        payload: {
          cwd,
          success: true,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout.refresh.response",
        payload: {
          cwd,
          success: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  emitStatusUpdate(
    cwd: string,
    snapshot: WorkspaceGitRuntimeSnapshot,
    options?: { force: boolean },
  ): void {
    try {
      const force = options?.force === true;
      const lastEntry = this.lastStatusUpdates.get(cwd);
      if (!force && lastEntry !== undefined) {
        if (lastEntry.snapshot === snapshot) return;
        if (matchesEmittedStatusUpdate(lastEntry.payload, snapshot)) {
          lastEntry.snapshot = snapshot;
          return;
        }
      }

      const requestId = `subscription:${cwd}`;
      const payload: CheckoutStatusUpdatePayload = {
        ...buildCheckoutStatusPayloadFromSnapshot({
          cwd,
          requestId,
          snapshot,
        }),
        prStatus: buildCheckoutPrStatusPayloadFromSnapshot({
          cwd,
          requestId,
          snapshot,
        }),
      };
      if (lastEntry !== undefined) {
        lastEntry.snapshot = snapshot;
        lastEntry.payload = payload;
      } else {
        this.lastStatusUpdates.set(cwd, { snapshot, payload });
      }
      this.host.emit({
        type: "checkout_status_update",
        payload,
      });
    } catch (error) {
      this.logger.warn({ err: error, cwd }, "Failed to emit workspace checkout status update");
    }
  }

  /**
   * Notify the live diff subscriptions that the working tree at `cwd` changed.
   * Called by the command handlers below after they mutate the repository.
   */
  private scheduleDiffRefresh(cwd: string): Promise<void> {
    return this.checkoutDiffManager.scheduleRefreshForCwd(cwd);
  }

  // ---------------------------------------------------------------------------
  // Command operations (writes) and GitHub-PR operations
  // ---------------------------------------------------------------------------

  async handleCheckoutSwitchBranchRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_switch_branch_request" }>,
  ): Promise<void> {
    const { cwd, branch, requestId } = msg;

    try {
      await this.ensureCheckoutGitRepository(cwd);
      const checkoutResult = await this.gitMutation.checkoutExistingBranch(cwd, branch);
      await this.scheduleDiffRefresh(cwd);

      // Push a workspace_update immediately so the sidebar/header reflect
      // the new branch name without waiting for the background git watcher.
      await this.host.emitWorkspaceUpdateForCwd(cwd);

      this.host.emit({
        type: "checkout_switch_branch_response",
        payload: {
          cwd,
          success: true,
          branch,
          source: checkoutResult.source,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_switch_branch_response",
        payload: {
          cwd,
          success: false,
          branch,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutRenameBranchRequest(msg: CheckoutRenameBranchRequest): Promise<void> {
    const { cwd, branch, requestId } = msg;
    const validation = validateBranchSlug(branch);

    if (!validation.valid) {
      this.host.emit({
        type: "checkout.rename_branch.response",
        payload: {
          cwd,
          success: false,
          currentBranch: null,
          error: toCheckoutError(new Error(validation.error ?? "Invalid branch name")),
          requestId,
        },
      });
      return;
    }

    try {
      await this.ensureCheckoutGitRepository(cwd);
      const result = await this.host.renameCurrentBranch(cwd, branch);
      await this.gitMutation.notifyGitMutation(cwd, "rename-branch", { invalidateForge: true });
      await this.scheduleDiffRefresh(cwd);
      this.host.handleWorkspaceGitBranchSnapshot(cwd, result.currentBranch);

      // Branch is a git fact derived per-descriptor from each workspace's own
      // live git snapshot (id → cwd); the reconciliation pass re-persists the
      // `branch` field per workspace from its own cwd. No cwd → ids fan-out here.

      // Push a workspace_update immediately so the sidebar/header reflect
      // the new branch name without waiting for the background git watcher.
      await this.host.emitWorkspaceUpdateForCwd(cwd);

      this.host.emit({
        type: "checkout.rename_branch.response",
        payload: {
          cwd,
          success: true,
          currentBranch: result.currentBranch,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout.rename_branch.response",
        payload: {
          cwd,
          success: false,
          currentBranch: null,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutDiscardChangesRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout.discard_changes.request" }>,
  ): Promise<void> {
    const { cwd, paths, requestId } = msg;
    try {
      await this.ensureCheckoutGitRepository(cwd);
      const context = await this.checkoutContextForCwd(cwd);
      if (context) {
        await discardChanges(cwd, paths, context);
      } else {
        await discardChanges(cwd, paths);
      }
      await this.gitMutation.notifyGitMutation(cwd, "discard-changes");
      await this.scheduleDiffRefresh(cwd);
      this.host.emit({
        type: "checkout.discard_changes.response",
        payload: { cwd, success: true, error: null, requestId },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout.discard_changes.response",
        payload: { cwd, success: false, error: toCheckoutError(error), requestId },
      });
    }
  }

  async handleStashSaveRequest(
    msg: Extract<SessionInboundMessage, { type: "stash_save_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;
    try {
      await this.ensureCheckoutGitRepository(cwd);
      const branchLabel = msg.branch?.trim() ?? "";
      const message = branchLabel
        ? `${CheckoutSession.PASEO_STASH_PREFIX} ${branchLabel}`
        : `${CheckoutSession.PASEO_STASH_PREFIX} unnamed`;
      await pushStash(cwd, message, { paseoHome: this.paseoHome });
      await this.gitMutation.notifyGitMutation(cwd, "stash-push");
      await this.scheduleDiffRefresh(cwd);
      this.host.emit({
        type: "stash_save_response",
        payload: { cwd, success: true, error: null, requestId },
      });
    } catch (error) {
      this.host.emit({
        type: "stash_save_response",
        payload: { cwd, success: false, error: toCheckoutError(error), requestId },
      });
    }
  }

  async handleStashPopRequest(
    msg: Extract<SessionInboundMessage, { type: "stash_pop_request" }>,
  ): Promise<void> {
    const { cwd, stashIndex, requestId } = msg;
    try {
      await this.ensureCheckoutGitRepository(cwd);
      await popStash(cwd, stashIndex, { paseoHome: this.paseoHome });
      await this.gitMutation.notifyGitMutation(cwd, "stash-pop");
      await this.scheduleDiffRefresh(cwd);
      this.host.emit({
        type: "stash_pop_response",
        payload: { cwd, success: true, error: null, requestId },
      });
    } catch (error) {
      this.host.emit({
        type: "stash_pop_response",
        payload: { cwd, success: false, error: toCheckoutError(error), requestId },
      });
    }
  }

  async handleStashListRequest(
    msg: Extract<SessionInboundMessage, { type: "stash_list_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;
    const paseoOnly = msg.paseoOnly !== false;
    try {
      const entries = await this.workspaceGitService.listStashes(cwd, { paseoOnly });

      this.host.emit({
        type: "stash_list_response",
        payload: { cwd, entries, error: null, requestId },
      });
    } catch (error) {
      this.host.emit({
        type: "stash_list_response",
        payload: { cwd, entries: [], error: toCheckoutError(error), requestId },
      });
    }
  }

  async handleCheckoutCommitRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_commit_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      await this.ensureCheckoutGitRepository(cwd);
      let message = msg.message?.trim() ?? "";
      if (!message) {
        message = await this.gitMetadataGenerator.generateCommitMessage(cwd);
      }
      if (!message) {
        throw new Error("Commit message is required");
      }

      const context = await this.checkoutContextForCwd(cwd);
      const commitOptions = {
        message,
        addAll: msg.addAll ?? true,
      };
      const { output } = await commitChanges(cwd, commitOptions, context);
      await this.gitMutation.notifyGitMutation(cwd, "commit-changes");
      await this.scheduleDiffRefresh(cwd);

      this.host.emit({
        type: "checkout_commit_response",
        payload: {
          cwd,
          success: true,
          ...(output ? { output } : {}),
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_commit_response",
        payload: {
          cwd,
          success: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutMergeRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_merge_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      const snapshot = await this.workspaceGitService.getGitSnapshot(cwd);
      if (!snapshot.git.isGit) {
        throw new Error(`Not a git repository: ${cwd}`);
      }

      if (msg.requireCleanTarget) {
        if (snapshot.git.isDirty) {
          throw new Error("Working directory has uncommitted changes.");
        }
      }

      let baseRef = msg.baseRef ?? snapshot.git.baseRef;
      if (!baseRef) {
        throw new Error("Base branch is required for merge");
      }
      if (baseRef.startsWith("origin/")) {
        baseRef = baseRef.slice("origin/".length);
      }

      const mutatedCwd = await mergeToBase(
        cwd,
        {
          baseRef,
          mode: msg.strategy === "squash" ? "squash" : "merge",
        },
        { paseoHome: this.paseoHome, worktreesRoot: this.worktreesRoot },
      );
      await Promise.all([
        this.gitMutation.notifyGitMutation(mutatedCwd, "merge-to-base", { invalidateForge: true }),
        ...(mutatedCwd !== cwd ? [this.gitMutation.notifyGitMutation(cwd, "merge-to-base")] : []),
      ]);
      await this.scheduleDiffRefresh(cwd);

      this.host.emit({
        type: "checkout_merge_response",
        payload: {
          cwd,
          success: true,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_merge_response",
        payload: {
          cwd,
          success: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutMergeFromBaseRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_merge_from_base_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      await this.ensureCheckoutGitRepository(cwd);
      if (msg.requireCleanTarget ?? true) {
        const snapshot = await this.workspaceGitService.getGitSnapshot(cwd);
        if (snapshot.git.isDirty) {
          throw new Error("Working directory has uncommitted changes.");
        }
      }

      await mergeFromBase(
        cwd,
        {
          baseRef: msg.baseRef,
          requireCleanTarget: msg.requireCleanTarget ?? true,
        },
        { paseoHome: this.paseoHome, worktreesRoot: this.worktreesRoot },
      );
      await this.gitMutation.notifyGitMutation(cwd, "merge-from-base", { invalidateForge: true });
      await this.scheduleDiffRefresh(cwd);

      this.host.emit({
        type: "checkout_merge_from_base_response",
        payload: {
          cwd,
          success: true,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_merge_from_base_response",
        payload: {
          cwd,
          success: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutPullRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_pull_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      await this.ensureCheckoutGitRepository(cwd);
      const context = await this.checkoutContextForCwd(cwd);
      const { output } = await pullCurrentBranch(cwd, { rebase: msg.rebase }, context);
      await this.gitMutation.notifyGitMutation(cwd, "pull", { invalidateForge: true });
      await this.scheduleDiffRefresh(cwd);

      this.host.emit({
        type: "checkout_pull_response",
        payload: {
          cwd,
          success: true,
          ...(output ? { output } : {}),
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_pull_response",
        payload: {
          cwd,
          success: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutPushRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_push_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      await this.ensureCheckoutGitRepository(cwd);
      const { output } = await pushCurrentBranch(
        cwd,
        { forceWithLease: msg.forceWithLease },
        { paseoHome: this.paseoHome, worktreesRoot: this.worktreesRoot },
      );
      await this.gitMutation.notifyGitMutation(cwd, "push", { invalidateForge: true });
      this.host.emit({
        type: "checkout_push_response",
        payload: {
          cwd,
          success: true,
          ...(output ? { output } : {}),
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_push_response",
        payload: {
          cwd,
          success: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutFetchRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout.fetch.request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;
    const result = await this.runRemoteOperation(cwd, "fetch", () =>
      this.workspaceGitService.fetchRemotes(cwd),
    );
    this.host.emit({ type: "checkout.fetch.response", payload: { cwd, ...result, requestId } });
  }

  async handleCheckoutSyncRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout.sync.request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;
    const result = await this.runRemoteOperation(cwd, "sync", () =>
      this.workspaceGitService.syncCurrentBranch(cwd),
    );
    this.host.emit({ type: "checkout.sync.response", payload: { cwd, ...result, requestId } });
  }

  private async runRemoteOperation(
    cwd: string,
    reason: "fetch" | "sync",
    operation: () => Promise<GitOperationSummary>,
  ): Promise<
    | (GitOperationSummary & { success: true; error: null })
    | { success: false; error: CheckoutErrorPayload }
  > {
    try {
      await this.ensureCheckoutGitRepository(cwd);
      const done = await operation();
      await this.gitMutation.notifyGitMutation(cwd, reason, { invalidateForge: true });
      await this.scheduleDiffRefresh(cwd);
      return { success: true, ...done, error: null };
    } catch (error) {
      return { success: false, error: toCheckoutError(error) };
    }
  }

  async handleCheckoutPrCreateRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_pr_create_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      let title = msg.title?.trim() ?? "";
      let body = msg.body?.trim() ?? "";

      if (!title || !body) {
        const generated = await this.gitMetadataGenerator.generatePullRequestText(cwd, msg.baseRef);
        if (!title) title = generated.title;
        if (!body) body = generated.body;
      }

      const { service } = await this.requireForgeService(cwd);
      const result = await createPullRequest(
        cwd,
        {
          title,
          body,
          base: msg.baseRef,
        },
        service,
        { paseoHome: this.paseoHome, worktreesRoot: this.worktreesRoot },
      );
      await this.gitMutation.notifyGitMutation(cwd, "create-pr", { invalidateForge: true });

      this.host.emit({
        type: "checkout_pr_create_response",
        payload: {
          cwd,
          url: result.url ?? null,
          number: result.number ?? null,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_pr_create_response",
        payload: {
          cwd,
          url: null,
          number: null,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutPrMergeRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_pr_merge_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      const pullRequest = await this.resolveCurrentPullRequest(cwd, "merge", {
        force: true,
        includeForge: true,
        reason: "merge-pr-validation",
      });
      const { service } = await this.requireForgeService(cwd);
      await service.mergePullRequest({
        cwd,
        prNumber: pullRequest.number,
        mergeMethod: msg.mergeMethod,
        status: pullRequest,
      });
      await this.gitMutation.notifyGitMutation(cwd, "merge-pr", { invalidateForge: true });

      this.host.emit({
        type: "checkout_pr_merge_response",
        payload: {
          cwd,
          success: true,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "checkout_pr_merge_response",
        payload: {
          cwd,
          success: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handleCheckoutForgeSetAutoMergeRequest(
    msg: Extract<
      SessionInboundMessage,
      {
        type: "checkout.forge.set_auto_merge.request" | "checkout.github.set_auto_merge.request";
      }
    >,
  ): Promise<void> {
    const { cwd, requestId } = msg;
    const responseType =
      msg.type === "checkout.forge.set_auto_merge.request"
        ? "checkout.forge.set_auto_merge.response"
        : "checkout.github.set_auto_merge.response";

    try {
      const pullRequest = await this.resolveCurrentPullRequest(cwd, "auto-merge", {
        force: true,
        includeForge: true,
        reason: "auto-merge-validation",
      });
      const { service } = await this.requireForgeService(cwd);
      if (msg.enabled) {
        const mergeMethod = msg.mergeMethod;
        if (!mergeMethod) {
          throw new Error("mergeMethod is required when enabling auto-merge");
        }
        await service.enablePullRequestAutoMerge({
          cwd,
          prNumber: pullRequest.number,
          mergeMethod,
          status: pullRequest,
        });
      } else {
        if (msg.mergeMethod) {
          throw new Error("mergeMethod is not allowed when disabling auto-merge");
        }
        await service.disablePullRequestAutoMerge({
          cwd,
          prNumber: pullRequest.number,
          status: pullRequest,
        });
      }
      await this.gitMutation.notifyGitMutation(
        cwd,
        msg.enabled ? "enable-pr-auto-merge" : "disable-pr-auto-merge",
        {
          invalidateForge: true,
        },
      );

      this.host.emit({
        type: responseType,
        payload: {
          cwd,
          enabled: msg.enabled,
          success: true,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: responseType,
        payload: {
          cwd,
          enabled: msg.enabled,
          success: false,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  private async resolveCurrentPullRequest(
    cwd: string,
    operation: "merge" | "auto-merge",
    options: WorkspaceGitSnapshotOptions,
  ): Promise<CurrentWorkspacePullRequest> {
    const snapshot = await this.workspaceGitService.getSnapshot(cwd, options);
    const pullRequest = snapshot.forge.pullRequest;
    if (!pullRequest || typeof pullRequest.number !== "number") {
      throw new Error(`Unable to determine current change request number for ${operation}`);
    }
    return { ...pullRequest, number: pullRequest.number };
  }

  async handleCheckoutPrStatusRequest(
    msg: Extract<SessionInboundMessage, { type: "checkout_pr_status_request" }>,
  ): Promise<void> {
    const { cwd, requestId } = msg;

    try {
      await this.host.noteWorkspaceDemand(expandTilde(cwd));
      const snapshot = await this.workspaceGitService.getSnapshot(cwd, { includeForge: true });
      this.host.emit({
        type: "checkout_pr_status_response",
        payload: buildCheckoutPrStatusPayloadFromSnapshot({
          cwd,
          requestId,
          snapshot,
        }),
      });
    } catch (error) {
      const { forge, authState } = await this.resolveForgeContextForError(cwd, error);
      this.host.emit({
        type: "checkout_pr_status_response",
        payload: {
          cwd,
          status: null,
          githubFeaturesEnabled: authState === "authenticated" || authState === "error",
          authState,
          forge,
          error: toCheckoutError(error),
          requestId,
        },
      });
    }
  }

  async handlePullRequestTimelineRequest(
    msg: Extract<SessionInboundMessage, { type: "pull_request_timeline_request" }>,
  ): Promise<void> {
    const { cwd, prNumber, repoOwner, repoName, requestId } = msg;

    if (!isValidPullRequestTimelineIdentity({ prNumber, repoOwner, repoName })) {
      this.host.emit({
        type: "pull_request_timeline_response",
        payload: {
          cwd,
          prNumber,
          items: [],
          truncated: false,
          error: {
            kind: "unknown",
            message: "Pull request timeline request has invalid PR identity",
          },
          requestId,
          githubFeaturesEnabled: true,
        },
      });
      return;
    }

    const resolvedForge = await this.resolveForgeService(cwd);
    if (!resolvedForge) {
      this.host.emit({
        type: "pull_request_timeline_response",
        payload: {
          cwd,
          prNumber,
          items: [],
          truncated: false,
          error: {
            kind: "unknown",
            message: "No supported forge remote is configured for this workspace",
          },
          requestId,
          githubFeaturesEnabled: false,
          authState: "no_remote",
        },
      });
      return;
    }
    const { forge, service } = resolvedForge;

    // A throwing auth probe (authProbeCanThrow) yields the precise kind; a
    // false return can't distinguish cli_missing from unauthenticated, so
    // authState is omitted rather than guessed.
    let featuresEnabled: boolean;
    let probeAuthState: ForgeAuthState | undefined;
    try {
      featuresEnabled = await service.isAuthenticated({ cwd });
    } catch (error) {
      featuresEnabled = false;
      probeAuthState = forgeAuthStateFromError(error);
    }
    if (!featuresEnabled) {
      this.host.emit({
        type: "pull_request_timeline_response",
        payload: {
          cwd,
          prNumber,
          items: [],
          truncated: false,
          error: {
            kind: "unknown",
            message: `${getForgeDefinitionOrNeutral(forge).displayName} CLI is unavailable or not authenticated`,
          },
          requestId,
          githubFeaturesEnabled: false,
          ...(probeAuthState ? { authState: probeAuthState } : {}),
        },
      });
      return;
    }

    try {
      const timeline = await service.getPullRequestTimeline({
        cwd,
        prNumber,
        repoOwner,
        repoName,
      });
      this.host.emit({
        type: "pull_request_timeline_response",
        payload: {
          cwd,
          prNumber: timeline.prNumber,
          items: timeline.items.map(toPullRequestTimelinePayloadItem),
          truncated: timeline.truncated,
          error: timeline.error,
          requestId,
          githubFeaturesEnabled: true,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "pull_request_timeline_response",
        payload: {
          cwd,
          prNumber,
          items: [],
          truncated: false,
          error: {
            kind: "unknown",
            message: error instanceof Error ? error.message : String(error),
          },
          requestId,
          // A non-auth failure (timeout, API error) must keep reading as
          // "features enabled" for old clients that only understand the
          // boolean, or they render an auth blank instead of this error.
          githubFeaturesEnabled: !isForgeAuthError(error),
          authState: isForgeAuthError(error) ? forgeAuthStateFromError(error) : "error",
        },
      });
    }
  }

  async handleCheckoutForgeGetCheckDetailsRequest(
    msg: Extract<
      SessionInboundMessage,
      {
        type:
          | "checkout.forge.get_check_details.request"
          | "checkout.github.get_check_details.request";
      }
    >,
  ): Promise<void> {
    const { cwd, repoOwner, repoName, checkRunId, workflowRunId, changeRequestNumber, requestId } =
      msg;
    const responseType =
      msg.type === "checkout.forge.get_check_details.request"
        ? "checkout.forge.get_check_details.response"
        : "checkout.github.get_check_details.response";

    try {
      // The payload schema keeps checkRunId and workflowRunId optional (a Gitea
      // Actions run has no check-run id; forge adapters may also route by
      // changeRequestNumber),
      // but a request that addresses no check at all is not actionable — reject
      // it here with a clear message instead of failing deep in an adapter. The
      // schema itself cannot enforce this: it is a discriminated-union member, so
      // a refine would turn it into a ZodEffects and break the union.
      if (checkRunId === undefined && workflowRunId === undefined) {
        throw new Error(
          "Check details request must address a check by checkRunId or workflowRunId",
        );
      }
      const { service } = await this.requireForgeService(cwd);
      const details = await service.getCheckDetails({
        cwd,
        repoOwner,
        repoName,
        checkRunId,
        workflowRunId,
        changeRequestNumber,
      });
      this.host.emit({
        type: responseType,
        payload: {
          cwd,
          success: true,
          details,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: responseType,
        payload: {
          cwd,
          success: false,
          details: null,
          error: {
            code: "UNKNOWN",
            message: error instanceof Error ? error.message : String(error),
          },
          requestId,
        },
      });
    }
  }

  async handleForgeSearchRequest(
    msg: Extract<SessionInboundMessage, { type: "forge.search.request" | "github_search_request" }>,
  ): Promise<void> {
    const { cwd, query, limit, kinds, requestId } = msg;

    try {
      const resolvedCwd = expandTilde(cwd);
      // COMPAT(githubSearchRpc): the legacy github_search RPC is GitHub by
      // definition; forge.search.* shipped in v0.2.0-beta.1 and resolves the
      // cwd's forge. Remove after 2027-01-17 once the supported client floor
      // is >= v0.2.0.
      const resolvedForge =
        msg.type === "github_search_request"
          ? { forge: "github", service: this.github }
          : await this.resolveForgeService(resolvedCwd);
      if (!resolvedForge) {
        if (msg.type === "github_search_request") {
          this.host.emit({
            type: "github_search_response",
            payload: {
              items: [],
              featuresEnabled: false,
              authState: "no_remote",
              githubFeaturesEnabled: false,
              error: null,
              requestId,
            },
          });
          return;
        }
        this.host.emit({
          type: "forge.search.response",
          payload: {
            items: [],
            authState: "no_remote",
            error: null,
            requestId,
          },
        });
        return;
      }
      const { forge, service } = resolvedForge;
      const result = await service.searchIssuesAndPrs({
        cwd: resolvedCwd,
        query,
        limit,
        kinds,
      });
      const items = result.items.map((item) =>
        Object.assign({}, item, { forge: item.forge ?? forge }),
      );
      if (msg.type === "github_search_request") {
        const featuresEnabled = result.featuresEnabled ?? result.githubFeaturesEnabled ?? true;
        const authState =
          result.authState ?? (featuresEnabled ? "authenticated" : "unauthenticated");
        this.host.emit({
          type: "github_search_response",
          payload: {
            items: toLegacyGithubSearchItems(items),
            featuresEnabled,
            authState,
            githubFeaturesEnabled: featuresEnabled,
            error: null,
            requestId,
          },
        });
        return;
      }
      this.host.emit({
        type: "forge.search.response",
        payload: {
          items,
          authState: result.authState,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      const resolvedCwd = expandTilde(cwd);
      const authState = await this.resolveAuthStateForError(resolvedCwd, error);
      if (msg.type === "github_search_request") {
        this.host.emit({
          type: "github_search_response",
          payload: {
            items: [],
            featuresEnabled: false,
            authState,
            githubFeaturesEnabled: false,
            error: error instanceof Error ? error.message : String(error),
            requestId,
          },
        });
        return;
      }
      this.host.emit({
        type: "forge.search.response",
        payload: {
          items: [],
          authState,
          error: error instanceof Error ? error.message : String(error),
          requestId,
        },
      });
    }
  }

  cleanup(): void {
    this.lastStatusUpdates.clear();
  }
}

type CheckoutStatusUpdatePayload = ReturnType<typeof buildCheckoutStatusPayloadFromSnapshot> & {
  prStatus: ReturnType<typeof buildCheckoutPrStatusPayloadFromSnapshot>;
};

type CheckoutPrCheck = NonNullable<
  CheckoutStatusUpdatePayload["prStatus"]["status"]
>["checks"][number];

interface LastEmittedStatusUpdate {
  snapshot: WorkspaceGitRuntimeSnapshot;
  payload: CheckoutStatusUpdatePayload;
}

function matchesEmittedStatusUpdate(
  prev: CheckoutStatusUpdatePayload,
  snapshot: WorkspaceGitRuntimeSnapshot,
): boolean {
  if (!matchesEmittedGitStatus(prev, snapshot)) return false;
  return matchesEmittedPrStatus(prev.prStatus, snapshot.forge);
}

function matchesEmittedGitStatus(
  prev: CheckoutStatusUpdatePayload,
  snapshot: WorkspaceGitRuntimeSnapshot,
): boolean {
  const git = snapshot.git;
  if (!git.isGit) {
    return !prev.isGit;
  }
  if (!prev.isGit) return false;
  return (
    matchesGitCoreFields(prev, git) &&
    headShortShaEquals(prev.headShortSha, git.headSha) &&
    conflictsEqual(prev, git.conflictedCount) &&
    fetchStateEqual(prev.fetchState, snapshot.fetchState) &&
    matchesGitRefFields(prev, git) &&
    matchesGitRemoteFields(prev, git) &&
    aheadBehindEqual(prev.aheadBehind, git.aheadBehind ?? null) &&
    baseRefBranchEqual(prev.baseRefBranch, git.baseRefBranch) &&
    forgeWebEqual(prev.forgeWeb, snapshot.forgeWeb)
  );
}

const SHORT_SHA_LENGTH = 7;

function headShortShaEquals(
  prevShortSha: string | null | undefined,
  nextHeadSha: string | null | undefined,
): boolean {
  if (nextHeadSha == null) return prevShortSha === null;
  if (prevShortSha == null) return false;
  const expectedLen = nextHeadSha.length < SHORT_SHA_LENGTH ? nextHeadSha.length : SHORT_SHA_LENGTH;
  if (prevShortSha.length !== expectedLen) return false;
  for (let i = 0; i < expectedLen; i++) {
    if (prevShortSha.charCodeAt(i) !== nextHeadSha.charCodeAt(i)) return false;
  }
  return true;
}

function conflictsEqual(
  prev: GitCheckoutStatusPayload,
  conflictedCount: number | undefined,
): boolean {
  if (conflictedCount === undefined) {
    return prev.conflictedCount === undefined && prev.hasConflicts === undefined;
  }
  return (
    prev.hasConflicts === (conflictedCount > 0) &&
    jsonOptionalNumberEquals(prev.conflictedCount, conflictedCount)
  );
}

function fetchStateEqual(
  a: GitCheckoutStatusPayload["fetchState"],
  b: WorkspaceGitRuntimeSnapshot["fetchState"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return (
    a.status === b.status &&
    a.lastFetchedAt === b.lastFetchedAt &&
    a.lastError === b.lastError
  );
}

type GitCheckoutStatusPayload = Extract<CheckoutStatusUpdatePayload, { isGit: true }>;

function matchesGitCoreFields(
  prev: GitCheckoutStatusPayload,
  git: WorkspaceGitRuntimeSnapshot["git"],
): boolean {
  return (
    prev.isPaseoOwnedWorktree === git.isPaseoOwnedWorktree &&
    prev.isDirty === git.isDirty &&
    prev.currentBranch === (git.currentBranch ?? null) &&
    prev.repoRoot === git.repoRoot &&
    prev.mainRepoRoot === git.mainRepoRoot &&
    prev.worktreeRelativeCwd === git.worktreeRelativeCwd
  );
}

function matchesGitRefFields(
  prev: GitCheckoutStatusPayload,
  git: WorkspaceGitRuntimeSnapshot["git"],
): boolean {
  return (
    prev.baseRef === (git.baseRef ?? null) &&
    prev.baseRefExact === git.baseRefExact &&
    prev.comparisonBaseRef === git.comparisonBaseRef &&
    prev.defaultBaseRef === git.defaultBaseRef &&
    prev.upstreamRef === (git.upstreamRef ?? null) &&
    prev.upstreamState === git.upstreamState &&
    jsonNullableNumberEquals(prev.aheadOfOrigin, git.aheadOfOrigin ?? null) &&
    jsonNullableNumberEquals(prev.behindOfOrigin, git.behindOfOrigin ?? null)
  );
}

function matchesGitRemoteFields(
  prev: GitCheckoutStatusPayload,
  git: WorkspaceGitRuntimeSnapshot["git"],
): boolean {
  return (
    prev.hasRemote === git.hasRemote &&
    prev.pullRemote === git.pullRemote &&
    prev.pushRemote === git.pushRemote &&
    prev.firstPushRemote === git.firstPushRemote &&
    prev.remoteUrl === git.remoteUrl
  );
}

function aheadBehindEqual(
  a: { ahead: number; behind: number } | null,
  b: { ahead: number; behind: number } | null,
): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return jsonNullableNumberEquals(a.ahead, b.ahead) && jsonNullableNumberEquals(a.behind, b.behind);
}

function baseRefBranchEqual(
  a: GitCheckoutStatusPayload["baseRefBranch"],
  b: WorkspaceGitRuntimeSnapshot["git"]["baseRefBranch"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.branch === b.branch && a.remote === b.remote && a.isCurrent === b.isCurrent;
}

function forgeWebEqual(
  a: GitCheckoutStatusPayload["forgeWeb"],
  b: WorkspaceGitRuntimeSnapshot["forgeWeb"],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.host === b.host && a.referenceRepository === b.referenceRepository;
}

function matchesEmittedPrStatus(
  prevPr: CheckoutStatusUpdatePayload["prStatus"],
  forgeState: WorkspaceGitRuntimeSnapshot["forge"],
): boolean {
  const nextForge = forgeState.forge || undefined;
  const prevForge = prevPr.forge || undefined;
  if (
    prevPr.githubFeaturesEnabled !== forgeState.featuresEnabled ||
    prevPr.authState !== forgeState.authState ||
    prevForge !== nextForge
  ) {
    return false;
  }

  if (!prErrorsEqual(prevPr.error, forgeState.error)) {
    return false;
  }

  const prevStatus = prevPr.status;
  const nextPr = forgeState.pullRequest;
  if (prevStatus === null) {
    return nextPr === null;
  }
  if (nextPr === null) return false;

  return (
    matchesPrIdentityFields(prevStatus, nextPr, nextForge) &&
    matchesPrStateFields(prevStatus, nextPr) &&
    matchesProjectedProjectPath(prevStatus.projectPath, nextPr) &&
    matchesPrChecks(prevStatus.checks ?? [], nextPr.checks) &&
    matchesForgeSpecific(prevStatus.forgeSpecific, nextPr.forgeSpecific)
  );
}

type CheckoutPrPayloadStatus = NonNullable<CheckoutStatusUpdatePayload["prStatus"]["status"]>;
type SnapshotPullRequest = NonNullable<WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]>;

function prErrorsEqual(
  prevError: CheckoutStatusUpdatePayload["prStatus"]["error"],
  nextError: WorkspaceGitRuntimeSnapshot["forge"]["error"],
): boolean {
  if (prevError === null) return nextError === null;
  return nextError !== null && prevError.message === nextError.message;
}

function matchesPrIdentityFields(
  prevStatus: CheckoutPrPayloadStatus,
  nextPr: SnapshotPullRequest,
  nextForge: string | undefined,
): boolean {
  const prevStatusForge = prevStatus.forge || undefined;
  return (
    prevStatusForge === nextForge &&
    jsonOptionalNumberEquals(prevStatus.number, nextPr.number) &&
    prevStatus.url === nextPr.url &&
    prevStatus.title === nextPr.title &&
    prevStatus.repoOwner === nextPr.repoOwner &&
    prevStatus.repoName === nextPr.repoName &&
    prevStatus.baseRefName === nextPr.baseRefName &&
    prevStatus.headRefName === nextPr.headRefName
  );
}

function matchesPrStateFields(
  prevStatus: CheckoutPrPayloadStatus,
  nextPr: SnapshotPullRequest,
): boolean {
  return (
    prevStatus.state === nextPr.state &&
    prevStatus.isMerged === nextPr.isMerged &&
    prevStatus.isDraft === (nextPr.isDraft ?? false) &&
    prevStatus.mergeable === (nextPr.mergeable ?? "UNKNOWN") &&
    prevStatus.checksStatus === nextPr.checksStatus &&
    prevStatus.reviewDecision === nextPr.reviewDecision
  );
}

function matchesPrChecks(
  prevChecks: readonly CheckoutPrCheck[],
  nextChecks: SnapshotPullRequest["checks"],
): boolean {
  if (nextChecks === undefined) {
    return prevChecks.length === 0;
  }
  return pullRequestChecksEqual(prevChecks, nextChecks);
}

function matchesForgeSpecific(prevForgeSpecific: unknown, nextForgeSpecific: unknown): boolean {
  if (prevForgeSpecific === nextForgeSpecific) return true;
  if (!prevForgeSpecific || !nextForgeSpecific) {
    return !prevForgeSpecific && !nextForgeSpecific;
  }
  return jsonValuesEqual(prevForgeSpecific, nextForgeSpecific);
}

function matchesProjectedProjectPath(
  prevProjectPath: string | undefined,
  nextPr: SnapshotPullRequest,
): boolean {
  if (nextPr.projectPath) {
    return prevProjectPath === nextPr.projectPath;
  }
  const owner = nextPr.repoOwner;
  const repo = nextPr.repoName;
  if (owner && repo) {
    return (
      prevProjectPath !== undefined &&
      prevProjectPath.length === owner.length + 1 + repo.length &&
      prevProjectPath.charCodeAt(owner.length) === 47 &&
      prevProjectPath.startsWith(owner) &&
      prevProjectPath.endsWith(repo)
    );
  }
  return prevProjectPath === undefined;
}

function pullRequestChecksEqual(
  a: readonly CheckoutPrCheck[],
  b: readonly CheckoutPrCheck[],
): boolean {
  if (a === b) return true;
  const len = a.length;
  if (len !== b.length) return false;
  for (let i = 0; i < len; i++) {
    const itemA = a[i];
    const itemB = b[i];
    if (itemA === itemB) continue;
    if (
      itemA === undefined ||
      itemB === undefined ||
      itemA.name !== itemB.name ||
      itemA.status !== itemB.status ||
      itemA.url !== itemB.url ||
      itemA.workflow !== itemB.workflow ||
      itemA.duration !== itemB.duration ||
      !jsonOptionalNumberEquals(itemA.checkRunId, itemB.checkRunId) ||
      !jsonOptionalNumberEquals(itemA.workflowRunId, itemB.workflowRunId) ||
      !optionalStringArraysEqual(itemA.traits, itemB.traits)
    ) {
      return false;
    }
  }
  return true;
}

function optionalStringArraysEqual(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function jsonNullableNumberEquals(a: number | null, b: number | null): boolean {
  if (a === b) return true;
  return (a === null || !Number.isFinite(a)) && (b === null || !Number.isFinite(b));
}

function jsonOptionalNumberEquals(a: number | undefined, b: number | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  return !Number.isFinite(a) && !Number.isFinite(b);
}

function isJsonNullLike(value: unknown): boolean {
  return value === null || (typeof value === "number" && !Number.isFinite(value));
}

function isJsonOmitted(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) {
    return isJsonNullLike(a) && isJsonNullLike(b);
  }
  const typeA = typeof a;
  const typeB = typeof b;
  if (typeA === "number" && typeB === "number") {
    return !Number.isFinite(a) && !Number.isFinite(b);
  }
  if (typeA !== "object" || typeB !== "object") {
    return false;
  }

  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aHasToJson = typeof aObj.toJSON === "function";
  const bHasToJson = typeof bObj.toJSON === "function";
  if (aHasToJson || bHasToJson) {
    const aJson = aHasToJson ? (aObj.toJSON as () => unknown)() : a;
    const bJson = bHasToJson ? (bObj.toJSON as () => unknown)() : b;
    return jsonValuesEqual(aJson, bJson);
  }

  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray || bIsArray) {
    return aIsArray && bIsArray && jsonArraysEqual(a, b);
  }

  return jsonObjectsEqual(aObj, bObj);
}

function jsonArraysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const elemA = a[i];
    const elemB = b[i];
    if (elemA === elemB) continue;
    const nullA = isJsonNullLike(elemA) || isJsonOmitted(elemA);
    const nullB = isJsonNullLike(elemB) || isJsonOmitted(elemB);
    if (nullA || nullB) {
      if (nullA && nullB) continue;
      return false;
    }
    if (!jsonValuesEqual(elemA, elemB)) return false;
  }
  return true;
}

function jsonObjectsEqual(aObj: Record<string, unknown>, bObj: Record<string, unknown>): boolean {
  let countA = 0;
  for (const key in aObj) {
    if (!Object.prototype.hasOwnProperty.call(aObj, key)) continue;
    const valA = aObj[key];
    if (isJsonOmitted(valA)) continue;
    countA++;
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    const valB = bObj[key];
    if (isJsonOmitted(valB)) return false;
    if (!jsonValuesEqual(valA, valB)) return false;
  }

  let countB = 0;
  for (const key in bObj) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) continue;
    if (isJsonOmitted(bObj[key])) continue;
    countB++;
  }

  return countA === countB;
}

type PullRequestTimelinePayload = Extract<
  SessionOutboundMessage,
  { type: "pull_request_timeline_response" }
>["payload"];
type PullRequestTimelinePayloadItem = PullRequestTimelinePayload["items"][number];

function isValidPullRequestTimelineIdentity(options: {
  prNumber: number;
  repoOwner: string;
  repoName: string;
}): boolean {
  if (!Number.isInteger(options.prNumber) || options.prNumber <= 0) {
    return false;
  }
  return isValidGitHubRepoSegment(options.repoOwner) && isValidGitHubRepoSegment(options.repoName);
}

function isValidGitHubRepoSegment(value: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(value);
}

function toPullRequestTimelinePayloadItem(
  item: PullRequestTimelineItem,
): PullRequestTimelinePayloadItem {
  return item;
}
