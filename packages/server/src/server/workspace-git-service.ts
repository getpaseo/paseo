import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { LRUCache } from "lru-cache";
import { CheckoutDiffCache } from "./checkout-diff-cache.js";
import { readWorktreeAdminStamp, worktreeListCacheKey } from "./worktree-admin-stamp.js";
import pLimit from "p-limit";
import type pino from "pino";
import type {
  ForgeWeb,
  ProjectCheckoutLitePayload,
  WorkspacePrStatusEntry,
  WorkspacePrStatusRefreshResult,
} from "@getpaseo/protocol/messages";
import { normalizeCheckoutPrStatusPayload } from "./checkout/status-projection.js";
import { withTimeout } from "../utils/promise-timeout.js";
import { parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import {
  createGitMetadataReader,
  isReftableRepository,
  resolveGitCommonDir,
  type GitMetadataReader,
} from "../git-metadata/index.js";
import type { CheckoutReadSession } from "../utils/checkout-read-session.js";
import type {
  CheckoutContext,
  CheckoutCoverageState,
  CheckoutIdentity,
  UpstreamState,
} from "../utils/checkout-git.js";
import {
  type BranchCheckoutResolution,
  type BranchSuggestion,
  type CheckoutSnapshotFacts,
  type KnownMergeBase,
  type CheckoutDiffCompare,
  type CheckoutDiffResult,
  configuredUpstreamRef,
  getCheckoutDiff,
  getCheckoutRefDerivedState,
  getCheckoutSnapshotFacts,
  getCheckoutShortstat,
  getCheckoutIdentity,
  getCheckoutStatus,
  getCheckoutWorktreeState,
  getPullRequestStatus,
  forgeAuthStateFromError,
  isCheckoutPrLookupUnavailable,
  isForgeAuthError,
  projectUpstreamStatus,
  hasOriginRemote,
  listBranchSuggestions,
  readCheckoutCoverageState,
  readGitMetadataStatStamp,
  resolveBranchCheckout,
  resolveAbsoluteGitDir,
} from "../utils/checkout-git.js";
import type {
  ForgeAuthState,
  ForgeService,
  ForgeSpecificStatusFacts,
  PullRequestCheck,
  PullRequestMergeable,
} from "../services/forge-service.js";
import { createForgeService } from "../services/forge-registry.js";
import { createGitHubService } from "../services/github-service.js";
import {
  createForgeResolver,
  type ForgeResolution,
  type ForgeResolver,
} from "../services/forge-resolver.js";
import { parseGitRevParsePath } from "../utils/git-rev-parse-path.js";
import {
  areEquivalentPaths,
  createPathContainmentMatcher,
  isPathInsideRoot,
  looksLikeDefiniteWindowsPath,
} from "../utils/path.js";
import {
  createRunGitCommand,
  type GitCommandRunnerOptions,
  runGitCommand,
  type RunGitCommand,
} from "../utils/run-git-command.js";
import { withManagedGitDiscoveryCeiling } from "../utils/managed-workspace.js";
import type { GitProcessPriority } from "../utils/git-process-scheduler.js";
import { GitObservationPaths } from "./git-observation-paths.js";
import { branchNameFromRef } from "../utils/worktree-metadata.js";
import {
  isConventionalDefaultBranch,
  type CheckoutBaseBranch,
} from "../utils/worktree-base-ref.js";
import { listPaseoWorktrees, type PaseoWorktreeInfo } from "../utils/worktree.js";
import { READ_ONLY_GIT_ENV } from "./checkout-git-utils.js";
import { classifyGitMetadataPath, getPrunedGitMetadataPaths } from "./git-metadata-event-rules.js";
import {
  changedBranchSections,
  readSharedGitConfig,
  type GitConfigSections,
} from "./git-config-sections.js";
import {
  collectRemoteRefParentPrefixes,
  deleteAncestorPrefixes,
  isRemoteHeadRef,
  remoteRefShapeExplainedByChanges,
  workspaceUsesRemoteBranchRef,
  type RemoteRefExistenceChange,
} from "./workspace-git-remote-ref-routing.js";
import {
  collectWorkspaceGitRemoteRefs,
  diffWorkspaceGitRefs,
  fetchWorkspaceGitRemote,
  isGitFetchAuthError,
  tryReadWorkspaceGitRefs,
  type WorkspaceGitFetchResult,
  type WorkspaceGitFetchObserver,
  type WorkspaceGitFetchOptions,
  type WorkspaceGitRemoteRefChange,
} from "./workspace-git-fetch.js";
import { deriveProjectSlug } from "./workspace-git-metadata.js";
import {
  type FileChange,
  type FileObserverDiagnostics,
  type FileObserverCallback,
  type FileObserver,
  type FileObserverOptions,
  type FileObserverSubscription,
  type SubscribeToFileChanges,
  createFileObserver,
  FileObservationLimitError,
} from "./file-observer/index.js";
import {
  forgeWebForResolution,
  resolveForgeWebReference,
  type ForgeWebEntry,
} from "./forge-web.js";
import type { SshHostnameResolver } from "../utils/ssh-hostname.js";
import { checkoutLiteFromGitSnapshot } from "./workspace-registry-model.js";
import { createWatcherLivenessCanary } from "./watcher-liveness-canary.js";

const WORKSPACE_GIT_WATCH_DEBOUNCE_MS = 1_000;
// A target outlives its last listener this long, so a reconnecting client reuses its snapshot
// and watchers instead of re-reading every checkout.
const WORKSPACE_GIT_RELEASE_GRACE_MS = 90_000;
export const BACKGROUND_GIT_FETCH_INTERVAL_MS = 180_000;
export const BACKGROUND_GIT_FETCH_MAX_BACKOFF_MS = 3_600_000;
const FETCH_METADATA_ECHO_TTL_MS = 5_000;
const PACKED_REFS_LOOSE_PRUNE_WINDOW_MS = 2_000;
export const WORKSPACE_GIT_OBSERVATION_REENSURE_INTERVAL_MS = 60_000;
const FORGE_PR_STATUS_POLL_FAST_INTERVAL_MS = 20_000;
const FORGE_PR_STATUS_POLL_SLOW_INTERVAL_MS = 120_000;
const FORGE_PR_STATUS_POLL_ERROR_BACKOFF_CAP_MS = 300_000;
const PR_STATUS_STALE_AFTER_MS = FORGE_PR_STATUS_POLL_SLOW_INTERVAL_MS * 2;
const PR_STATUS_REFRESH_COOLDOWN_MS = 5_000;
const PR_STATUS_REFRESH_TIMEOUT_MS = 15_000;
const DEGRADED_GIT_POLL_INTERVAL_MS = 5_000;
// Degraded polling shells out a full Git refresh per tick, and the repositories that defeat the
// recursive watcher are the ones where that refresh is expensive. At a fixed cadence the daemon
// therefore burns a core forever on a workspace nobody has touched. Double the gap after every
// tick that produced an identical snapshot, and drop back to the base interval as soon as one
// does not. Explicit reads still force a refresh, so this only bounds background discovery of
// changes made outside Paseo.
const DEGRADED_GIT_POLL_MAX_INTERVAL_MS = 60_000;
// A dependency install creates directories for minutes. Collapse the burst into
// a couple of `git ls-files` runs rather than one per event.
const WORKING_TREE_IGNORE_REFRESH_QUIET_MS = 300;
const WORKING_TREE_IGNORE_REFRESH_MAX_DELAY_MS = 2_000;
// `knownDirectories` is a memoisation of the fast path in
// `noteWorkingTreeDirectories`, not authoritative state — every entry is
// rediscoverable from a later watcher event under the same path. Deletion
// handling (`removeDeletedKnownDirectories`) keeps it close to the live
// directory count, but this cap is the backstop for what that cannot cover
// (a missed or coalesced delete event, a backend quirk): clearing the whole
// set outright on overflow is always safe, since the only cost is one extra
// `git ls-files` refresh the next time a directory under this root is
// touched again. Set well below `MAX_TRACKED_ENTRIES` (250_000, the
// native-recursive.ts cap on combined file+directory entries per watched
// root) because directories are a minority of any tracked tree, and the
// observer itself already fails into polling before a single root's
// combined entry count could approach that cap.
const WORKING_TREE_KNOWN_DIRECTORIES_MAX = 50_000;
// Keep whole workspace pipelines below the lower-level Git process pool so daemon control work
// retains subprocess and event-loop headroom during large workspace reconciliation bursts.
export const WORKSPACE_GIT_REFRESH_CONCURRENCY = 4;
const PR_STATUS_REFRESH_MAX_PENDING = WORKSPACE_GIT_REFRESH_CONCURRENCY * 4;
export const WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY = 2;
export const WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS = 10_000;
const WATCH_RECOVERY_BASE_DELAY_MS = 30_000;
// Giving up permanently leaves polling as the only behaviour until a daemon
// restart, which kills running agents. Back off, but keep trying.
const WATCH_RECOVERY_MAX_DELAY_MS = 300_000;
const WATCH_RECOVERY_MAX_BACKOFF_STEPS = 4;
// A startup scan that missed the subscribe deadline on a CPU-starved host misses it again on the
// next attempt, and every attempt repeats the full scan. Consecutive setup timeouts therefore
// keep doubling the recovery delay past the ladder cap, up to an hour.
const WATCH_SETUP_TIMEOUT_RECOVERY_MAX_DELAY_MS = 3_600_000;
const WATCH_SETUP_TIMEOUT_CACHE_MAX = 1_024;
// Auxiliary reads may reuse cached values within this window; snapshots do not expire on read.
const WORKSPACE_GIT_AUXILIARY_READ_TTL_MS = 15_000;
// Non-forced refresh triggers share this minimum gap to absorb watcher/self-heal bursts; force bypasses it.
const WORKSPACE_GIT_INTERNAL_MIN_GAP_MS = 2_000;
// Small values (booleans, short strings, small arrays); generous cap.
const WORKSPACE_GIT_AUXILIARY_CACHE_MAX = 256;
// Retain the last-known snapshot after a target ages past the 90s warm release grace so
// reconnects serve stale-while-revalidate instead of blocking on cold Git bursts.
const WORKSPACE_GIT_RETAINED_SNAPSHOT_MAX = 2_000;

export function computeBackgroundGitFetchDelayMs(consecutiveErrors: number): number {
  if (consecutiveErrors <= 0) {
    return BACKGROUND_GIT_FETCH_INTERVAL_MS;
  }
  return Math.min(
    BACKGROUND_GIT_FETCH_INTERVAL_MS * 2 ** Math.min(consecutiveErrors, 5),
    BACKGROUND_GIT_FETCH_MAX_BACKOFF_MS,
  );
}

function mergeSets<T>(
  left: ReadonlySet<T>,
  right: ReadonlySet<T>,
): { merged: Set<T>; added: boolean } {
  const merged = new Set(left);
  let added = false;
  for (const value of right) {
    if (!merged.has(value)) {
      merged.add(value);
      added = true;
    }
  }
  return { merged, added };
}

export function getWorkspaceGitObservationReensurePhaseMs(cwd: string): number {
  return (
    createHash("sha256").update(cwd).digest().readUInt32BE(0) %
    WORKSPACE_GIT_OBSERVATION_REENSURE_INTERVAL_MS
  );
}

// Kept for local diagnostic fixtures that only use the stable phase calculation.
export const getWorkspaceGitSelfHealPhaseMs = getWorkspaceGitObservationReensurePhaseMs;

export interface WorkspaceGitRuntimeSnapshot {
  cwd: string;
  git: {
    isGit: boolean;
    repoRoot: string | null;
    mainRepoRoot: string | null;
    worktreeRelativeCwd: string | null;
    currentBranch: string | null;
    headSha?: string;
    remoteUrl: string | null;
    isPaseoOwnedWorktree: boolean;
    isDirty: boolean | null;
    baseRef: string | null;
    baseRefExact?: string | null;
    comparisonBaseRef?: string | null;
    defaultBaseRef: string | null;
    baseRefBranch: CheckoutBaseBranch | null;
    aheadBehind: { ahead: number; behind: number } | null;
    upstreamRef: string | null;
    aheadOfOrigin: number | null;
    behindOfOrigin: number | null;
    upstreamState: UpstreamState;
    hasRemote: boolean;
    pullRemote: string | null;
    pushRemote: string | null;
    firstPushRemote: string | null;
    diffStat: { additions: number; deletions: number } | null;
  };
  forge: {
    featuresEnabled: boolean;
    authState: ForgeAuthState;
    /**
     * Forge resolved for this workspace from its remote — including the per-host
     * probe, so self-managed GitLab hosts (no "gitlab" in the name) are labeled
     * correctly. The wire projection prefers this over the bare name heuristic.
     */
    forge?: string;
    pullRequest: {
      number?: number;
      repoOwner?: string;
      repoName?: string;
      projectPath?: string;
      url: string;
      title: string;
      state: string;
      baseRefName: string;
      headRefName: string;
      headSha?: string;
      isMerged: boolean;
      isDraft?: boolean;
      mergeable?: PullRequestMergeable;
      checks?: PullRequestCheck[];
      checksStatus?: "none" | "pending" | "success" | "failure";
      reviewDecision?: "approved" | "changes_requested" | "pending" | null;
      forgeSpecific?: ForgeSpecificStatusFacts;
    } | null;
    error: { message: string } | null;
  };
  /** Absent when the remote resolves to no forge. */
  forgeWeb?: ForgeWeb;
}

export type WorkspaceGitLocalSnapshot = Pick<
  WorkspaceGitRuntimeSnapshot,
  "cwd" | "git" | "forgeWeb"
>;

type CachedWorkspacePrStatus = Omit<WorkspacePrStatusEntry, "workspaceId">;
export const EMPTY_WORKSPACE_PR_STATUS: Readonly<CachedWorkspacePrStatus> = Object.freeze({
  state: "pending",
  status: null,
  forge: null,
  authState: null,
  updatedAt: null,
  stale: false,
  refreshing: false,
  error: null,
});

type WorkspacePrRefreshOutcome = Omit<WorkspacePrStatusRefreshResult, "entry" | "requestId">;

interface PublishedForgeStatus {
  snapshot: WorkspaceGitRuntimeSnapshot;
  forge: string | null;
  authState: ForgeAuthState | null;
  updatedAtMs: number | null;
  pullRequest: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"];
  error: string | null;
}

export function snapshotHasForgeLookup(snapshot: WorkspaceGitRuntimeSnapshot): boolean {
  const isGitRepo = snapshot.git.isGit;
  const hasBranch = Boolean(snapshot.git.currentBranch);
  const remoteUrl = snapshot.git.remoteUrl;
  if (!isGitRepo || !hasBranch || !remoteUrl) {
    return false;
  }
  return Boolean(parseGitRemoteLocation(remoteUrl)?.host);
}

/**
 * Returns true when `snapshot` carries an authoritative Forge result without a transient lookup
 * error, or when the snapshot requires no Forge lookup (non-Git, detached HEAD, or local remote).
 *
 * Explicit auth/CLI states (`unauthenticated`, `cli_missing`) count as loaded so idle workspaces
 * do not repeatedly invoke a missing or signed-out CLI. Transient errors (`forge.error !== null`
 * or `authState === "error"`) return false so they never poison daemon-wide hydration state.
 */
export function snapshotHasLoadedForge(snapshot: WorkspaceGitRuntimeSnapshot): boolean {
  if (!snapshotHasForgeLookup(snapshot)) {
    return true;
  }
  if (snapshot.forge.error !== null) {
    return false;
  }
  return snapshot.forge.authState !== "no_remote" && snapshot.forge.authState !== "error";
}

export interface WorkspaceGitService {
  readPrStatus(cwd: string): CachedWorkspacePrStatus;
  refreshPrStatus(cwd: string): Promise<WorkspacePrRefreshOutcome>;

  registerWorkspace(
    params: { cwd: string },
    listener: WorkspaceGitListener,
  ): WorkspaceGitSubscription;

  /**
   * Subscribes to lightweight Forge PR/check polling for `cwd` without installing working-tree,
   * `.git` metadata, or background fetch watchers. Composes idempotently with `registerWorkspace`.
   */
  observeForge(params: { cwd: string }, listener: WorkspaceGitListener): WorkspaceGitSubscription;

  /** Publishes computed snapshot changes independently of workspace UI subscriptions. */
  onSnapshotUpdated(listener: WorkspaceGitSnapshotUpdatedListener): WorkspaceGitSubscription;
  /** Publishes cwd invalidations when unwatched state may have changed externally. */
  onSnapshotInvalidated(listener: (cwd: string) => void): WorkspaceGitSubscription;
  getCheckout(
    cwd: string,
    options?: WorkspaceGitCheckoutReadOptions,
  ): Promise<ProjectCheckoutLitePayload>;
  /** Local Git state (+ sync URL-derived forgeWeb). Never invokes forge CLIs. */
  getGitSnapshot(
    cwd: string,
    options?: WorkspaceGitLocalSnapshotOptions,
  ): Promise<WorkspaceGitLocalSnapshot>;
  /** Full runtime snapshot; callers must declare `includeForge` explicitly (no default). */
  getSnapshot(
    cwd: string,
    options: WorkspaceGitSnapshotOptions,
  ): Promise<WorkspaceGitRuntimeSnapshot>;
  resolveForge(cwd: string): Promise<ForgeResolution | null>;
  getCheckoutDiff(
    cwd: string,
    options: CheckoutDiffCompare,
    readOptions?: WorkspaceGitReadOptions,
  ): Promise<CheckoutDiffResult>;
  validateBranchRef(
    cwd: string,
    ref: string,
    options?: WorkspaceGitReadOptions,
  ): Promise<WorkspaceGitBranchValidationResult>;
  hasLocalBranch(cwd: string, branch: string, options?: WorkspaceGitReadOptions): Promise<boolean>;
  suggestBranchesForCwd(
    cwd: string,
    options?: WorkspaceGitBranchSuggestionsOptions,
    readOptions?: WorkspaceGitReadOptions,
  ): Promise<WorkspaceGitBranchSuggestion[]>;
  listStashes(
    cwd: string,
    options?: WorkspaceGitStashListOptions,
    readOptions?: WorkspaceGitReadOptions,
  ): Promise<WorkspaceGitStashEntry[]>;
  listWorktrees(
    cwdOrRepoRoot: string,
    options?: WorkspaceGitReadOptions,
  ): Promise<WorkspaceGitWorktreeInfo[]>;
  invalidateWorktrees(): void;
  getProjectSlug(cwd: string, options?: WorkspaceGitReadOptions): Promise<string>;
  resolveRepoRoot(cwd: string, options?: WorkspaceGitReadOptions): Promise<string>;
  resolveRepoRemoteUrl(cwd: string, options?: WorkspaceGitReadOptions): Promise<string | null>;
  refresh(cwd: string, options?: { priority?: "normal" | "high" }): Promise<void>;
  requestWorkingTreeWatch(
    cwd: string,
    onChange: () => void,
  ): Promise<{ repoRoot: string | null; unsubscribe: () => void }>;
  scheduleRefreshForCwd(cwd: string): void;
  onWorkspaceStateMayHaveChanged(cwd: string): void;
  /** Marks an unwatched cwd stale without spawning Git/Forge commands while disconnected. */
  markUnwatchedStateStale(cwd: string): void;
  invalidateForge(cwd: string): void;
  getMetrics(): WorkspaceGitServiceMetrics;
  dispose(): Promise<void>;
}

export interface WorkspaceGitServiceMetrics {
  workspaceTargetCount: number;
  workspaceListenerCount: number;
  forgeListenerCount: number;
  repositoryTargetCount: number;
  repositoryWorkspaceLinkCount: number;
  workingTreeWatchTargetCount: number;
  workingTreeWatchListenerCount: number;
  workspaceObservationSetupInFlightCount: number;
  workingTreeWatchSetupInFlightCount: number;
  workspaceRefreshInFlightCount: number;
  workspaceRefreshQueuedCount: number;
  workspaceRefreshAdmissionActiveCount: number;
  workspaceRefreshAdmissionPendingCount: number;
  workspaceObservationSetupAdmissionActiveCount: number;
  workspaceObservationSetupAdmissionPendingCount: number;
  fetchInFlightCount: number;
  snapshotUpdatedListenerCount: number;
  watcherErrorCallbackCount: number;
  fileObserver: FileObserverDiagnostics;
}

export interface WorkspaceGitSnapshotUpdateMeta {
  /** False when only Forge metadata updated, Git/Forge weren't both loaded, or the refresh was invalidated mid-flight. */
  refreshed: boolean;
}

export type WorkspaceGitListener = (snapshot: WorkspaceGitRuntimeSnapshot) => void;
export type WorkspaceGitSnapshotUpdatedListener = (
  snapshot: WorkspaceGitRuntimeSnapshot,
  meta: WorkspaceGitSnapshotUpdateMeta,
) => void;

export interface WorkspaceGitSubscription {
  unsubscribe: () => void;
}

export type WorkspaceGitReadOptions =
  | {
      force?: false;
      reason?: string;
    }
  | {
      force: true;
      reason: string;
    };

export interface WorkspaceGitBranchSuggestionsOptions {
  query?: string;
  limit?: number;
  refMode?: "exact";
}

export interface WorkspaceGitStashListOptions {
  paseoOnly?: boolean;
}

export interface WorkspaceGitStashEntry {
  index: number;
  message: string;
  branch: string | null;
  isPaseo: boolean;
}

export type WorkspaceGitBranchValidationResult = BranchCheckoutResolution;
export type WorkspaceGitBranchSuggestion = BranchSuggestion;
export type WorkspaceGitWorktreeInfo = PaseoWorktreeInfo;

export type WorkspaceGitLocalSnapshotOptions =
  | {
      force?: false;
      reason?: string;
    }
  | {
      force: true;
      afterInFlight?: boolean;
      reason: string;
    };

export type WorkspaceGitSnapshotOptions =
  | {
      force?: false;
      includeForge: boolean;
      priority?: "background";
      reason?: string;
    }
  | {
      force: true;
      includeForge: boolean;
      afterInFlight?: boolean;
      priority?: "background";
      reason: string;
    };

/**
 * Who is waiting for a refresh. "demand" refreshes answer a caller; "observation"
 * refreshes react to watchers, polls and fetches and run in the background Git
 * lane so they never queue in front of interactive Git work.
 */
type WorkspaceGitRefreshOrigin = "demand" | "initial" | "observation";

const WORKSPACE_GIT_REFRESH_ORIGIN_RANK: Record<WorkspaceGitRefreshOrigin, number> = {
  demand: 0,
  initial: 1,
  observation: 2,
};

function refreshOriginPriority(origin: WorkspaceGitRefreshOrigin): number {
  return WORKSPACE_GIT_REFRESH_ORIGIN_RANK[origin];
}

class RefreshQueueAbortError extends Error {
  constructor() {
    super("The queue was cleared");
    this.name = "AbortError";
  }
}

interface PriorityQueuedTask<K> {
  key: K;
  priority: number;
  run: () => void;
  reject: (error: Error) => void;
}

class PriorityConcurrencyLimit<K> {
  private readonly queues: Array<PriorityQueuedTask<K>[]> = [[], [], []];
  private readonly queuedByKey = new Map<K, PriorityQueuedTask<K>>();
  private active = 0;

  constructor(private readonly concurrency: number) {}

  get activeCount(): number {
    return this.active;
  }

  get pendingCount(): number {
    return this.queuedByKey.size;
  }

  run<T>(key: K, priority: number, fn: () => Promise<T> | T): Promise<T> {
    return new Promise<T>((resolveTask, reject) => {
      const execute = () => {
        this.active += 1;
        Promise.resolve()
          .then(fn)
          .then(resolveTask, reject)
          .finally(() => {
            this.active -= 1;
            this.drain();
          });
      };

      if (this.active < this.concurrency) {
        execute();
        return;
      }

      const task: PriorityQueuedTask<K> = {
        key,
        priority,
        run: execute,
        reject,
      };
      this.queues[priority]!.push(task);
      this.queuedByKey.set(key, task);
    });
  }

  promote(key: K, nextPriority: number): void {
    const task = this.queuedByKey.get(key);
    if (!task || task.priority <= nextPriority) {
      return;
    }
    const previousQueue = this.queues[task.priority]!;
    const index = previousQueue.indexOf(task);
    if (index >= 0) {
      previousQueue.splice(index, 1);
    }
    task.priority = nextPriority;
    this.queues[nextPriority]!.push(task);
  }

  clearQueue(): void {
    for (const queue of this.queues) {
      while (queue.length > 0) {
        const task = queue.shift()!;
        this.queuedByKey.delete(task.key);
        task.reject(new RefreshQueueAbortError());
      }
    }
    this.queuedByKey.clear();
  }

  private drain(): void {
    while (this.active < this.concurrency) {
      const next = this.shiftHighestPriority();
      if (!next) return;
      this.queuedByKey.delete(next.key);
      next.run();
    }
  }

  private shiftHighestPriority(): PriorityQueuedTask<K> | undefined {
    for (const queue of this.queues) {
      if (queue.length > 0) {
        return queue.shift();
      }
    }
    return undefined;
  }
}

export interface WorkspaceGitCheckoutReadOptions {
  readSession?: CheckoutReadSession;
  /** Git lane for the fresh checkout read; defaults to the caller's ambient lane. */
  priority?: GitProcessPriority;
}

// A higher-priority caller waiting on a merged refresh keeps it out of lower lanes.
function mergeRefreshOrigins(
  pending: WorkspaceGitRefreshOrigin,
  request: WorkspaceGitRefreshOrigin,
): WorkspaceGitRefreshOrigin {
  return refreshOriginPriority(pending) <= refreshOriginPriority(request) ? pending : request;
}

function refreshRequestAddsWork(
  active: WorkspaceGitRefreshRequest,
  request: WorkspaceGitRefreshRequest,
): boolean {
  return (
    (request.force && !active.force) ||
    (request.refreshStructure && !active.refreshStructure) ||
    (request.refreshWorktree && !active.refreshWorktree) ||
    (request.includeForge && !active.includeForge) ||
    (request.emitUnchanged === true && active.emitUnchanged !== true) ||
    [...request.movedRemoteRefs].some((ref) => !active.movedRemoteRefs.has(ref))
  );
}

function retainedSnapshotMatchesGit(
  retained: WorkspaceGitRuntimeSnapshot,
  latestGit: WorkspaceGitRuntimeSnapshot["git"] | null,
): boolean {
  return (
    latestGit !== null &&
    latestGit.isGit &&
    retained.git.isGit &&
    retained.git.remoteUrl === latestGit.remoteUrl &&
    retained.git.currentBranch === latestGit.currentBranch &&
    retained.git.headSha === latestGit.headSha
  );
}

interface WorkspaceGitRefreshRequest {
  origin: WorkspaceGitRefreshOrigin;
  force: boolean;
  refreshStructure: boolean;
  refreshWorktree: boolean;
  includeForge: boolean;
  emitUnchanged?: boolean;
  reason: string;
  queueIfBusy: boolean;
  movedRemoteRefs: Set<string>;
}

interface ScheduledWorkspaceGitRefreshOptions {
  origin: WorkspaceGitRefreshOrigin;
  force?: boolean;
  scope?: "refs" | "structure" | "worktree";
  includeForge?: boolean;
  emitUnchanged?: boolean;
  reason?: string;
  queueIfBusy?: boolean;
  movedRemoteRefs?: ReadonlySet<string>;
}

interface WorkspaceGitRefreshResult {
  snapshot: WorkspaceGitRuntimeSnapshot;
  /** Result of the most recent forced forge pass. Null means it succeeded. */
  forcedForgeError?: string | null;
}

type WorkspaceGitRefreshState =
  | {
      status: "idle";
    }
  | {
      status: "in-flight";
      promise: Promise<WorkspaceGitRefreshResult>;
      request: WorkspaceGitRefreshRequest;
      queued: WorkspaceGitRefreshRequest | null;
      invalidated?: boolean;
    };

interface WorkspaceGitServiceDependencies {
  subscribe: SubscribeToFileChanges;
  getCheckoutSnapshotFacts: typeof getCheckoutSnapshotFacts;
  getCheckoutRefDerivedState: typeof getCheckoutRefDerivedState;
  getCheckoutIdentity: typeof getCheckoutIdentity;
  getCheckoutStatus: typeof getCheckoutStatus;
  getCheckoutShortstat: typeof getCheckoutShortstat;
  getCheckoutWorktreeState: typeof getCheckoutWorktreeState;
  readCheckoutCoverageState: typeof readCheckoutCoverageState;
  getCheckoutDiff: typeof getCheckoutDiff;
  getPullRequestStatus: typeof getPullRequestStatus;
  resolveBranchCheckout: typeof resolveBranchCheckout;
  listBranchSuggestions: typeof listBranchSuggestions;
  listPaseoWorktrees: typeof listPaseoWorktrees;
  /**
   * Adapter instances to bind by forge id instead of building from the registry
   * — the injection seam for the daemon's shared GitHub adapter and for test
   * fakes. Any forge not listed here is built (and cached once) by the registry.
   */
  forgeOverrides?: Record<string, ForgeService>;
  /** Shared forge resolver when callers share adapter instances with other services. */
  forgeResolver?: ForgeResolver;
  /** Resolves an SSH config alias to its HostName; defaults to `ssh -G`. */
  resolveSshHostname?: SshHostnameResolver;
  resolveAbsoluteGitDir: (cwd: string) => Promise<string | null>;
  hasOriginRemote: (cwd: string) => Promise<boolean>;
  runGitFetch: (
    cwd: string,
    observer: WorkspaceGitFetchObserver,
    runGitCommand: RunGitCommand,
    options?: WorkspaceGitFetchOptions,
  ) => Promise<WorkspaceGitFetchResult>;
  runGitCommand: typeof runGitCommand;
  createRunGitCommand: typeof createRunGitCommand;
  readSharedGitConfig: typeof readSharedGitConfig;
  getWorkspaceGitSelfHealPhaseMs: typeof getWorkspaceGitObservationReensurePhaseMs;
  createWatcherLivenessCanary: typeof createWatcherLivenessCanary;
  workspaceFolderExists: (cwd: string) => Promise<boolean>;
  now: () => Date;
  monotonicNow: () => number;
  scheduleRepoFetch: (callback: () => void, delayMs: number) => NodeJS.Timeout;
}

interface WorkspaceGitServiceOptions {
  logger: pino.Logger;
  paseoHome: string;
  worktreesRoot?: string;
  fileObserver?: FileObserver;
  deps?: Partial<WorkspaceGitServiceDependencies>;
  /** How long a workspace target outlives its last listener; 0 releases it immediately. */
  releaseGraceMs?: number;
}

class WorkspaceGitServiceDisposedError extends Error {
  constructor() {
    super("WorkspaceGitService is disposed");
    this.name = "WorkspaceGitServiceDisposedError";
  }
}

class WorkspaceGitWatcherSubscriptionTimeoutError extends Error {
  constructor(watchPath: string) {
    super(
      `Watcher subscription for ${watchPath} timed out after ${WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS}ms`,
    );
    this.name = "WorkspaceGitWatcherSubscriptionTimeoutError";
  }
}

interface RememberSnapshotOptions {
  forceEmit?: boolean;
  partial?: boolean;
}

type PendingInitialFactsOutcome =
  | { kind: "facts"; facts: CheckoutSnapshotFacts }
  | { kind: "failed"; error: unknown }
  | { kind: "skipped" };

interface PendingInitialFacts {
  promise: Promise<PendingInitialFactsOutcome>;
  resolve: (outcome: PendingInitialFactsOutcome) => void;
}

interface WorkspaceGitTarget {
  gitDirPaths: GitObservationPaths | null;
  cwd: string;
  listeners: Set<WorkspaceGitListener>;
  forgeListeners: Set<WorkspaceGitListener>;
  releaseTimer: NodeJS.Timeout | null;
  workingTreeWatchTarget: WorkingTreeWatchTarget | null;
  debounceTimer: NodeJS.Timeout | null;
  pendingDebounceRequest: WorkspaceGitRefreshRequest | null;
  observationReensureTimer: NodeJS.Timeout | null;
  forgePrStatusPollSubscription: { unsubscribe: () => void } | null;
  forgePrStatusPollKey: string | null;
  probingForgeRemoteUrl: string | null;
  refreshState: WorkspaceGitRefreshState;
  latestGit: WorkspaceGitRuntimeSnapshot["git"] | null;
  latestGitLoadedAtMs: number | null;
  latestForge: WorkspaceGitRuntimeSnapshot["forge"] | null;
  latestForgeLoadedAtMs: number | null;
  latestForgeFallbackError: string | null;
  publishedForgeStatus: PublishedForgeStatus | null;
  explicitPrRefresh: Promise<WorkspacePrRefreshOutcome> | null;
  prRefreshError: string | null;
  latestForgeWeb: ForgeWebEntry | null;
  /** The entry whose reference repository is being looked up, so one remote costs one call. */
  forgeWebLookupEntry: ForgeWebEntry | null;
  /** The remote the forge snapshot was last refreshed for; null until the first forge refresh. */
  forgeRefreshedForRemote: { remoteUrl: string | null } | null;
  /** Retained snapshot and forge-web state from before release grace, used to preserve forge state if Git is unchanged on reconnect. */
  retainedSnapshot: RetainedWorkspaceSnapshot | null;
  /** Preserved PR lookup target when a Forge-only target is hydrated from a retained snapshot. */
  retainedPullRequestLookupTarget: WorkspaceForgePrStatusPollTarget | null;
  latestSnapshot: WorkspaceGitRuntimeSnapshot | null;
  latestSnapshotLoadedAtMs: number | null;
  latestFacts: CheckoutSnapshotFacts | null;
  /** Exact self-verifying merge-base used for `latestGit.diffStat`, reused on worktree edits and ref-only moves. */
  latestMergeBase: KnownMergeBase | null;
  factsPromise: Promise<CheckoutSnapshotFacts> | null;
  /** Handle settled once the scheduled initial refresh loads facts (or exits), so observation joins it without microtask timing. */
  pendingInitialFacts: PendingInitialFacts | null;
  latestFingerprint: string | null;
  lastShellOutAtMs: number | null;
  repoGitRoot: string | null;
  observationSetupPromise: Promise<void> | null;
  observationSetupComplete: boolean;
  folderMissing: boolean;
  folderRestorePromise: Promise<void> | null;
  closed: boolean;
  // Creation order across targets. One target exists per cwd at a time, so a higher generation
  // always read its git facts later than every earlier target for that cwd.
  generation: number;
}

interface RetainedWorkspaceSnapshot {
  generation: number;
  snapshot: WorkspaceGitRuntimeSnapshot | null;
  forgeWeb: ForgeWebEntry | null;
  publishedForgeStatus: PublishedForgeStatus | null;
  prRefreshError: string | null;
  folderMissing: boolean;
  forgeLoaded: boolean;
  pullRequestLookupTarget: WorkspaceForgePrStatusPollTarget | null;
}

type RepoFetchState =
  | { kind: "idle"; remoteUrl: string | null | undefined }
  | {
      kind: "scheduled";
      remoteUrl: string | undefined;
      timer: NodeJS.Timeout;
      consecutiveErrors: number;
    }
  | {
      kind: "in-flight";
      remoteUrl: string | null | undefined;
      consecutiveErrors: number;
      pendingRetry: "none" | "on-error" | "always";
    }
  | { kind: "paused-auth"; remoteUrl: string | undefined };

interface CoalescedRepoReadState {
  inFlight: Promise<void> | null;
  pending: boolean;
}

interface RepoGitTarget {
  paths: GitObservationPaths;
  repoGitRoot: string;
  cwd: string;
  workspaceKeys: Set<string>;
  subscription: FileObserverSubscription | null;
  fallbackPolling: boolean;
  fallbackPollTimer: NodeJS.Timeout | null;
  fallbackPollQuietTickCount: number;
  recovery: WatchRecoveryState;
  fetchState: RepoFetchState;
  bufferedFetchMetadataEvents: FileChange[];
  recentFetchRemoteRefChanges: Map<
    string,
    { change: WorkspaceGitRemoteRefChange; expiresAtMs: number }
  >;
  knownRemoteRefs: Set<string> | null;
  knownRefs: Map<string, string> | null;
  /** Memoized `<commonDir>/objects` path resolved by the first background fetch. */
  objectsDir: string | null;
  packedRefsResolve: CoalescedRepoReadState;
  packedRefsResolvePendingRequiresRefresh: boolean;
  packedRefsLoosePruneUntilMs: number;
  sharedConfig: GitConfigSections | null;
  sharedConfigResolve: CoalescedRepoReadState;
  reftableDetected?: boolean;
  closed: boolean;
}

interface RepoMetadataWorkspaceRefresh {
  refreshBase: boolean;
  structural: boolean;
  movedRemoteRefs: Set<string>;
  queueIfBusy: boolean;
}

interface WorkingTreeWatchTarget {
  paths: GitObservationPaths;
  acceptsEvent: (candidate: string) => boolean;
  cwd: string;
  watchPath: string;
  repoRoot: string | null;
  subscription: FileObserverSubscription | null;
  ignoredDirectories: Set<string>;
  // "changes" once exact observation refused the tree as too large
  precision: "exact" | "changes";
  // What the live subscription actually accepted, as of the last successful
  // `updateIgnore`/subscribe — the full resolved ignore list (the watch root's
  // `.git` plus gitignore-derived `ignoredDirectories`), not just
  // `ignoredDirectories`. The resolved list can move ahead of this (a fresh
  // `git ls-files` result) while the subscription still runs on the old set;
  // comparing against this field instead of the last-computed value keeps a
  // skipped update from latching forever.
  appliedIgnoreList: string[];
  ignoredDirectoriesRefreshPromise: Promise<void> | null;
  ignoredDirectoriesRefreshRequested: boolean;
  // Bounded two ways so a long-lived daemon over a churning tree cannot grow
  // this without limit: `removeDeletedKnownDirectories` drops an entry (and
  // anything nested under it) once its own path is reported deleted, and
  // `enforceKnownDirectoriesCap` clears the whole set outright past
  // `WORKING_TREE_KNOWN_DIRECTORIES_MAX`. See both for why clearing is safe.
  knownDirectories: Set<string>;
  // Directories added to `knownDirectories` since the last ignore-list
  // refresh that actually completed (successfully or not). A failed refresh
  // (`loadIgnoredDirs` falling back to the previous set) must not leave a
  // newly seen directory permanently marked known — that would silently
  // reintroduce the original "watched forever" bug through the failure path.
  // `replaceWorkingTreeIgnoredDirectories` rolls this set back into
  // `knownDirectories` on failure so a later event under the same directory
  // is treated as unseen again and re-arms the refresh; on success it is
  // simply cleared, since a successful refresh reflects the full current
  // ignore state and `pruneKnownDirectories` already removes anything that
  // turned out to be ignored.
  pendingKnownDirectories: Set<string>;
  ignoreRefreshTimer: NodeJS.Timeout | null;
  ignoreRefreshDeadlineMs: number | null;
  aliases: Set<string>;
  workspaceKeys: Set<string>;
  fallbackPolling: boolean;
  fallbackPollTimer: NodeJS.Timeout | null;
  fallbackPollQuietTickCount: number;
  recovery: WatchRecoveryState;
  listeners: Set<() => void>;
  closed: boolean;
}

interface WatchRecoveryState {
  attemptCount: number;
  timer: NodeJS.Timeout | null;
  // Set when a subscription is accepted, cleared when it is scheduled for
  // recovery. `attemptCount` only resets to 0 once the subscription this
  // replaces is proven to have survived at least `WATCH_RECOVERY_MAX_DELAY_MS`
  // — otherwise a filesystem that accepts `subscribe()` but errors on first
  // use (SMB/NFS, Docker virtiofs, some FUSE) resets the ladder on every
  // attempt and the backoff never engages.
  establishedAt: number | null;
  setupKey: string;
}

interface WatchSetupTimeout {
  delayMs: number;
  retryAtMs: number;
}

function collectChangedRefNames(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string[] {
  const changedRefs: string[] = [];
  for (const [ref, oid] of after) {
    if (before.get(ref) !== oid) {
      changedRefs.push(ref);
    }
  }
  for (const ref of before.keys()) {
    if (!after.has(ref)) {
      changedRefs.push(ref);
    }
  }
  return changedRefs;
}

type WorkingTreeWatchFallbackReason =
  | "not_a_git_checkout"
  | "watcher_error"
  | "watcher_setup_failed"
  | "watcher_update_failed";

interface WorkspaceGitAuxiliaryReadCacheEntry<T> {
  value: T | null;
  loadedAtMs: number | null;
  lastShellOutAtMs: number | null;
  inFlight: Promise<T> | null;
}

interface WorkspaceForgePrStatusPollTarget {
  headRef: string;
  currentBranch?: string;
  headSha?: string;
  headRepositoryOwner?: string;
}

function buildDefaultWorkspaceGitServiceDeps(
  subscribe: SubscribeToFileChanges,
): WorkspaceGitServiceDependencies {
  return {
    subscribe,
    getCheckoutSnapshotFacts,
    getCheckoutRefDerivedState,
    getCheckoutIdentity,
    getCheckoutStatus,
    getCheckoutShortstat,
    getCheckoutWorktreeState,
    readCheckoutCoverageState,
    getCheckoutDiff,
    getPullRequestStatus,
    resolveBranchCheckout,
    listBranchSuggestions,
    listPaseoWorktrees,
    resolveAbsoluteGitDir,
    hasOriginRemote,
    runGitFetch: fetchWorkspaceGitRemote,
    runGitCommand,
    createRunGitCommand,
    readSharedGitConfig,
    getWorkspaceGitSelfHealPhaseMs: getWorkspaceGitObservationReensurePhaseMs,
    createWatcherLivenessCanary,
    workspaceFolderExists,
    now: () => new Date(),
    monotonicNow: () => performance.now(),
    scheduleRepoFetch: (callback, delayMs) => setTimeout(callback, delayMs),
  };
}

export async function workspaceFolderExists(cwd: string): Promise<boolean> {
  try {
    await stat(cwd);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

function resolveWorkspaceGitServiceDeps(input: {
  subscribe: SubscribeToFileChanges;
  paseoHome: string;
  deps: Partial<WorkspaceGitServiceDependencies> | undefined;
}): WorkspaceGitServiceDependencies {
  const defaults = buildDefaultWorkspaceGitServiceDeps(input.subscribe);
  const injectedRunGit = input.deps?.runGitCommand;
  let resolvedCreateRunGitCommand: typeof createRunGitCommand = (provenance, runnerOptions) =>
    withManagedGitDiscoveryCeiling(
      defaults.createRunGitCommand(provenance, runnerOptions),
      input.paseoHome,
    );
  if (input.deps?.createRunGitCommand) {
    resolvedCreateRunGitCommand = input.deps.createRunGitCommand;
  } else if (injectedRunGit) {
    resolvedCreateRunGitCommand = () => injectedRunGit;
  }
  return {
    ...defaults,
    ...input.deps,
    createRunGitCommand: resolvedCreateRunGitCommand,
  };
}

export class WorkspaceGitServiceImpl implements WorkspaceGitService {
  private readonly logger: pino.Logger;
  private readonly paseoHome: string;
  private readonly worktreesRoot: string | undefined;
  private readonly releaseGraceMs: number;
  private readonly fileObserver: FileObserver;
  private readonly deps: WorkspaceGitServiceDependencies;
  private readonly forgeResolver: ForgeResolver;
  private readonly metadataReader: GitMetadataReader;
  private readonly checkoutReadGit: RunGitCommand;
  private readonly checkoutReadBackgroundGit: RunGitCommand;
  private readonly checkoutIdentityGit: RunGitCommand;
  private readonly localBranchGit: RunGitCommand;
  private readonly stashListGit: RunGitCommand;
  private readonly observationFactsGit: RunGitCommand;
  private readonly observationFactsBackgroundGit: RunGitCommand;
  private readonly observationWatchRootGit: RunGitCommand;
  private readonly observationIgnoredDirsGit: RunGitCommand;
  private readonly observationPackedRefsGit: RunGitCommand;
  private readonly workspaceRefreshLimit = new PriorityConcurrencyLimit<string>(
    WORKSPACE_GIT_REFRESH_CONCURRENCY,
  );
  private readonly workspaceObservationSetupLimit = pLimit({
    concurrency: WORKSPACE_GIT_OBSERVATION_SETUP_CONCURRENCY,
    rejectOnClear: true,
  });
  private readonly disposeController = new AbortController();
  private disposed = false;
  private disposePromise: Promise<void> | null = null;
  private readonly pendingRefreshes = new Set<Promise<WorkspaceGitRefreshResult>>();
  private explicitPrRefreshCount = 0;
  private readonly prRefreshCooldowns = new Map<
    string,
    { completedAtMs: number; timer: NodeJS.Timeout }
  >();
  private readonly pendingCoverageProbes = new Set<Promise<void>>();
  private readonly pendingForgeWebLookups = new Set<Promise<void>>();
  private readonly snapshotUpdatedListeners = new Set<WorkspaceGitSnapshotUpdatedListener>();
  private readonly snapshotInvalidatedListeners = new Set<(cwd: string) => void>();
  private readonly workspaceTargets = new Map<string, WorkspaceGitTarget>();
  private readonly repoTargets = new Map<string, RepoGitTarget>();
  private readonly workingTreeWatchTargets = new Map<string, WorkingTreeWatchTarget>();
  private readonly workingTreeWatchSetups = new Map<string, Promise<WorkingTreeWatchTarget>>();
  private readonly workingTreeWatchResolutions = new Map<string, Promise<WorkingTreeWatchTarget>>();
  private readonly workingTreeWatchAliases = new Map<string, string>();
  // A timed-out scan stays expensive even when the last observer disconnects.
  private readonly watchSetupTimeouts = new LRUCache<string, WatchSetupTimeout>({
    max: WATCH_SETUP_TIMEOUT_CACHE_MAX,
  });
  private readonly branchValidationCache = new LRUCache<
    string,
    WorkspaceGitAuxiliaryReadCacheEntry<WorkspaceGitBranchValidationResult>
  >({ max: WORKSPACE_GIT_AUXILIARY_CACHE_MAX });
  private readonly localBranchCache = new LRUCache<
    string,
    WorkspaceGitAuxiliaryReadCacheEntry<boolean>
  >({ max: WORKSPACE_GIT_AUXILIARY_CACHE_MAX });
  private readonly branchSuggestionsCache = new LRUCache<
    string,
    WorkspaceGitAuxiliaryReadCacheEntry<WorkspaceGitBranchSuggestion[]>
  >({ max: WORKSPACE_GIT_AUXILIARY_CACHE_MAX });
  private readonly stashListCache = new LRUCache<
    string,
    WorkspaceGitAuxiliaryReadCacheEntry<WorkspaceGitStashEntry[]>
  >({ max: WORKSPACE_GIT_AUXILIARY_CACHE_MAX });
  private readonly worktreeListCache = new LRUCache<
    string,
    WorkspaceGitAuxiliaryReadCacheEntry<WorkspaceGitWorktreeInfo[]>
  >({ max: WORKSPACE_GIT_AUXILIARY_CACHE_MAX });
  private readonly checkoutIdentityCache = new LRUCache<
    string,
    WorkspaceGitAuxiliaryReadCacheEntry<CheckoutIdentity>
  >({ max: WORKSPACE_GIT_AUXILIARY_CACHE_MAX });
  private readonly retainedSnapshots = new LRUCache<string, RetainedWorkspaceSnapshot>({
    max: WORKSPACE_GIT_RETAINED_SNAPSHOT_MAX,
  });
  private nextWorkspaceTargetGeneration = 0;
  private readonly checkoutDiffCache = new CheckoutDiffCache(() => this.deps.now().getTime());
  private watcherErrorCallbackCount = 0;
  constructor(options: WorkspaceGitServiceOptions) {
    this.logger = options.logger.child({ module: "workspace-git-service" });
    this.paseoHome = options.paseoHome;
    this.worktreesRoot = options.worktreesRoot;
    this.releaseGraceMs = options.releaseGraceMs ?? WORKSPACE_GIT_RELEASE_GRACE_MS;
    this.fileObserver = options.fileObserver ?? createFileObserver();
    this.deps = resolveWorkspaceGitServiceDeps({
      subscribe: this.fileObserver.subscribe.bind(this.fileObserver),
      paseoHome: this.paseoHome,
      deps: options.deps,
    });
    this.metadataReader = createGitMetadataReader({
      paseoHome: this.paseoHome,
      logger: this.logger,
      now: () => this.deps.now().getTime(),
    });
    this.forgeResolver =
      this.deps.forgeResolver ??
      createForgeResolver({
        createService: (forge) => {
          const override = this.deps.forgeOverrides?.[forge];
          if (override) {
            return override;
          }
          if (forge === "github") {
            return createGitHubService({
              metadataReader: this.metadataReader,
            });
          }
          return createForgeService(forge);
        },
        resolveSshHostname: this.deps.resolveSshHostname,
      });
    this.checkoutReadGit = this.buildCheckoutGitCommand("checkout-read");
    this.checkoutReadBackgroundGit = this.buildCheckoutGitCommand("checkout-read", {
      priority: "background",
    });
    this.checkoutIdentityGit = this.buildCheckoutGitCommand("checkout-identity");
    this.localBranchGit = this.buildDirectGitCommand("workspace-aux:local-branch");
    this.stashListGit = this.buildDirectGitCommand("workspace-aux:stash-list");
    this.observationFactsGit = this.buildCheckoutGitCommand("workspace-observation:facts");
    this.observationFactsBackgroundGit = this.buildCheckoutGitCommand(
      "workspace-observation:facts",
      { priority: "background" },
    );
    this.observationWatchRootGit = this.buildDirectGitCommand("workspace-observation:watch-root", {
      priority: "background",
    });
    this.observationIgnoredDirsGit = this.buildDirectGitCommand(
      "workspace-observation:ignored-dirs",
      { priority: "background" },
    );
    this.observationPackedRefsGit = this.buildDirectGitCommand(
      "workspace-observation:packed-refs",
      { priority: "background" },
    );
  }

  resolveForge(cwd: string): Promise<ForgeResolution | null> {
    this.assertNotDisposed();
    return this.forgeResolver.resolve(resolve(cwd));
  }

  registerWorkspace(
    params: { cwd: string },
    listener: WorkspaceGitListener,
  ): WorkspaceGitSubscription {
    this.assertNotDisposed();
    const cwd = resolve(params.cwd);
    const target = this.ensureWorkspaceTarget(cwd);
    this.cancelWorkspaceRelease(target);
    target.listeners.add(listener);
    if (target.folderMissing) {
      void this.resumeWorkspaceIfFolderRestored(target);
    } else if (target.listeners.size === 1) {
      this.startWorkspaceSubscriptionTimers(target);
    }
    if (target.refreshState.status === "in-flight") {
      this.workspaceRefreshLimit.promote(target.cwd, refreshOriginPriority("initial"));
    }
    if (!target.latestSnapshot || target.latestGitLoadedAtMs === null) {
      this.scheduleInitialWorkspaceRefresh(target);
    }
    this.scheduleWorkspaceObservationSetup(target);

    return {
      unsubscribe: () => {
        this.removeWorkspaceListener(cwd, listener);
      },
    };
  }

  observeForge(params: { cwd: string }, listener: WorkspaceGitListener): WorkspaceGitSubscription {
    this.assertNotDisposed();
    const cwd = resolve(params.cwd);
    const target = this.ensureWorkspaceTarget(cwd);
    this.cancelWorkspaceRelease(target);
    target.forgeListeners.add(listener);
    if (target.listeners.size === 0) {
      this.stopFilesystemObservation(target);
    }
    if (target.folderMissing) {
      void this.resumeWorkspaceIfFolderRestored(target);
    } else if (target.latestGit) {
      this.updateForgePrStatusPollForTarget(target);
    } else if (target.retainedSnapshot?.snapshot) {
      this.hydrateTargetFromRetainedSnapshotForForgePoll(
        target,
        target.retainedSnapshot,
        target.retainedSnapshot.snapshot,
      );
      this.updateForgePrStatusPollForTarget(target);
    } else {
      this.scheduleForgeOnlyInitialRefresh(target);
    }

    return {
      unsubscribe: () => {
        this.removeForgeListener(cwd, listener);
      },
    };
  }

  onSnapshotUpdated(listener: WorkspaceGitSnapshotUpdatedListener): WorkspaceGitSubscription {
    this.assertNotDisposed();
    this.snapshotUpdatedListeners.add(listener);
    return {
      unsubscribe: () => {
        this.snapshotUpdatedListeners.delete(listener);
      },
    };
  }

  onSnapshotInvalidated(listener: (cwd: string) => void): WorkspaceGitSubscription {
    this.assertNotDisposed();
    this.snapshotInvalidatedListeners.add(listener);
    return {
      unsubscribe: () => {
        this.snapshotInvalidatedListeners.delete(listener);
      },
    };
  }

  getMetrics(): WorkspaceGitServiceMetrics {
    let workspaceListenerCount = 0;
    let forgeListenerCount = 0;
    let repositoryWorkspaceLinkCount = 0;
    let workingTreeWatchListenerCount = 0;
    let workspaceRefreshInFlightCount = 0;
    let workspaceRefreshQueuedCount = 0;
    let workspaceObservationSetupInFlightCount = 0;
    let fetchInFlightCount = 0;

    for (const target of this.workspaceTargets.values()) {
      workspaceListenerCount += target.listeners.size;
      forgeListenerCount += target.forgeListeners.size;
      if (target.observationSetupPromise) {
        workspaceObservationSetupInFlightCount += 1;
      }
      if (target.refreshState.status === "in-flight") {
        workspaceRefreshInFlightCount += 1;
        if (target.refreshState.queued) {
          workspaceRefreshQueuedCount += 1;
        }
      }
    }
    for (const target of this.repoTargets.values()) {
      repositoryWorkspaceLinkCount += target.workspaceKeys.size;
      if (target.fetchState.kind === "in-flight") {
        fetchInFlightCount += 1;
      }
    }
    for (const target of this.workingTreeWatchTargets.values()) {
      workingTreeWatchListenerCount += target.listeners.size;
    }

    return {
      workspaceTargetCount: this.workspaceTargets.size,
      workspaceListenerCount,
      forgeListenerCount,
      repositoryTargetCount: this.repoTargets.size,
      repositoryWorkspaceLinkCount,
      workingTreeWatchTargetCount: this.workingTreeWatchTargets.size,
      workingTreeWatchListenerCount,
      workspaceObservationSetupInFlightCount,
      workingTreeWatchSetupInFlightCount: this.workingTreeWatchSetups.size,
      workspaceRefreshInFlightCount,
      workspaceRefreshQueuedCount,
      workspaceRefreshAdmissionActiveCount: this.workspaceRefreshLimit.activeCount,
      workspaceRefreshAdmissionPendingCount: this.workspaceRefreshLimit.pendingCount,
      workspaceObservationSetupAdmissionActiveCount:
        this.workspaceObservationSetupLimit.activeCount,
      workspaceObservationSetupAdmissionPendingCount:
        this.workspaceObservationSetupLimit.pendingCount,
      fetchInFlightCount,
      snapshotUpdatedListenerCount: this.snapshotUpdatedListeners.size,
      watcherErrorCallbackCount: this.watcherErrorCallbackCount,
      fileObserver: this.fileObserver.getDiagnostics(),
    };
  }

  readPrStatus(cwd: string): CachedWorkspacePrStatus {
    cwd = resolve(cwd);
    const target = this.workspaceTargets.get(cwd);
    const cached = target ?? this.retainedSnapshots.get(cwd);
    if (!cached) return EMPTY_WORKSPACE_PR_STATUS;

    const published = cached.publishedForgeStatus;
    const forge = published?.forge ?? null;
    const updatedAtMs = published?.updatedAtMs ?? null;
    const error = getWorkspacePrStatusReadError(cached);
    const authState = published?.authState ?? null;
    return {
      state: getWorkspacePrStatusState(error, updatedAtMs, authState),
      status: normalizeCheckoutPrStatusPayload(published?.pullRequest ?? null, forge ?? undefined),
      forge,
      authState,
      updatedAt: updatedAtMs === null ? null : new Date(updatedAtMs).toISOString(),
      stale:
        updatedAtMs !== null &&
        (error !== null || this.deps.now().getTime() - updatedAtMs >= PR_STATUS_STALE_AFTER_MS),
      refreshing: isWorkspacePrStatusRefreshing(target),
      error,
    };
  }

  async refreshPrStatus(cwd: string): Promise<WorkspacePrRefreshOutcome> {
    this.assertNotDisposed();
    cwd = resolve(cwd);
    const existing = this.workspaceTargets.get(cwd);
    if (existing?.explicitPrRefresh) return existing.explicitPrRefresh;
    const cooldown = this.prRefreshCooldowns.get(cwd);
    if (cooldown) {
      const retryAfterMs =
        cooldown.completedAtMs + PR_STATUS_REFRESH_COOLDOWN_MS - this.deps.now().getTime();
      if (retryAfterMs > 0) {
        return {
          outcome: "throttled",
          error: "Workspace PR status was just refreshed.",
          retryAfterMs,
        };
      }
      clearTimeout(cooldown.timer);
      this.prRefreshCooldowns.delete(cwd);
    }
    if (this.explicitPrRefreshCount >= PR_STATUS_REFRESH_MAX_PENDING) {
      return { outcome: "throttled", error: "The workspace PR status refresh queue is full." };
    }

    const target = this.ensureWorkspaceTarget(cwd);
    this.cancelWorkspaceRelease(target);
    this.explicitPrRefreshCount += 1;
    const request = this.normalizeRefreshRequest(
      { force: true, includeForge: true, reason: "workspace-pr-status" },
      "refreshPrStatus",
    );
    const work = this.readSnapshot(cwd, request, {
      resumeRemoteFetch: false,
      checkUnobservedDirectory: true,
    })
      .then<WorkspacePrRefreshOutcome, WorkspacePrRefreshOutcome>(
        ({ forcedForgeError }) => {
          target.prRefreshError = null;
          if (this.workspaceTargets.get(cwd) !== target) {
            return { outcome: "failed", error: "Workspace Git status became unavailable." };
          }
          const error =
            forcedForgeError === undefined ? this.readPrStatus(cwd).error : forcedForgeError;
          return error === null
            ? { outcome: "completed", error: null }
            : { outcome: "failed", error };
        },
        (error: unknown) => ({
          outcome: "failed",
          error: this.recordPrRefreshError(target, error),
        }),
      )
      .finally(() => {
        this.explicitPrRefreshCount -= 1;
        target.explicitPrRefresh = null;
        this.startPrRefreshCooldown(cwd);
        this.scheduleOrphanWorkspaceRelease(target);
      });
    target.explicitPrRefresh = withTimeout(
      work,
      PR_STATUS_REFRESH_TIMEOUT_MS,
      "Workspace PR status refresh timed out.",
    ).catch((error: Error) => ({
      outcome: "timed_out",
      error: this.recordPrRefreshError(target, error),
    }));
    return target.explicitPrRefresh;
  }

  private startPrRefreshCooldown(cwd: string): void {
    if (this.disposed) return;
    const timer = setTimeout(() => {
      this.prRefreshCooldowns.delete(cwd);
    }, PR_STATUS_REFRESH_COOLDOWN_MS);
    timer.unref?.();
    this.prRefreshCooldowns.set(cwd, { completedAtMs: this.deps.now().getTime(), timer });
  }

  private recordPrRefreshError(target: WorkspaceGitTarget, error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    target.prRefreshError = message;
    if (target.closed) this.retainSnapshot(target, null);
    return message;
  }

  async getGitSnapshot(
    cwd: string,
    options?: WorkspaceGitLocalSnapshotOptions,
  ): Promise<WorkspaceGitLocalSnapshot> {
    const request = this.normalizeRefreshRequest(
      { ...options, includeForge: false },
      "getGitSnapshot",
    );
    const { snapshot } = await this.readSnapshot(cwd, request);
    return toLocalWorkspaceGitSnapshot(snapshot);
  }

  async getSnapshot(
    cwd: string,
    options: WorkspaceGitSnapshotOptions,
  ): Promise<WorkspaceGitRuntimeSnapshot> {
    const request = this.normalizeRefreshRequest(options, "getSnapshot");
    return (await this.readSnapshot(cwd, request)).snapshot;
  }

  private async readSnapshot(
    cwd: string,
    request: WorkspaceGitRefreshRequest,
    options?: { checkUnobservedDirectory: true; resumeRemoteFetch: false },
  ): Promise<WorkspaceGitRefreshResult> {
    this.assertNotDisposed();
    cwd = resolve(cwd);
    const target = this.ensureWorkspaceTarget(cwd);
    let scheduledBackgroundRevalidation = false;
    if (!this.hasAnyWorkspaceListeners(target) && this.releaseGraceMs > 0) {
      this.scheduleOrphanWorkspaceRelease(target);
    }
    try {
      // Restoration clears folderMissing before the fresh snapshot is ready.
      if (target.folderRestorePromise) {
        await target.folderRestorePromise;
      } else if (target.folderMissing) {
        await this.resumeWorkspaceIfFolderRestored(target);
      } else if (options?.checkUnobservedDirectory && target.listeners.size === 0) {
        await this.suspendWorkspaceIfFolderMissing(target);
      }
      if (request.force && options?.resumeRemoteFetch !== false) {
        this.resumeRepoFetchIfPausedOrErrored(target);
      }
      if (!request.force && this.snapshotSatisfiesRequest(target, request)) {
        return { snapshot: target.latestSnapshot };
      }
      const staleSnapshot = this.findStaleWhileRevalidateSnapshot(cwd, target, request);
      if (staleSnapshot) {
        this.scheduleBackgroundRevalidation(target, request);
        scheduledBackgroundRevalidation = true;
        return { snapshot: staleSnapshot };
      }
      const effectiveRequest = this.needsForgeOnlyHydration(target, request)
        ? { ...request, refreshStructure: false, refreshWorktree: false }
        : request;

      return await this.requestWorkspaceSnapshot(target, effectiveRequest);
    } finally {
      if (!this.hasAnyWorkspaceListeners(target) && !scheduledBackgroundRevalidation) {
        this.scheduleOrphanWorkspaceRelease(target);
      }
    }
  }

  private isForgeOnlyObservation(target: WorkspaceGitTarget): boolean {
    return target.listeners.size === 0 && target.forgeListeners.size > 0;
  }

  private hasLiveGitSnapshot(target: WorkspaceGitTarget): boolean {
    const hasSnapshot = target.latestSnapshot !== null;
    const hasFreshGit = target.latestGitLoadedAtMs !== null;
    const isForgeOnly = this.isForgeOnlyObservation(target);
    return hasSnapshot && hasFreshGit && !isForgeOnly;
  }

  private snapshotSatisfiesForgeRequirement(
    snapshot: WorkspaceGitRuntimeSnapshot,
    forgeLoaded: boolean,
    request: WorkspaceGitRefreshRequest,
  ): boolean {
    if (!request.includeForge) {
      return true;
    }
    if (forgeLoaded && snapshotHasLoadedForge(snapshot)) {
      return true;
    }
    return !snapshotHasForgeLookup(snapshot);
  }

  private findStaleWhileRevalidateSnapshot(
    cwd: string,
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
  ): WorkspaceGitRuntimeSnapshot | null {
    if (request.force || target.folderMissing) {
      return null;
    }
    const latestSnapshot = target.latestSnapshot;
    if (
      latestSnapshot !== null &&
      !this.hasLiveGitSnapshot(target) &&
      this.snapshotSatisfiesForgeRequirement(
        latestSnapshot,
        target.latestForgeLoadedAtMs !== null,
        request,
      )
    ) {
      return latestSnapshot;
    }
    if (latestSnapshot === null) {
      const retained = this.retainedSnapshots.get(cwd);
      if (
        retained?.snapshot &&
        this.snapshotSatisfiesForgeRequirement(retained.snapshot, retained.forgeLoaded, request)
      ) {
        return retained.snapshot;
      }
    }
    return null;
  }

  private snapshotSatisfiesRequest(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
  ): target is WorkspaceGitTarget & { latestSnapshot: WorkspaceGitRuntimeSnapshot } {
    if (!this.hasLiveGitSnapshot(target)) {
      return false;
    }
    if (!request.includeForge || !target.latestGit?.isGit) {
      return true;
    }
    return target.latestForgeLoadedAtMs !== null && snapshotHasLoadedForge(target.latestSnapshot!);
  }

  private needsInitialForgeHydration(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
  ): boolean {
    return (
      request.includeForge &&
      target.latestGit?.isGit === true &&
      target.latestForgeLoadedAtMs === null
    );
  }

  private needsForgeOnlyHydration(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
  ): boolean {
    return (
      !request.force &&
      this.hasLiveGitSnapshot(target) &&
      target.latestFacts?.isGit === true &&
      this.needsInitialForgeHydration(target, request)
    );
  }

  async getCheckout(
    cwd: string,
    options?: WorkspaceGitCheckoutReadOptions,
  ): Promise<ProjectCheckoutLitePayload> {
    this.assertNotDisposed();
    const normalizedCwd = resolve(cwd);
    let runCheckoutReadGit: RunGitCommand;
    if (options?.priority === "background") {
      runCheckoutReadGit = this.checkoutReadBackgroundGit;
    } else if (options?.priority) {
      runCheckoutReadGit = this.buildCheckoutGitCommand("checkout-read", {
        priority: options.priority,
      });
    } else {
      runCheckoutReadGit = this.checkoutReadGit;
    }
    const identity = await this.deps.getCheckoutIdentity(normalizedCwd, {
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      logger: this.logger,
      readSession: options?.readSession,
      runGitCommand: runCheckoutReadGit,
      metadataReader: this.metadataReader,
    });
    const cached = this.getCachedSnapshot(normalizedCwd);
    if (cached && cached.git.isGit !== identity.isGit) {
      // A fresh checkout read discovered a repository transition. Keep the
      // shared snapshot current before exposing the new project capability.
      await this.getGitSnapshot(normalizedCwd, {
        force: true,
        reason: "checkout-classification-changed",
      });
    }
    if (!identity.isGit) {
      return checkoutLiteFromGitSnapshot(normalizedCwd, {
        isGit: false,
        currentBranch: null,
        remoteUrl: null,
        repoRoot: null,
        isPaseoOwnedWorktree: false,
        mainRepoRoot: null,
      });
    }
    return checkoutLiteFromGitSnapshot(normalizedCwd, {
      isGit: true,
      currentBranch: identity.currentBranch,
      remoteUrl: identity.remoteUrl,
      repoRoot: identity.repoRoot,
      isPaseoOwnedWorktree: identity.isPaseoOwnedWorktree,
      mainRepoRoot: identity.mainRepoRoot,
    });
  }

  private getCachedSnapshot(cwd: string): WorkspaceGitRuntimeSnapshot | null {
    cwd = resolve(cwd);
    return (
      this.workspaceTargets.get(cwd)?.latestSnapshot ??
      this.retainedSnapshots.get(cwd)?.snapshot ??
      null
    );
  }

  async getCheckoutDiff(
    cwd: string,
    options: CheckoutDiffCompare,
    readOptions?: WorkspaceGitReadOptions,
  ): Promise<CheckoutDiffResult> {
    this.assertNotDisposed();
    const normalizedCwd = resolve(cwd);
    const normalizedOptions = this.normalizeCheckoutDiffOptions(options);
    // Initial inventory events cover the watcher setup gap. Process them before
    // starting a cold diff, rather than invalidating that build halfway through.
    await this.workspaceTargets.get(normalizedCwd)?.observationSetupPromise;
    this.assertNotDisposed();
    return this.checkoutDiffCache.read({
      cwd: normalizedCwd,
      compare: normalizedOptions,
      ...readOptions,
      load: (signal) =>
        this.deps.getCheckoutDiff(
          normalizedCwd,
          normalizedOptions,
          {
            paseoHome: this.paseoHome,
            worktreesRoot: this.worktreesRoot,
            metadataReader: this.metadataReader,
          },
          signal,
        ),
    });
  }

  private normalizeCheckoutDiffOptions(options: CheckoutDiffCompare): CheckoutDiffCompare {
    return {
      mode: options.mode,
      ...(options.mode !== "uncommitted" && options.baseRef !== undefined
        ? { baseRef: options.baseRef }
        : {}),
      ...(options.ignoreWhitespace === true ? { ignoreWhitespace: true } : {}),
      ...(options.includeStructured === true ? { includeStructured: true } : {}),
    };
  }

  private invalidateCheckoutDiffCache(cwd: string, mode: CheckoutDiffCompare["mode"]): void {
    this.checkoutDiffCache.invalidate(cwd, mode);
  }

  validateBranchRef(
    cwd: string,
    ref: string,
    options?: WorkspaceGitReadOptions,
  ): Promise<WorkspaceGitBranchValidationResult> {
    this.assertNotDisposed();
    const normalizedCwd = resolve(cwd);
    const normalizedRef = ref.trim();
    const key = JSON.stringify(["branch-validation", normalizedCwd, normalizedRef]);
    return this.readAuxiliaryCache(this.branchValidationCache, key, options, () =>
      this.deps.resolveBranchCheckout(normalizedCwd, normalizedRef),
    );
  }

  hasLocalBranch(cwd: string, branch: string, options?: WorkspaceGitReadOptions): Promise<boolean> {
    this.assertNotDisposed();
    const normalizedCwd = resolve(cwd);
    const normalizedBranch = branch.trim();
    const ref = `refs/heads/${normalizedBranch}`;
    const key = JSON.stringify(["local-branch", normalizedCwd, ref]);
    return this.readAuxiliaryCache(this.localBranchCache, key, options, async () => {
      const result = await this.localBranchGit(["rev-parse", "--verify", "--quiet", ref], {
        cwd: normalizedCwd,
        envOverlay: READ_ONLY_GIT_ENV,
        acceptExitCodes: [0, 1],
      });
      return result.exitCode === 0;
    });
  }

  suggestBranchesForCwd(
    cwd: string,
    options?: WorkspaceGitBranchSuggestionsOptions,
    readOptions?: WorkspaceGitReadOptions,
  ): Promise<WorkspaceGitBranchSuggestion[]> {
    this.assertNotDisposed();
    const normalizedCwd = resolve(cwd);
    const query = options?.query ?? "";
    const limit = options?.limit;
    const key = JSON.stringify([
      "branch-suggestions",
      normalizedCwd,
      query,
      limit ?? null,
      options?.refMode,
    ]);
    return this.readAuxiliaryCache(this.branchSuggestionsCache, key, readOptions, () =>
      this.deps.listBranchSuggestions(normalizedCwd, options),
    );
  }

  listStashes(
    cwd: string,
    options?: WorkspaceGitStashListOptions,
    readOptions?: WorkspaceGitReadOptions,
  ): Promise<WorkspaceGitStashEntry[]> {
    this.assertNotDisposed();
    const normalizedCwd = resolve(cwd);
    const paseoOnly = options?.paseoOnly !== false;
    const key = JSON.stringify(["stashes", normalizedCwd, paseoOnly]);
    return this.readAuxiliaryCache(this.stashListCache, key, readOptions, async () => {
      const { stdout } = await this.stashListGit(["stash", "list", "--format=%gd%x00%s"], {
        cwd: normalizedCwd,
        envOverlay: READ_ONLY_GIT_ENV,
      });
      return parseWorkspaceGitStashList(stdout, { paseoOnly });
    });
  }

  async listWorktrees(
    cwdOrRepoRoot: string,
    options?: WorkspaceGitReadOptions,
  ): Promise<WorkspaceGitWorktreeInfo[]> {
    this.assertNotDisposed();
    const { repoRoot, gitCommonDir } = await this.readRepository(cwdOrRepoRoot, options);
    const stamp = gitCommonDir ? await readWorktreeAdminStamp(gitCommonDir) : null;
    const key = worktreeListCacheKey(repoRoot, stamp);
    return this.readAuxiliaryCache(this.worktreeListCache, key, options, () =>
      this.deps.listPaseoWorktrees({
        cwd: repoRoot,
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
      }),
    );
  }

  private readCheckoutIdentity(
    cwd: string,
    options?: WorkspaceGitReadOptions,
  ): Promise<CheckoutIdentity> {
    this.assertNotDisposed();
    if (options?.force && !options.reason) {
      throw new Error("WorkspaceGitService forced read requires a reason");
    }
    const normalizedCwd = resolve(cwd);
    if (!options?.force) {
      const target = this.workspaceTargets.get(normalizedCwd);
      if (target && this.hasLiveGitSnapshot(target) && !target.folderMissing) {
        const git = target.latestSnapshot!.git;
        return Promise.resolve(
          git.isGit
            ? {
                isGit: true,
                gitCommonDir: target.latestFacts?.isGit ? target.latestFacts.gitCommonDir : null,
                repoRoot: git.repoRoot ?? normalizedCwd,
                mainRepoRoot: git.mainRepoRoot ?? null,
                currentBranch: git.currentBranch,
                remoteUrl: git.remoteUrl,
                isPaseoOwnedWorktree: git.isPaseoOwnedWorktree,
              }
            : { isGit: false },
        );
      }
    }
    return this.readAuxiliaryCache(this.checkoutIdentityCache, normalizedCwd, options, () =>
      this.deps.getCheckoutIdentity(normalizedCwd, {
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        logger: this.logger,
        runGitCommand: this.checkoutIdentityGit,
        metadataReader: this.metadataReader,
      }),
    );
  }

  async resolveRepoRoot(cwd: string, options?: WorkspaceGitReadOptions): Promise<string> {
    return (await this.readRepository(cwd, options)).repoRoot;
  }

  private async readRepository(cwd: string, options?: WorkspaceGitReadOptions) {
    const identity = await this.readCheckoutIdentity(cwd, options);
    if (!identity.isGit) {
      throw new Error("Create worktree requires a git repository");
    }

    const repoRoot = identity.isPaseoOwnedWorktree
      ? (identity.mainRepoRoot ?? identity.repoRoot)
      : identity.repoRoot;
    return { repoRoot, gitCommonDir: identity.gitCommonDir };
  }

  invalidateWorktrees(): void {
    this.assertNotDisposed();
    // Checkout paths can cache the same list under different roots, including bare repos.
    // Detach in-flight reads too, so a pre-mutation result cannot refill the cache.
    this.worktreeListCache.clear();
  }

  async getProjectSlug(cwd: string, options?: WorkspaceGitReadOptions): Promise<string> {
    const identity = await this.readCheckoutIdentity(cwd, options);
    return deriveProjectSlug(resolve(cwd), identity.isGit ? identity.remoteUrl : null);
  }

  async resolveRepoRemoteUrl(
    cwd: string,
    options?: WorkspaceGitReadOptions,
  ): Promise<string | null> {
    const identity = await this.readCheckoutIdentity(cwd, options);
    return identity.isGit ? identity.remoteUrl : null;
  }

  async refresh(cwd: string, _options?: { priority?: "normal" | "high" }): Promise<void> {
    this.assertNotDisposed();
    cwd = resolve(cwd);
    const target = this.ensureWorkspaceTarget(cwd);
    try {
      if (target.folderMissing) {
        await this.resumeWorkspaceIfFolderRestored(target);
      }
      await this.refreshWorkspaceTarget(target, {
        origin: "demand",
        force: false,
        refreshStructure: true,
        refreshWorktree: true,
        includeForge: false,
        reason: "refresh",
        queueIfBusy: false,
        movedRemoteRefs: new Set(),
      });
      this.scheduleWorkspaceObservationSetup(target);
    } finally {
      if (!this.hasAnyWorkspaceListeners(target)) {
        this.scheduleOrphanWorkspaceRelease(target);
      }
    }
  }

  async requestWorkingTreeWatch(
    cwd: string,
    onChange: () => void,
  ): Promise<{ repoRoot: string | null; unsubscribe: () => void }> {
    this.assertNotDisposed();
    cwd = resolve(cwd);
    const target = await this.ensureWorkingTreeWatchTarget(cwd);
    target.listeners.add(onChange);

    return {
      repoRoot: target.repoRoot,
      unsubscribe: () => {
        this.removeWorkingTreeWatchListener(target.cwd, onChange);
      },
    };
  }

  scheduleRefreshForCwd(cwd: string): void {
    this.assertNotDisposed();
    cwd = resolve(cwd);
    const target = this.workspaceTargets.get(cwd);
    if (!target) {
      return;
    }
    if (target.folderMissing) {
      void this.resumeWorkspaceIfFolderRestored(target);
      return;
    }
    this.scheduleWorkspaceRefresh(target, { origin: "demand", queueIfBusy: false });
  }

  private getTargetRepoCommonDir(target: WorkspaceGitTarget | undefined): string | null {
    return (
      target?.repoGitRoot ?? (target?.latestFacts?.isGit ? target.latestFacts.gitCommonDir : null)
    );
  }

  onWorkspaceStateMayHaveChanged(cwd: string): void {
    this.assertNotDisposed();
    const normalizedCwd = resolve(cwd);
    const target = this.workspaceTargets.get(normalizedCwd);
    this.metadataReader.invalidateWorktree(normalizedCwd, {
      commonDir: this.getTargetRepoCommonDir(target),
    });
    this.checkoutIdentityCache.delete(normalizedCwd);
    this.invalidateForge(normalizedCwd);
    if (!target || target.closed) {
      this.retainedSnapshots.delete(normalizedCwd);
      this.notifySnapshotInvalidated(normalizedCwd);
      return;
    }
    if (target.folderMissing) {
      void this.resumeWorkspaceIfFolderRestored(target);
      return;
    }
    this.resumeRepoFetchIfPausedOrErrored(target);
    this.scheduleWorkspaceRefresh(target, {
      origin: "demand",
      force: true,
      includeForge: true,
      reason: "external-state-change",
    });
  }

  markUnwatchedStateStale(cwd: string): void {
    this.assertNotDisposed();
    const normalizedCwd = resolve(cwd);
    const target = this.workspaceTargets.get(normalizedCwd);
    if (target && !target.closed && target.listeners.size > 0) {
      return;
    }
    this.metadataReader.invalidateWorktree(normalizedCwd, {
      commonDir: this.getTargetRepoCommonDir(target),
    });
    this.checkoutIdentityCache.delete(normalizedCwd);
    this.invalidateForge(normalizedCwd);
    this.retainedSnapshots.delete(normalizedCwd);
    if (target && !target.closed) {
      target.latestGitLoadedAtMs = null;
      target.latestForgeLoadedAtMs = null;
      target.latestFingerprint = null;
      if (target.refreshState.status === "in-flight") {
        target.refreshState.invalidated = true;
      }
    }
    this.notifySnapshotInvalidated(normalizedCwd);
  }

  private notifySnapshotInvalidated(cwd: string): void {
    for (const listener of this.snapshotInvalidatedListeners) {
      try {
        listener(cwd);
      } catch (error) {
        this.logger.warn({ err: error, cwd }, "Workspace git invalidation listener threw");
      }
    }
  }

  /**
   * Drop the resolved forge adapter's cached state for a cwd. Goes through the
   * resolver so it targets the same adapter instance the poller reads — used by
   * git mutations to force a fresh forge status on the next refresh.
   */
  invalidateForge(cwd: string): void {
    this.assertNotDisposed();
    this.forgeResolver.invalidate(resolve(cwd));
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    this.disposeController.abort(new WorkspaceGitServiceDisposedError());
    this.workspaceRefreshLimit.clearQueue();
    this.workspaceObservationSetupLimit.clearQueue();

    for (const target of this.workspaceTargets.values()) {
      this.closeWorkspaceTarget(target);
    }
    this.workspaceTargets.clear();

    for (const target of this.repoTargets.values()) {
      this.closeRepoTarget(target);
    }
    this.repoTargets.clear();

    for (const target of this.workingTreeWatchTargets.values()) {
      this.closeWorkingTreeWatchTarget(target);
    }
    this.workingTreeWatchTargets.clear();
    this.workingTreeWatchSetups.clear();
    this.workingTreeWatchResolutions.clear();
    this.workingTreeWatchAliases.clear();
    this.watchSetupTimeouts.clear();
    this.checkoutIdentityCache.clear();
    this.metadataReader.clear();
    this.retainedSnapshots.clear();
    for (const { timer } of this.prRefreshCooldowns.values()) {
      clearTimeout(timer);
    }
    this.prRefreshCooldowns.clear();
    this.snapshotUpdatedListeners.clear();
    this.snapshotInvalidatedListeners.clear();
    // Unsubscribing can remove a target while its Git command still owns the cwd.
    // Stop admission first, then drain those refreshes and the parent lookups they start.
    this.disposePromise = (async () => {
      await Promise.all([
        this.fileObserver.close(),
        Promise.allSettled(this.pendingRefreshes),
        Promise.allSettled(this.pendingCoverageProbes),
      ]);
      await Promise.allSettled(this.pendingForgeWebLookups);
    })();
    return this.disposePromise;
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new WorkspaceGitServiceDisposedError();
    }
  }

  private ensureWorkspaceTarget(cwd: string): WorkspaceGitTarget {
    this.assertNotDisposed();
    const existingTarget = this.workspaceTargets.get(cwd);
    if (existingTarget) {
      return existingTarget;
    }

    return this.createWorkspaceTarget(cwd);
  }

  private readAuxiliaryCache<T>(
    cache: LRUCache<string, WorkspaceGitAuxiliaryReadCacheEntry<T>>,
    key: string,
    options: WorkspaceGitReadOptions | undefined,
    load: () => Promise<T>,
  ): Promise<T> {
    this.assertNotDisposed();
    if (options?.force && !options.reason) {
      throw new Error("WorkspaceGitService forced read requires a reason");
    }

    const entry = this.ensureAuxiliaryCacheEntry(cache, key);
    const nowMs = this.deps.now().getTime();
    if (!options?.force && entry.value !== null && entry.loadedAtMs !== null) {
      const ageMs = nowMs - entry.loadedAtMs;
      if (ageMs <= WORKSPACE_GIT_AUXILIARY_READ_TTL_MS) {
        return Promise.resolve(entry.value);
      }
      if (
        entry.lastShellOutAtMs !== null &&
        nowMs - entry.lastShellOutAtMs < WORKSPACE_GIT_INTERNAL_MIN_GAP_MS
      ) {
        return Promise.resolve(entry.value);
      }
    }

    if (entry.inFlight) {
      return entry.inFlight;
    }

    entry.lastShellOutAtMs = nowMs;
    entry.inFlight = load()
      .then((value) => {
        entry.value = value;
        entry.loadedAtMs = this.deps.now().getTime();
        return value;
      })
      .finally(() => {
        entry.inFlight = null;
      });
    return entry.inFlight;
  }

  private ensureAuxiliaryCacheEntry<T>(
    cache: LRUCache<string, WorkspaceGitAuxiliaryReadCacheEntry<T>>,
    key: string,
  ): WorkspaceGitAuxiliaryReadCacheEntry<T> {
    const existing = cache.get(key);
    if (existing) {
      return existing;
    }

    const entry: WorkspaceGitAuxiliaryReadCacheEntry<T> = {
      value: null,
      loadedAtMs: null,
      lastShellOutAtMs: null,
      inFlight: null,
    };
    cache.set(key, entry);
    return entry;
  }

  private ensureWorkingTreeWatchTarget(
    cwd: string,
    options?: { knownRepoRoot?: string | null },
  ): Promise<WorkingTreeWatchTarget> {
    this.assertNotDisposed();
    const targetCwd = this.workingTreeWatchAliases.get(cwd);
    if (targetCwd) {
      const existingTarget = this.workingTreeWatchTargets.get(targetCwd);
      if (existingTarget) {
        return Promise.resolve(existingTarget);
      }
      this.workingTreeWatchAliases.delete(cwd);
    }

    const existingResolution = this.workingTreeWatchResolutions.get(cwd);
    if (existingResolution) {
      return existingResolution;
    }

    const resolution = this.resolveWorkingTreeWatchTarget(cwd, options).finally(() => {
      if (this.workingTreeWatchResolutions.get(cwd) === resolution) {
        this.workingTreeWatchResolutions.delete(cwd);
      }
    });
    this.workingTreeWatchResolutions.set(cwd, resolution);
    return resolution;
  }

  private async resolveWorkingTreeWatchTarget(
    cwd: string,
    options?: { knownRepoRoot?: string | null },
  ): Promise<WorkingTreeWatchTarget> {
    const repoRoot =
      options?.knownRepoRoot !== undefined
        ? options.knownRepoRoot
        : await this.resolveCheckoutWatchRoot(cwd);
    const cwdPaths = repoRoot ? await GitObservationPaths.create(cwd) : null;
    this.assertNotDisposed();
    const targetCwd = repoRoot ?? cwd;
    const existingTarget = this.workingTreeWatchTargets.get(targetCwd);
    if (existingTarget) {
      this.rememberWorkingTreeWatchAlias(existingTarget, cwd);
      return existingTarget;
    }

    const existingSetup = this.workingTreeWatchSetups.get(targetCwd);
    if (existingSetup) {
      const target = await existingSetup;
      this.rememberWorkingTreeWatchAlias(target, cwd);
      return target;
    }

    const watchPath = repoRoot && cwdPaths?.matches(repoRoot) ? cwd : targetCwd;
    const setup = this.createWorkingTreeWatchTarget(targetCwd, watchPath, repoRoot).finally(() => {
      if (this.workingTreeWatchSetups.get(targetCwd) === setup) {
        this.workingTreeWatchSetups.delete(targetCwd);
      }
    });
    this.workingTreeWatchSetups.set(targetCwd, setup);
    const target = await setup;
    this.rememberWorkingTreeWatchAlias(target, cwd);
    return target;
  }

  private rememberWorkingTreeWatchAlias(target: WorkingTreeWatchTarget, cwd: string): void {
    target.aliases.add(cwd);
    this.workingTreeWatchAliases.set(cwd, target.cwd);
  }

  private createWorkspaceTarget(cwd: string): WorkspaceGitTarget {
    const retained = this.retainedSnapshots.get(cwd);
    const target: WorkspaceGitTarget = {
      gitDirPaths: null,
      cwd,
      listeners: new Set(),
      forgeListeners: new Set(),
      releaseTimer: null,
      workingTreeWatchTarget: null,
      debounceTimer: null,
      pendingDebounceRequest: null,
      observationReensureTimer: null,
      forgePrStatusPollSubscription: null,
      forgePrStatusPollKey: null,
      probingForgeRemoteUrl: null,
      refreshState: { status: "idle" },
      latestGit: null,
      latestGitLoadedAtMs: null,
      latestForge: null,
      latestForgeWeb: null,
      forgeWebLookupEntry: null,
      forgeRefreshedForRemote: null,
      latestForgeLoadedAtMs: null,
      latestForgeFallbackError: null,
      publishedForgeStatus: retained?.publishedForgeStatus ?? null,
      explicitPrRefresh: null,
      prRefreshError: retained?.prRefreshError ?? null,
      retainedSnapshot: retained ?? null,
      retainedPullRequestLookupTarget: retained?.pullRequestLookupTarget ?? null,
      latestSnapshot: null,
      latestSnapshotLoadedAtMs: null,
      latestFacts: null,
      latestMergeBase: null,
      factsPromise: null,
      pendingInitialFacts: null,
      latestFingerprint: retained?.snapshot ? JSON.stringify(retained.snapshot) : null,
      lastShellOutAtMs: null,
      repoGitRoot: null,
      observationSetupPromise: null,
      observationSetupComplete: false,
      folderMissing: retained?.folderMissing ?? false,
      folderRestorePromise: null,
      closed: false,
      generation: this.nextWorkspaceTargetGeneration++,
    };

    this.workspaceTargets.set(cwd, target);
    return target;
  }

  private hydrateTargetFromRetainedSnapshotForForgePoll(
    target: WorkspaceGitTarget,
    retained: RetainedWorkspaceSnapshot,
    snapshot: WorkspaceGitRuntimeSnapshot,
  ): void {
    target.latestGit = snapshot.git;
    target.latestForge = snapshot.forge;
    target.latestForgeWeb = retained.forgeWeb;
    target.latestSnapshot = snapshot;
    target.latestFingerprint = JSON.stringify(snapshot);
    target.retainedPullRequestLookupTarget = retained.pullRequestLookupTarget;
    if (retained.forgeLoaded && snapshotHasLoadedForge(snapshot)) {
      target.latestForgeLoadedAtMs = this.deps.now().getTime();
    } else {
      target.latestForgeLoadedAtMs = null;
    }
    target.latestGitLoadedAtMs = null;
    target.retainedSnapshot = null;
    this.retainedSnapshots.delete(target.cwd);
  }

  private scheduleForgeOnlyInitialRefresh(target: WorkspaceGitTarget): void {
    queueMicrotask(() => {
      if (!this.isActiveForgeObservedWorkspaceTarget(target) || target.latestGit) {
        return;
      }
      void this.refreshWorkspaceTarget(target, {
        origin: "observation",
        force: false,
        refreshStructure: true,
        refreshWorktree: false,
        includeForge: true,
        reason: "forge-observe-init",
        queueIfBusy: false,
        movedRemoteRefs: new Set(),
      });
    });
  }

  private buildCheckoutGitCommand(
    provenance: string,
    options?: GitCommandRunnerOptions,
  ): RunGitCommand {
    return withManagedGitDiscoveryCeiling(createRunGitCommand(provenance, options), this.paseoHome);
  }

  private buildDirectGitCommand(
    provenance: string,
    options?: GitCommandRunnerOptions,
  ): RunGitCommand {
    return this.deps.createRunGitCommand(provenance, options);
  }

  private hasSeededSnapshot(target: WorkspaceGitTarget): boolean {
    return (
      Boolean(this.retainedSnapshots.peek(target.cwd)?.snapshot) || target.latestSnapshot !== null
    );
  }

  private settlePendingInitialFacts(input: {
    target: WorkspaceGitTarget;
    pending: PendingInitialFacts | null;
    outcome?: PendingInitialFactsOutcome;
  }): void {
    if (!input.pending) {
      return;
    }
    if (input.target.pendingInitialFacts === input.pending) {
      input.target.pendingInitialFacts = null;
    }
    let outcome: PendingInitialFactsOutcome;
    if (input.outcome) {
      outcome = input.outcome;
    } else if (input.target.latestFacts) {
      outcome = { kind: "facts", facts: input.target.latestFacts };
    } else {
      outcome = { kind: "skipped" };
    }
    input.pending.resolve(outcome);
  }

  private scheduleInitialWorkspaceRefresh(target: WorkspaceGitTarget): void {
    const hasSeededSnapshot = this.hasSeededSnapshot(target);
    let pending = target.pendingInitialFacts;
    if (!pending && !target.latestFacts) {
      let resolveFacts!: (outcome: PendingInitialFactsOutcome) => void;
      const promise = new Promise<PendingInitialFactsOutcome>((resolvePromise) => {
        resolveFacts = resolvePromise;
      });
      pending = { promise, resolve: resolveFacts };
      target.pendingInitialFacts = pending;
    }
    queueMicrotask(() => {
      if (!this.isActiveObservedWorkspaceTarget(target) || target.latestGitLoadedAtMs !== null) {
        this.settlePendingInitialFacts({ target, pending });
        return;
      }
      void this.refreshWorkspaceTarget(target, {
        origin: hasSeededSnapshot ? "observation" : "initial",
        force: false,
        refreshStructure: true,
        refreshWorktree: true,
        includeForge: false,
        reason: hasSeededSnapshot ? "revalidate" : "initial",
        queueIfBusy: false,
        movedRemoteRefs: new Set(),
      }).finally(() => {
        this.settlePendingInitialFacts({ target, pending });
      });
    });
  }

  private scheduleBackgroundRevalidation(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
  ): void {
    queueMicrotask(() => {
      if (
        this.disposed ||
        target.closed ||
        target.folderMissing ||
        this.hasLiveGitSnapshot(target) ||
        this.workspaceTargets.get(target.cwd) !== target
      ) {
        if (!this.hasAnyWorkspaceListeners(target)) {
          this.scheduleOrphanWorkspaceRelease(target);
        }
        return;
      }
      void this.refreshWorkspaceTarget(target, {
        ...request,
        origin: "observation",
        reason: `${request.reason}:revalidate`,
        queueIfBusy: false,
      });
    });
  }

  private scheduleWorkspaceObservationSetup(target: WorkspaceGitTarget): void {
    if (
      target.observationSetupComplete ||
      target.observationSetupPromise ||
      !this.isActiveObservedWorkspaceTarget(target)
    ) {
      return;
    }

    target.observationSetupPromise = this.workspaceObservationSetupLimit(async () => {
      if (!this.isActiveObservedWorkspaceTarget(target)) {
        return;
      }
      await this.setupWorkspaceObservation(target);
    })
      .catch((error) => {
        if (this.disposed || !this.isActiveObservedWorkspaceTarget(target)) {
          return;
        }
        this.logger.warn(
          { err: error, cwd: target.cwd },
          "Failed to set up workspace git observation",
        );
      })
      .finally(() => {
        target.observationSetupPromise = null;
      });
  }

  private async setupWorkspaceObservation(target: WorkspaceGitTarget): Promise<void> {
    const facts = await this.getFactsForObservation(target);
    if (!facts || !this.isActiveObservedWorkspaceTarget(target)) {
      return;
    }
    const watchCwd = facts.isGit ? facts.worktreeRoot : target.cwd;
    const workingTreeTargetPromise = this.ensureWorkingTreeWatchTarget(watchCwd, {
      knownRepoRoot: facts.isGit ? facts.worktreeRoot : null,
    });
    const workingTreeTarget = await workingTreeTargetPromise;
    if (!this.isActiveObservedWorkspaceTarget(target)) {
      queueMicrotask(() => this.closeWorkingTreeWatchTargetIfUnused(workingTreeTarget));
      return;
    }
    if (target.workingTreeWatchTarget !== workingTreeTarget) {
      if (target.workingTreeWatchTarget) {
        this.removeWorkspaceWorkingTreeLink(target.workingTreeWatchTarget, target.cwd);
      }
      target.workingTreeWatchTarget = workingTreeTarget;
    }
    workingTreeTarget.workspaceKeys.add(target.cwd);

    if (!facts.isGit || !facts.absoluteGitDir) {
      target.observationSetupComplete = true;
      return;
    }
    await this.promoteWorkingTreeWatchTarget(workingTreeTarget, facts.worktreeRoot);
    const gitDir = facts.absoluteGitDir;
    const gitDirPaths = target.gitDirPaths?.matches(gitDir)
      ? target.gitDirPaths
      : await GitObservationPaths.create(gitDir);
    if (!this.isActiveObservedWorkspaceTarget(target)) return;
    target.gitDirPaths = gitDirPaths;
    const repoGitRoot = facts.gitCommonDir ?? (await this.resolveWorkspaceGitRefsRoot(gitDir));
    if (!this.isActiveObservedWorkspaceTarget(target)) {
      return;
    }
    target.repoGitRoot = repoGitRoot;
    await this.ensureRepoTarget(target);
    if (this.isActiveObservedWorkspaceTarget(target)) {
      target.observationSetupComplete = true;
      this.refreshAfterWorkingTreeCoverage(target);
    }
  }

  // Watchers report only changes made after they subscribe, and the initial
  // snapshot is read in parallel with observation setup, so an edit or branch
  // switch in between reaches no watcher. Probe once with a lightweight
  // `git status --porcelain=v2 --branch` after watchers subscribe and only
  // schedule a structural or worktree refresh when state actually moved.
  // Degraded polling keeps its own cadence.
  private refreshAfterWorkingTreeCoverage(target: WorkspaceGitTarget): void {
    if (!target.workingTreeWatchTarget?.subscription) {
      return;
    }
    const probePromise = this.runCoverageRefreshIfChanged(target)
      .catch(() => {
        // Target disposal or transient errors during probe are non-fatal; live watchers own updates.
      })
      .finally(() => {
        this.pendingCoverageProbes.delete(probePromise);
      });
    this.pendingCoverageProbes.add(probePromise);
  }

  private hasActiveCoverageSubscription(target: WorkspaceGitTarget): boolean {
    return (
      this.isActiveObservedWorkspaceTarget(target) &&
      Boolean(target.workingTreeWatchTarget?.subscription)
    );
  }

  private scheduleCoverageRefresh(target: WorkspaceGitTarget, scope?: "worktree"): void {
    void this.refreshWorkspaceTarget(
      target,
      this.buildScheduledRefreshRequest({
        origin: "observation",
        ...(scope ? { scope } : {}),
        reason: "observation-established",
      }),
    );
  }

  private async hasMetadataStampChanged(
    latestFacts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
  ): Promise<boolean> {
    if (latestFacts.metadataStatStamp === undefined) {
      return false;
    }
    const currentMetadataStamp = await readGitMetadataStatStamp({
      absoluteGitDir: latestFacts.absoluteGitDir,
      gitCommonDir: latestFacts.gitCommonDir,
      watchedRefs: [latestFacts.comparisonBaseRef, latestFacts.defaultBaseRef],
    });
    return currentMetadataStamp !== latestFacts.metadataStatStamp;
  }

  private async runCoverageRefreshIfChanged(target: WorkspaceGitTarget): Promise<void> {
    if (target.refreshState.status === "in-flight") {
      await target.refreshState.promise.catch(() => {});
    }
    if (!this.hasActiveCoverageSubscription(target)) {
      return;
    }

    const latestGit = target.latestGit;
    const latestFacts = target.latestFacts;
    if (!latestGit?.isGit || !latestFacts?.isGit) {
      this.scheduleCoverageRefresh(target);
      return;
    }

    if (await this.hasMetadataStampChanged(latestFacts)) {
      if (this.hasActiveCoverageSubscription(target)) {
        this.scheduleCoverageRefresh(target);
      }
      return;
    }
    if (!this.hasActiveCoverageSubscription(target)) {
      return;
    }

    const runProbeGitCommand = withManagedGitDiscoveryCeiling(
      createRunGitCommand("workspace-refresh:observation-coverage-probe", {
        priority: "background",
      }),
      this.paseoHome,
    );
    const probe = await this.deps.readCheckoutCoverageState(target.cwd, {
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      logger: this.logger,
      runGitCommand: runProbeGitCommand,
    });
    if (!this.hasActiveCoverageSubscription(target)) {
      return;
    }

    if (!probe || hasCoverageStructuralChange(probe, latestGit, latestFacts)) {
      this.scheduleCoverageRefresh(target);
      return;
    }

    if (probe.isDirty !== latestGit.isDirty || probe.isDirty) {
      this.scheduleCoverageRefresh(target, "worktree");
    }
  }

  private async getFactsForObservation(
    target: WorkspaceGitTarget,
  ): Promise<CheckoutSnapshotFacts | null> {
    if (target.latestFacts) {
      return target.latestFacts;
    }
    if (target.pendingInitialFacts) {
      const outcome = await target.pendingInitialFacts.promise;
      if (!this.isActiveObservedWorkspaceTarget(target)) {
        return null;
      }
      if (outcome.kind === "facts") {
        return outcome.facts;
      }
      if (outcome.kind === "failed") {
        throw outcome.error;
      }
      if (target.latestFacts) {
        return target.latestFacts;
      }
    }
    const runObservationGitCommand = this.hasSeededSnapshot(target)
      ? this.observationFactsBackgroundGit
      : this.observationFactsGit;
    return this.loadCheckoutFacts(target, {
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      logger: this.logger,
      runGitCommand: runObservationGitCommand,
      metadataReader: this.metadataReader,
    });
  }

  private loadCheckoutFacts(
    target: WorkspaceGitTarget,
    context: CheckoutContext,
  ): Promise<CheckoutSnapshotFacts> {
    if (target.factsPromise) {
      return target.factsPromise;
    }

    const promise = this.deps
      .getCheckoutSnapshotFacts(target.cwd, context)
      .then(
        (facts) => {
          if (!target.closed) target.latestFacts = facts;
          if (target.pendingInitialFacts) {
            this.settlePendingInitialFacts({
              target,
              pending: target.pendingInitialFacts,
              outcome: { kind: "facts", facts },
            });
          }
          return facts;
        },
        (error: unknown) => {
          if (target.pendingInitialFacts) {
            this.settlePendingInitialFacts({
              target,
              pending: target.pendingInitialFacts,
              outcome: { kind: "failed", error },
            });
          }
          throw error;
        },
      )
      .finally(() => {
        if (target.factsPromise === promise) {
          target.factsPromise = null;
        }
      });
    target.factsPromise = promise;
    return promise;
  }

  private hasAnyWorkspaceListeners(target: WorkspaceGitTarget): boolean {
    return target.listeners.size > 0 || target.forgeListeners.size > 0;
  }

  private isActiveObservedWorkspaceTarget(target: WorkspaceGitTarget): boolean {
    return (
      !target.closed &&
      !target.folderMissing &&
      target.listeners.size > 0 &&
      this.workspaceTargets.get(target.cwd) === target
    );
  }

  private isActiveForgeObservedWorkspaceTarget(target: WorkspaceGitTarget): boolean {
    return (
      !target.closed &&
      !target.folderMissing &&
      this.hasAnyWorkspaceListeners(target) &&
      this.workspaceTargets.get(target.cwd) === target
    );
  }

  private async createWorkingTreeWatchTarget(
    cwd: string,
    watchPath: string,
    repoRoot: string | null,
  ): Promise<WorkingTreeWatchTarget> {
    const ignoredDirectories = repoRoot
      ? (await this.loadIgnoredDirs(watchPath)).ignored
      : new Set<string>();
    const paths = await GitObservationPaths.create(watchPath);
    this.assertNotDisposed();
    const target: WorkingTreeWatchTarget = {
      paths,
      acceptsEvent: paths.createEventFilter([join(watchPath, ".git"), ...ignoredDirectories]),
      cwd,
      watchPath,
      repoRoot,
      subscription: null,
      ignoredDirectories,
      precision: "exact",
      appliedIgnoreList: [],
      ignoredDirectoriesRefreshPromise: null,
      ignoredDirectoriesRefreshRequested: false,
      knownDirectories: new Set(),
      pendingKnownDirectories: new Set(),
      ignoreRefreshTimer: null,
      ignoreRefreshDeadlineMs: null,
      aliases: new Set([cwd]),
      workspaceKeys: new Set(),
      fallbackPolling: false,
      fallbackPollTimer: null,
      fallbackPollQuietTickCount: 0,
      recovery: {
        attemptCount: 0,
        timer: null,
        establishedAt: null,
        setupKey: `working-tree:${paths.identity}`,
      },
      listeners: new Set(),
      closed: false,
    };

    this.workingTreeWatchTargets.set(cwd, target);
    this.workingTreeWatchAliases.set(cwd, cwd);
    const retryInMs = this.watchSetupRetryInMs(target.recovery);
    if (retryInMs > 0) {
      this.startWorkingTreeWatchFallback(target, "watcher_setup_failed");
      this.scheduleWorkingTreeWatchRecovery(target, retryInMs);
    } else {
      await this.startWorkingTreeSubscription(target);
    }
    this.assertNotDisposed();

    if (repoRoot === null) {
      this.startWorkingTreeWatchFallback(target, "not_a_git_checkout");
    }

    return target;
  }

  private async subscribeWithDeadline(
    watchPath: string,
    callback: FileObserverCallback,
    options: FileObserverOptions,
    onSubscribeSettled: () => void,
  ): Promise<FileObserverSubscription> {
    this.assertNotDisposed();
    const signal = this.disposeController.signal;
    const startedAtMs = this.deps.monotonicNow();
    let outcome: "pending" | "accepted" | "expired" = "pending";
    let timeout: NodeJS.Timeout | null = null;
    let removeAbortListener = () => {};
    let unsubscribePromise: Promise<void> | null = null;
    let subscriptionPromise: Promise<FileObserverSubscription>;
    // Abandoning the race is not enough: the observer's startup scan would keep walking the
    // tree after the deadline. Abort it so a timed-out attempt stops costing CPU.
    const setupController = new AbortController();
    try {
      subscriptionPromise = this.deps
        .subscribe(watchPath, callback, { ...options, signal: setupController.signal })
        .finally(onSubscribeSettled);
    } catch (error) {
      onSubscribeSettled();
      throw error;
    }
    void subscriptionPromise.then(
      (subscription) => {
        if (outcome === "expired" || signal.aborted) {
          unsubscribePromise ??= this.unsubscribeWatcherSubscription(subscription, watchPath);
          return unsubscribePromise;
        }
        return undefined;
      },
      () => undefined,
    );
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => {
        outcome = "expired";
        const error = new WorkspaceGitWatcherSubscriptionTimeoutError(watchPath);
        setupController.abort(error);
        reject(error);
      }, WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS);
    });
    const disposalPromise = new Promise<never>((_resolve, reject) => {
      const rejectForDisposal = () => {
        outcome = "expired";
        setupController.abort(signal.reason);
        reject(signal.reason);
      };
      if (signal.aborted) {
        rejectForDisposal();
        return;
      }
      signal.addEventListener("abort", rejectForDisposal, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", rejectForDisposal);
    });

    try {
      const subscription = await Promise.race([
        subscriptionPromise,
        timeoutPromise,
        disposalPromise,
      ]);
      if (signal.aborted) {
        outcome = "expired";
        unsubscribePromise ??= this.unsubscribeWatcherSubscription(subscription, watchPath);
        await unsubscribePromise;
        throw signal.reason;
      }
      // A synchronous stall can outlive the deadline and resolve `subscriptionPromise` in the
      // microtask queue before the expired timeout timer fires. Enforce the monotonic deadline
      // directly so late subscriptions still time out, clean up, and enter backoff.
      if (this.deps.monotonicNow() - startedAtMs >= WORKSPACE_GIT_WATCHER_SUBSCRIBE_TIMEOUT_MS) {
        outcome = "expired";
        const error = new WorkspaceGitWatcherSubscriptionTimeoutError(watchPath);
        setupController.abort(error);
        unsubscribePromise ??= this.unsubscribeWatcherSubscription(subscription, watchPath);
        await unsubscribePromise;
        throw error;
      }
      outcome = "accepted";
      return subscription;
    } finally {
      if (outcome === "pending") {
        outcome = "expired";
      }
      if (timeout) {
        clearTimeout(timeout);
      }
      removeAbortListener();
    }
  }

  private async unsubscribeWatcherSubscription(
    subscription: FileObserverSubscription,
    watchPath: string,
  ): Promise<void> {
    try {
      await subscription.unsubscribe();
    } catch (error) {
      this.logger.warn({ err: error, watchPath }, "Failed to stop watcher subscription");
    }
  }

  // Shared by startWorkingTreeSubscription and
  // replaceWorkingTreeIgnoredDirectories's applied-vs-desired gate so both
  // compute the same resolved ignore list.
  private workingTreeIgnoreList(target: WorkingTreeWatchTarget): string[] {
    return [join(target.watchPath, ".git"), ...target.ignoredDirectories];
  }

  private async startWorkingTreeSubscription(
    target: WorkingTreeWatchTarget,
    options?: { replaceFallback?: boolean },
  ): Promise<boolean> {
    const ignore = this.workingTreeIgnoreList(target);
    let abandoned = false;
    let activeSubscription: FileObserverSubscription | null = null;
    let watcherError: Error | null = null;
    let retryAfterLimit = false;
    let subscribeSettled = false;
    const markSubscribeSettled = () => {
      subscribeSettled = true;
      if (watcherError && !retryAfterLimit) {
        this.scheduleWorkingTreeWatchRecovery(target);
      }
    };
    try {
      const subscription = await this.subscribeWithDeadline(
        target.watchPath,
        (error, events) => {
          if (
            abandoned ||
            target.closed ||
            (activeSubscription && target.subscription !== activeSubscription)
          ) {
            return;
          }
          if (error) {
            if (watcherError) {
              return;
            }
            watcherError = error;
            this.watcherErrorCallbackCount += 1;
            retryAfterLimit = this.adoptChangesPrecisionAfterLimit(target, error);
            if (retryAfterLimit) {
              if (activeSubscription) {
                void this.replaceLimitedWorkingTreeWatch(target, activeSubscription);
              }
              return;
            }
            this.logger.warn(
              { err: error, cwd: target.cwd },
              "Working tree watcher error; using degraded polling",
            );
            this.degradeWorkingTreeWatch(target, "watcher_error");
            if (subscribeSettled) {
              this.scheduleWorkingTreeWatchRecovery(target);
            }
            return;
          }
          if (watcherError) {
            return;
          }
          // Without the inventory, an update of the root itself is a burst the platform dropped
          // (the event filter drops root paths): anything may have changed, and new directories
          // may hide in it, so it counts as discovered topology. Exact observation recovers the
          // burst's paths itself.
          const burstDropped =
            target.precision === "changes" &&
            events.some((event) => target.paths.matches(event.path));
          events = this.relevantWorkingTreeEvents(target, events);
          if (events.length === 0 && !burstDropped) return;
          const discovered = this.noteWorkingTreeDirectories(target, events) || burstDropped;
          if (events.some((event) => basename(event.path) === ".gitignore")) {
            void this.refreshWorkingTreeIgnoredDirectories(target);
          } else if (discovered) {
            this.scheduleWorkingTreeIgnoreRefresh(target);
          }
          this.notifyWorkingTreeChanged(target, "working-tree-watch");
        },
        { ignore, precision: target.precision },
        markSubscribeSettled,
      );
      if (watcherError) {
        abandoned = true;
        await this.unsubscribeWatcherSubscription(subscription, target.watchPath);
        throw watcherError;
      }
      if (
        target.closed ||
        (target.fallbackPolling && !options?.replaceFallback) ||
        target.subscription
      ) {
        abandoned = true;
        await this.unsubscribeWatcherSubscription(subscription, target.watchPath);
        return false;
      }
      activeSubscription = subscription;
      target.subscription = subscription;
      target.appliedIgnoreList = ignore;
      // Do not reset `attemptCount` here — `subscribe()` resolving proves
      // nothing about the watcher's health on a filesystem where it errors on
      // first use. Record when this subscription was established instead;
      // `scheduleWorkingTreeWatchRecovery` only resets the ladder once this
      // one has survived long enough to prove itself durable.
      target.recovery.establishedAt = this.deps.now().getTime();
      this.watchSetupTimeouts.delete(target.recovery.setupKey);
      if (options?.replaceFallback && target.repoRoot !== null) {
        target.fallbackPolling = false;
        if (target.fallbackPollTimer) {
          clearTimeout(target.fallbackPollTimer);
          target.fallbackPollTimer = null;
        }
      }
      return true;
    } catch (error) {
      abandoned = true;
      if (this.disposed || target.closed) {
        return false;
      }
      if (retryAfterLimit || this.adoptChangesPrecisionAfterLimit(target, error)) {
        return this.startWorkingTreeSubscription(target, options);
      }
      if (watcherError) return false;
      this.logger.warn(
        { err: error, cwd: target.cwd },
        "Failed to start working tree watcher; using degraded polling",
      );
      this.noteWatchSetupFailure(target.recovery, error);
      if (!options?.replaceFallback) {
        this.startWorkingTreeWatchFallback(target, "watcher_setup_failed");
      }
      this.scheduleWorkingTreeWatchRecovery(target);
      return false;
    }
  }

  private async replaceLimitedWorkingTreeWatch(
    target: WorkingTreeWatchTarget,
    subscription: FileObserverSubscription,
  ): Promise<void> {
    target.subscription = null;
    await this.unsubscribeWatcherSubscription(subscription, target.watchPath);
    this.scheduleWorkingTreeWatchRecovery(target, 0);
  }

  /**
   * Exact observation keeps an inventory of every entry and refuses trees past its limit. Status
   * only needs to know that something changed, so such a tree is watched without the inventory
   * instead of polled. Returns whether the target switched.
   */
  private adoptChangesPrecisionAfterLimit(target: WorkingTreeWatchTarget, error: unknown): boolean {
    if (!(error instanceof FileObservationLimitError) || target.precision === "changes") {
      return false;
    }
    target.precision = "changes";
    this.logger.info(
      { cwd: target.cwd, err: error },
      "Working tree too large for exact observation; watching for changes only",
    );
    return true;
  }

  private degradedPollDelayMs(quietTickCount: number): number {
    return Math.min(
      DEGRADED_GIT_POLL_MAX_INTERVAL_MS,
      DEGRADED_GIT_POLL_INTERVAL_MS * 2 ** quietTickCount,
    );
  }

  // A refresh that throws is swallowed by refreshWorkspaceTarget and leaves the fingerprint
  // alone, so it reads as a quiet tick and widens the gap. That is the intended outcome: a
  // repository whose Git commands keep failing is the last one to retry every 5 seconds.
  private async refreshDegradedPollTarget(
    workspaceTarget: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
  ): Promise<boolean> {
    if (await this.suspendWorkspaceIfFolderMissing(workspaceTarget)) {
      return false;
    }
    const fingerprintBefore = workspaceTarget.latestFingerprint;
    await this.refreshWorkspaceTarget(workspaceTarget, request);
    return workspaceTarget.latestFingerprint !== fingerprintBefore;
  }

  private async suspendWorkspaceIfFolderMissing(target: WorkspaceGitTarget): Promise<boolean> {
    if (target.folderMissing) {
      return true;
    }
    if (await this.deps.workspaceFolderExists(target.cwd)) {
      return false;
    }
    this.suspendWorkspaceWithMissingFolder(target);
    return true;
  }

  private suspendWorkspaceWithMissingFolder(target: WorkspaceGitTarget): void {
    if (target.folderMissing || target.closed || this.workspaceTargets.get(target.cwd) !== target) {
      return;
    }
    target.folderMissing = true;
    this.retainedSnapshots.delete(target.cwd);
    if (target.refreshState.status === "in-flight") {
      target.refreshState.queued = null;
    }
    this.detachWorkspaceFromRepoTarget(target);
    target.repoGitRoot = null;
    this.stopWorkspaceObservation(target);
    target.observationSetupComplete = false;
    this.scheduleMissingFolderProbe(target);
    this.logger.warn(
      { cwd: target.cwd },
      "Workspace folder no longer exists; suspended git observation until it is back",
    );
  }

  private isSuspendedWorkspaceTarget(target: WorkspaceGitTarget): boolean {
    return (
      target.folderMissing && !target.closed && this.workspaceTargets.get(target.cwd) === target
    );
  }

  private scheduleMissingFolderProbe(target: WorkspaceGitTarget): void {
    if (
      !this.isSuspendedWorkspaceTarget(target) ||
      target.observationReensureTimer ||
      target.folderRestorePromise
    ) {
      return;
    }
    target.observationReensureTimer = setTimeout(() => {
      target.observationReensureTimer = null;
      void this.resumeWorkspaceIfFolderRestored(target);
    }, WORKSPACE_GIT_OBSERVATION_REENSURE_INTERVAL_MS);
  }

  private resumeWorkspaceIfFolderRestored(target: WorkspaceGitTarget): Promise<void> {
    if (!target.folderMissing) {
      return Promise.resolve();
    }
    target.folderRestorePromise ??= this.resumeWorkspaceWithRestoredFolder(target).finally(() => {
      target.folderRestorePromise = null;
      this.scheduleMissingFolderProbe(target);
    });
    return target.folderRestorePromise;
  }

  private async resumeWorkspaceWithRestoredFolder(target: WorkspaceGitTarget): Promise<void> {
    if (!(await this.deps.workspaceFolderExists(target.cwd))) {
      return;
    }
    await target.observationSetupPromise;
    if (target.refreshState.status === "in-flight") {
      await target.refreshState.promise.catch(() => undefined);
    }
    if (!this.isSuspendedWorkspaceTarget(target)) {
      return;
    }
    target.latestFacts = null;
    target.latestMergeBase = null;
    target.folderMissing = false;
    await this.refreshWorkspaceTarget(target, {
      origin: "observation",
      force: false,
      refreshStructure: true,
      refreshWorktree: true,
      includeForge: target.latestSnapshot === null && target.listeners.size > 0,
      reason: "workspace-folder-restored",
      queueIfBusy: true,
      movedRemoteRefs: new Set(),
    });
    if (target.closed || this.workspaceTargets.get(target.cwd) !== target) {
      return;
    }
    target.observationSetupComplete = false;
    if (target.observationReensureTimer) {
      clearTimeout(target.observationReensureTimer);
      target.observationReensureTimer = null;
    }
    this.logger.info({ cwd: target.cwd }, "Workspace folder is back; resumed git observation");
    if (target.listeners.size > 0) {
      this.startWorkspaceSubscriptionTimers(target);
      this.scheduleWorkspaceObservationSetup(target);
    } else if (target.forgeListeners.size > 0) {
      this.updateForgePrStatusPollForTarget(target);
    }
  }

  private startWorkingTreeWatchFallback(
    target: WorkingTreeWatchTarget,
    reason: WorkingTreeWatchFallbackReason,
  ): void {
    if (this.disposed || target.closed || target.fallbackPolling) {
      return;
    }
    target.fallbackPolling = true;
    target.fallbackPollQuietTickCount = 0;
    const { cwd } = target;
    const poll = async () => {
      target.fallbackPollTimer = null;
      if (target.closed || this.workingTreeWatchTargets.get(target.cwd) !== target) {
        return;
      }
      const changes = await Promise.all(
        Array.from(target.workspaceKeys, async (workspaceKey) => {
          const workspaceTarget = this.workspaceTargets.get(workspaceKey);
          if (!workspaceTarget) {
            return false;
          }
          const changed = await this.refreshDegradedPollTarget(workspaceTarget, {
            origin: "observation",
            force: false,
            refreshStructure: target.repoRoot === null,
            refreshWorktree: true,
            includeForge: false,
            reason: "working-tree-watch-fallback",
            queueIfBusy: true,
            movedRemoteRefs: new Set(),
          });
          if (target.repoRoot === null && workspaceTarget.latestGit?.isGit === true) {
            workspaceTarget.observationSetupComplete = false;
            this.scheduleWorkspaceObservationSetup(workspaceTarget);
          }
          return changed;
        }),
      );
      if (await this.deps.workspaceFolderExists(target.watchPath)) {
        this.notifyWorkingTreeConsumers(target);
      }
      if (!target.closed && (target.subscription === null || target.repoRoot === null)) {
        target.fallbackPollQuietTickCount = changes.some(Boolean)
          ? 0
          : target.fallbackPollQuietTickCount + 1;
        target.fallbackPollTimer = setTimeout(
          poll,
          this.degradedPollDelayMs(target.fallbackPollQuietTickCount),
        );
      } else {
        target.fallbackPolling = false;
      }
    };
    target.fallbackPollTimer = setTimeout(poll, DEGRADED_GIT_POLL_INTERVAL_MS);
    this.logger.warn(
      {
        cwd,
        intervalMs: DEGRADED_GIT_POLL_INTERVAL_MS,
        maxIntervalMs: DEGRADED_GIT_POLL_MAX_INTERVAL_MS,
        reason,
      },
      "Working tree watcher unavailable; using bounded polling fallback",
    );
  }

  private degradeWorkingTreeWatch(target: WorkingTreeWatchTarget, reason: "watcher_error"): void {
    const subscription = target.subscription;
    target.subscription = null;
    if (subscription) {
      void this.unsubscribeWatcherSubscription(subscription, target.watchPath);
    }
    this.notifyWorkingTreeChanged(target, "working-tree-watch-error");
    this.startWorkingTreeWatchFallback(target, reason);
  }

  /**
   * Advances the recovery backoff ladder and returns the delay to wait
   * before the next attempt. `attemptCount` only resets to 0 here, and only
   * when the subscription being replaced was established long enough ago to
   * have proven itself durable (>= `WATCH_RECOVERY_MAX_DELAY_MS`) — otherwise
   * a filesystem that accepts `subscribe()` but errors immediately on every
   * attempt (SMB/NFS, Docker virtiofs, some FUSE) would reset the ladder to 0
   * on every cycle and the backoff would never engage. Shared by the
   * working-tree and repo-metadata recovery paths so both apply the same
   * rule.
   */
  private advanceWatchRecoveryLadder(recovery: WatchRecoveryState): number {
    if (
      recovery.establishedAt !== null &&
      this.deps.now().getTime() - recovery.establishedAt >= WATCH_RECOVERY_MAX_DELAY_MS
    ) {
      recovery.attemptCount = 0;
    }
    recovery.establishedAt = null;
    recovery.attemptCount += 1;
    const ladderDelayMs = Math.min(
      WATCH_RECOVERY_BASE_DELAY_MS *
        2 ** Math.min(recovery.attemptCount - 1, WATCH_RECOVERY_MAX_BACKOFF_STEPS),
      WATCH_RECOVERY_MAX_DELAY_MS,
    );
    const timeout = this.getWatchSetupTimeout(recovery);
    if (!timeout) {
      return ladderDelayMs;
    }
    const delayMs = Math.max(ladderDelayMs, timeout.delayMs);
    // Resume the retry that is actually scheduled, even if the ordinary
    // recovery ladder asks for a longer wait than the setup-timeout ladder.
    timeout.retryAtMs = this.deps.now().getTime() + delayMs;
    return delayMs;
  }

  private watchSetupRetryInMs(recovery: WatchRecoveryState): number {
    const timeout = this.getWatchSetupTimeout(recovery);
    return timeout ? timeout.retryAtMs - this.deps.now().getTime() : 0;
  }

  private getWatchSetupTimeout(recovery: WatchRecoveryState): WatchSetupTimeout | undefined {
    const timeout = this.watchSetupTimeouts.get(recovery.setupKey);
    if (
      timeout &&
      timeout.retryAtMs + WATCH_SETUP_TIMEOUT_RECOVERY_MAX_DELAY_MS <= this.deps.now().getTime()
    ) {
      this.watchSetupTimeouts.delete(recovery.setupKey);
      return undefined;
    }
    return timeout;
  }

  private noteWatchSetupFailure(recovery: WatchRecoveryState, error: unknown): void {
    if (!(error instanceof WorkspaceGitWatcherSubscriptionTimeoutError)) {
      return;
    }

    const previous = this.getWatchSetupTimeout(recovery);
    const delayMs = previous
      ? Math.min(previous.delayMs * 2, WATCH_SETUP_TIMEOUT_RECOVERY_MAX_DELAY_MS)
      : WATCH_RECOVERY_BASE_DELAY_MS;
    const retryAtMs = this.deps.now().getTime() + delayMs;
    // Age out history after one hour beyond the pending retry. No timers
    // remain active once the last listener releases the watcher.
    this.watchSetupTimeouts.set(recovery.setupKey, {
      delayMs,
      retryAtMs,
    });
  }

  private scheduleWorkingTreeWatchRecovery(
    target: WorkingTreeWatchTarget,
    retryInMs?: number,
  ): void {
    if (target.closed || target.subscription || target.recovery.timer) {
      return;
    }
    const delayMs = retryInMs ?? this.advanceWatchRecoveryLadder(target.recovery);
    target.recovery.timer = setTimeout(() => {
      target.recovery.timer = null;
      void this.recoverWorkingTreeWatch(target).catch((error) => {
        if (this.disposed || target.closed) {
          return;
        }
        this.logger.warn({ err: error }, "Git watcher recovery failed; retrying with backoff");
        this.scheduleWorkingTreeWatchRecovery(target);
      });
    }, delayMs);
  }

  private async recoverWorkingTreeWatch(target: WorkingTreeWatchTarget): Promise<void> {
    if (target.closed || target.subscription) {
      return;
    }
    if (!(await this.deps.workspaceFolderExists(target.watchPath))) {
      this.scheduleWorkingTreeWatchRecovery(target);
      return;
    }
    await this.refreshWorkingTreeIgnoredDirectories(target);
    if (target.closed || target.subscription) {
      return;
    }
    const recovered = await this.startWorkingTreeSubscription(target, {
      replaceFallback: target.fallbackPolling,
    });
    if (!recovered) {
      this.scheduleWorkingTreeWatchRecovery(target);
      return;
    }
    this.logger.info({ cwd: target.cwd }, "Working tree watcher recovered");
    this.notifyWorkingTreeChanged(target, "working-tree-watch-recovered");
  }

  private async promoteWorkingTreeWatchTarget(
    target: WorkingTreeWatchTarget,
    repoRoot: string,
  ): Promise<void> {
    if (target.repoRoot !== null) {
      return;
    }
    target.repoRoot = repoRoot;
    if (target.subscription && target.fallbackPolling) {
      target.fallbackPolling = false;
      if (target.fallbackPollTimer) {
        clearTimeout(target.fallbackPollTimer);
        target.fallbackPollTimer = null;
      }
    }
    await this.refreshWorkingTreeIgnoredDirectories(target);
  }

  /**
   * `git ls-files` reports ignored directories only once they exist, so the
   * ignore set must be re-read when new directory topology appears — not only
   * when the rules change. Keyed on `dirname` because FSEvents coalescing makes
   * the directory's own creation event unreliable; a file inside it proves it
   * exists either way.
   */
  private noteWorkingTreeDirectories(
    target: WorkingTreeWatchTarget,
    events: FileChange[],
  ): boolean {
    if (target.repoRoot === null) {
      return false;
    }
    this.removeDeletedKnownDirectories(target, events);
    const gitDir = join(target.watchPath, ".git");
    // Event paths have already been mapped into this subscription's established namespace.
    const matchesWatchPath = target.paths.matches;
    // One new directory is enough: the scheduled Git query inventories every
    // ignored directory that exists by then. Stop before a large event batch
    // multiplies containment checks across all its new directories.
    for (const event of events) {
      const directory = dirname(event.path);
      // Cheap Set lookup first — the steady-state case where the directory is
      // already known do not need another root comparison.
      if (target.knownDirectories.has(directory) || matchesWatchPath(directory)) {
        continue;
      }
      // `directory` and `gitDir`/`ignoredDirectory` all derive from the same
      // `target.watchPath` used to build this subscription, and `directory`
      // itself is the same `dirname(event.path)` value already trusted as a
      // plain string key by `target.knownDirectories.has()` above — no realpath
      // resolution needed for containment among values from this one source.
      if (!isPathInsideRoot(target.watchPath, directory)) {
        continue;
      }
      if (isPathInsideRoot(gitDir, directory)) {
        continue;
      }
      if (!target.acceptsEvent(directory)) {
        continue;
      }
      target.knownDirectories.add(directory);
      target.pendingKnownDirectories.add(directory);
      this.enforceKnownDirectoriesCap(target);
      return true;
    }
    return false;
  }

  /**
   * `knownDirectories` only ever grows in the loop above — nothing
   * previously dropped an entry once its directory was deleted from disk,
   * so a long-lived daemon over a tree that creates and deletes directories
   * (build output, temp dirs, a churning dependency tree) would accumulate
   * tombstones for the life of the target and slow every future
   * `pruneKnownDirectories` pass along with it. `FileChange` events arrive
   * for files too, and a delete of `dir/file.txt` does not mean `dir` is
   * gone, so this only acts once the deleted path is itself confirmed a
   * known directory — a cheap `Set.has()` first, so the common case (a file
   * delete) costs one lookup and returns, same as the fast path this method
   * feeds into. A directory delete does not guarantee a delete event for
   * everything beneath it (coalescing, an `rm -rf` of a populated tree), so
   * once a deleted path is confirmed known, this drops the whole known
   * subtree the same way `pruneKnownDirectories` drops a newly ignored one —
   * the deleted path is the containment root here instead of an ignored
   * root.
   */
  private removeDeletedKnownDirectories(
    target: WorkingTreeWatchTarget,
    events: FileChange[],
  ): void {
    if (target.knownDirectories.size === 0) {
      return;
    }
    for (const event of events) {
      if (event.type !== "delete" || !target.knownDirectories.has(event.path)) {
        continue;
      }
      for (const directory of target.knownDirectories) {
        if (!isPathInsideRoot(event.path, directory)) {
          continue;
        }
        target.knownDirectories.delete(directory);
        // Not required for correctness — both refresh outcomes tolerate a
        // stale entry that no longer resolves to anything live: a
        // successful refresh clears `pendingKnownDirectories` outright, and
        // a failed one's `rearmPendingKnownDirectories` no-ops a delete of
        // an already-absent key. Dropping it here keeps
        // `pendingKnownDirectories` a subset of `knownDirectories` at all
        // times instead of "true except right after a deletion."
        target.pendingKnownDirectories.delete(directory);
      }
    }
  }

  /**
   * See `WORKING_TREE_KNOWN_DIRECTORIES_MAX` for why clearing on overflow is
   * always safe. Runs only when this batch discovered at least one new
   * directory, since that is the only way `knownDirectories` grows.
   */
  private enforceKnownDirectoriesCap(target: WorkingTreeWatchTarget): void {
    if (target.knownDirectories.size <= WORKING_TREE_KNOWN_DIRECTORIES_MAX) {
      return;
    }
    target.knownDirectories.clear();
    target.pendingKnownDirectories.clear();
  }

  private scheduleWorkingTreeIgnoreRefresh(target: WorkingTreeWatchTarget): void {
    if (this.disposed || target.closed || target.repoRoot === null) {
      return;
    }
    const now = this.deps.now().getTime();
    target.ignoreRefreshDeadlineMs ??= now + WORKING_TREE_IGNORE_REFRESH_MAX_DELAY_MS;
    if (target.ignoreRefreshTimer) {
      clearTimeout(target.ignoreRefreshTimer);
    }
    const delayMs = Math.max(
      0,
      Math.min(WORKING_TREE_IGNORE_REFRESH_QUIET_MS, target.ignoreRefreshDeadlineMs - now),
    );
    target.ignoreRefreshTimer = setTimeout(() => {
      target.ignoreRefreshTimer = null;
      target.ignoreRefreshDeadlineMs = null;
      void this.refreshWorkingTreeIgnoredDirectories(target);
    }, delayMs);
  }

  /**
   * String-prefix containment, not `isRealpathInsideRoot`: every entry on
   * both sides is a plain path built from `target.watchPath` by this same
   * class (`dirname(event.path)` for `knownDirectories`, `resolve(watchPath,
   * ...)` for `ignoredDirectories` in `loadIgnoredDirs`) — no realpath
   * divergence to reconcile, per the same reasoning as
   * `noteWorkingTreeDirectories`. Normalizing each ignored root once up front
   * instead of recomputing per pair turns a 30k-known x 40-ignored scan from
   * ~26s of synchronous realpath syscalls into a bounded number of cheap
   * string comparisons.
   *
   * Case-folding still needs to happen for a Windows-looking root, same as
   * `isPathInsideRoot`/`isRealpathInsideRoot` in `../utils/path.js` — a
   * case-insensitive filesystem can report a known directory whose case
   * diverges from the git-reported ignored root. Since both sides derive
   * from the single `target.watchPath` for this target, whether to fold is
   * one decision for the whole call (`looksLikeDefiniteWindowsPath`
   * reused from `../utils/path.js`, not reimplemented here), not a per-pair
   * one — so it costs nothing beyond the already-precomputed prefixes.
   */
  private pruneKnownDirectories(target: WorkingTreeWatchTarget): void {
    if (target.ignoredDirectories.size === 0) {
      return;
    }
    const ignoredMatcher = createPathContainmentMatcher({
      roots: target.ignoredDirectories,
      compareAsWindows: looksLikeDefiniteWindowsPath(target.watchPath),
    });
    for (const directory of target.knownDirectories) {
      if (ignoredMatcher.matches(directory)) {
        target.knownDirectories.delete(directory);
      }
    }
  }

  /**
   * Undoes the "mark known" side effect of `noteWorkingTreeDirectories` for
   * every directory discovered since the last refresh that actually
   * completed, because this refresh did not — it fell back to the previous
   * ignore set (see `loadIgnoredDirs`). Leaving them in `knownDirectories`
   * would make the steady-state Set-lookup fast path in
   * `noteWorkingTreeDirectories` skip them forever, even though this refresh
   * never determined whether they are ignored. Removing them here re-arms
   * discovery: the next event under any of them is treated as unseen again,
   * so `noteWorkingTreeDirectories` schedules another refresh attempt.
   */
  private rearmPendingKnownDirectories(target: WorkingTreeWatchTarget): void {
    if (target.pendingKnownDirectories.size === 0) {
      return;
    }
    for (const directory of target.pendingKnownDirectories) {
      target.knownDirectories.delete(directory);
    }
    target.pendingKnownDirectories.clear();
  }

  private relevantWorkingTreeEvents(
    target: WorkingTreeWatchTarget,
    events: FileChange[],
  ): FileChange[] {
    const relevant: FileChange[] = [];
    // Watch backends may report the same path more than once in a batch.
    const acceptedPaths = new Map<string, boolean>();
    for (const event of events) {
      let accepted = acceptedPaths.get(event.path);
      if (accepted === undefined) {
        accepted = target.acceptsEvent(event.path);
        acceptedPaths.set(event.path, accepted);
      }
      if (accepted) relevant.push({ ...event, path: target.paths.toWatchPath(event.path) });
    }
    return relevant;
  }

  private refreshWorkingTreeIgnoredDirectories(target: WorkingTreeWatchTarget): Promise<void> {
    if (target.closed || target.repoRoot === null) {
      return Promise.resolve();
    }
    target.ignoredDirectoriesRefreshRequested = true;
    if (target.ignoredDirectoriesRefreshPromise) {
      return target.ignoredDirectoriesRefreshPromise;
    }

    const refreshPromise = (async () => {
      while (!target.closed && target.ignoredDirectoriesRefreshRequested) {
        target.ignoredDirectoriesRefreshRequested = false;
        try {
          await this.replaceWorkingTreeIgnoredDirectories(target);
        } catch (error) {
          this.logger.warn(
            { err: error, cwd: target.cwd },
            "Failed to refresh working tree watcher ignore paths",
          );
        }
      }
    })().finally(() => {
      if (target.ignoredDirectoriesRefreshPromise === refreshPromise) {
        target.ignoredDirectoriesRefreshPromise = null;
      }
    });
    target.ignoredDirectoriesRefreshPromise = refreshPromise;
    return refreshPromise;
  }

  private async replaceWorkingTreeIgnoredDirectories(
    target: WorkingTreeWatchTarget,
  ): Promise<void> {
    const { ignored: ignoredDirectories, failed } = await this.loadIgnoredDirs(
      target.watchPath,
      target.ignoredDirectories,
    );
    if (target.closed) {
      return;
    }
    if (failed) {
      // A failed `git ls-files` must not leave directories discovered since
      // the last completed refresh permanently marked known — see the
      // `pendingKnownDirectories` field comment. Re-arm them so the next
      // event under any of them is treated as unseen again and schedules
      // another refresh attempt.
      this.rearmPendingKnownDirectories(target);
    } else {
      target.pendingKnownDirectories.clear();
    }
    if (!this.haveSamePaths(target.ignoredDirectories, ignoredDirectories)) {
      target.ignoredDirectories = ignoredDirectories;
      target.acceptsEvent = target.paths.createEventFilter(this.workingTreeIgnoreList(target));
      this.pruneKnownDirectories(target);
    }
    if (target.fallbackPolling) {
      return;
    }
    const subscription = target.subscription;
    if (!subscription) {
      return;
    }
    // Compare against the resolved list the live subscription actually
    // accepted (`appliedIgnoreList`), not what git last reported
    // (`ignoredDirectories` alone) — the comparison and the value passed to
    // `updateIgnore` have to be the same array, or a skipped update would
    // otherwise latch forever.
    const next = this.workingTreeIgnoreList(target);
    if (this.haveSamePaths(new Set(target.appliedIgnoreList), new Set(next))) {
      return;
    }
    try {
      await subscription.updateIgnore(next);
      target.appliedIgnoreList = next;
    } catch (error) {
      // The observer can deliver the same failure through its callback first.
      if (target.subscription !== subscription) return;
      target.subscription = null;
      if (!target.closed && !target.fallbackPolling) {
        this.startWorkingTreeWatchFallback(target, "watcher_update_failed");
        this.scheduleWorkingTreeWatchRecovery(target);
      }
      this.logger.warn(
        { err: error, cwd: target.cwd },
        "Failed to update working tree watcher ignore paths",
      );
      return;
    }
    if (target.closed || target.fallbackPolling) {
      return;
    }
    this.notifyWorkingTreeChanged(target, "working-tree-watch-reconfigured");
  }

  private haveSamePaths(first: Set<string>, second: Set<string>): boolean {
    if (first.size !== second.size) {
      return false;
    }
    for (const path of first) {
      if (!second.has(path)) {
        return false;
      }
    }
    return true;
  }

  private notifyWorkingTreeChanged(target: WorkingTreeWatchTarget, reason: string): void {
    if (target.closed) {
      return;
    }
    this.notifyWorkingTreeConsumers(target);
    this.scheduleWorkingTreeRefreshes(target, reason);
  }

  private notifyWorkingTreeConsumers(target: WorkingTreeWatchTarget): void {
    for (const alias of target.aliases) {
      this.invalidateCheckoutDiffCache(alias, "uncommitted");
    }
    for (const listener of target.listeners) {
      listener();
    }
  }

  private scheduleWorkingTreeRefreshes(target: WorkingTreeWatchTarget, reason: string): void {
    for (const workspaceKey of target.workspaceKeys) {
      const workspaceTarget = this.workspaceTargets.get(workspaceKey);
      if (workspaceTarget) {
        this.scheduleWorkspaceRefresh(workspaceTarget, {
          origin: "observation",
          scope: "worktree",
          reason,
        });
      }
    }
  }

  private getWorkingTreeWatchTargetForWorkspace(
    workspaceTarget: WorkspaceGitTarget,
  ): WorkingTreeWatchTarget | null {
    const target = workspaceTarget.workingTreeWatchTarget;
    return target && !target.closed ? target : null;
  }

  private async resolveCheckoutWatchRoot(cwd: string): Promise<string | null> {
    try {
      const { stdout } = await this.observationWatchRootGit(["rev-parse", "--show-toplevel"], {
        cwd,
        envOverlay: READ_ONLY_GIT_ENV,
      });
      return parseGitRevParsePath(stdout);
    } catch {
      return null;
    }
  }

  private async resolveWorkspaceGitRefsRoot(gitDir: string): Promise<string> {
    return (await resolveGitCommonDir(gitDir)) ?? gitDir;
  }

  /**
   * `git rev-parse --git-common-dir` resolves against the caller's cwd spelling, so on Windows
   * `D:\Repo\.git` and `d:\repo\.git` can name one repository. Reuse the first spelling seen.
   */
  private findRepoTarget(repoGitRoot: string): RepoGitTarget | undefined {
    const exact = this.repoTargets.get(repoGitRoot);
    if (exact || !looksLikeDefiniteWindowsPath(repoGitRoot)) return exact;
    for (const [key, target] of this.repoTargets) {
      if (areEquivalentPaths(key, repoGitRoot)) return target;
    }
    return undefined;
  }

  private linkRepoTarget(repoTarget: RepoGitTarget, workspaceTarget: WorkspaceGitTarget): void {
    // Later lookups and detach read the workspace's key, so it must name the shared target.
    workspaceTarget.repoGitRoot = repoTarget.repoGitRoot;
    repoTarget.workspaceKeys.add(workspaceTarget.cwd);
  }

  private async ensureRepoTarget(workspaceTarget: WorkspaceGitTarget): Promise<void> {
    const repoGitRoot = workspaceTarget.repoGitRoot;
    if (!repoGitRoot || !this.isActiveObservedWorkspaceTarget(workspaceTarget)) {
      return;
    }

    const existingTarget = this.findRepoTarget(repoGitRoot);
    if (existingTarget) {
      this.linkRepoTarget(existingTarget, workspaceTarget);
      return;
    }

    const [paths, sharedConfig] = await Promise.all([
      GitObservationPaths.create(repoGitRoot),
      this.deps.readSharedGitConfig(repoGitRoot),
    ]);
    if (!this.isActiveObservedWorkspaceTarget(workspaceTarget)) return;
    const establishedTarget = this.findRepoTarget(repoGitRoot);
    if (establishedTarget) {
      this.linkRepoTarget(establishedTarget, workspaceTarget);
      return;
    }
    const repoTarget: RepoGitTarget = {
      paths,
      repoGitRoot,
      cwd: workspaceTarget.cwd,
      workspaceKeys: new Set([workspaceTarget.cwd]),
      subscription: null,
      fallbackPolling: false,
      fallbackPollTimer: null,
      fallbackPollQuietTickCount: 0,
      recovery: {
        attemptCount: 0,
        timer: null,
        establishedAt: null,
        setupKey: `repository-metadata:${paths.identity}`,
      },
      fetchState: { kind: "idle", remoteUrl: undefined },
      bufferedFetchMetadataEvents: [],
      recentFetchRemoteRefChanges: new Map(),
      knownRemoteRefs: null,
      knownRefs: null,
      objectsDir: null,
      packedRefsResolve: { inFlight: null, pending: false },
      packedRefsResolvePendingRequiresRefresh: false,
      packedRefsLoosePruneUntilMs: 0,
      sharedConfig,
      sharedConfigResolve: { inFlight: null, pending: false },
      closed: false,
    };
    this.repoTargets.set(repoGitRoot, repoTarget);
    const retryInMs = this.watchSetupRetryInMs(repoTarget.recovery);
    if (retryInMs > 0) {
      this.startRepoMetadataFallback(repoTarget);
      this.scheduleRepoMetadataWatchRecovery(repoTarget, retryInMs);
    } else {
      await this.startRepoMetadataObservation(repoTarget);
    }
    if (repoTarget.closed || this.repoTargets.get(repoGitRoot) !== repoTarget) {
      return;
    }

    const fetchWorkspaceTarget = Array.from(repoTarget.workspaceKeys)
      .map((workspaceKey) => this.workspaceTargets.get(workspaceKey))
      .find(
        (candidate): candidate is WorkspaceGitTarget =>
          candidate !== undefined && this.isActiveObservedWorkspaceTarget(candidate),
      );
    if (!fetchWorkspaceTarget) {
      return;
    }
    repoTarget.cwd = fetchWorkspaceTarget.cwd;
    await this.initializeRepoTargetFetch(repoTarget, fetchWorkspaceTarget);
  }

  private async initializeRepoTargetFetch(
    repoTarget: RepoGitTarget,
    fetchWorkspaceTarget: WorkspaceGitTarget,
  ): Promise<void> {
    const facts = fetchWorkspaceTarget.latestFacts;
    const hasOrigin =
      facts?.isGit === true
        ? facts.remoteUrl !== null
        : await this.deps.hasOriginRemote(fetchWorkspaceTarget.cwd);
    if (repoTarget.closed || this.repoTargets.get(repoTarget.repoGitRoot) !== repoTarget) {
      return;
    }
    if (repoTarget.fetchState.kind !== "idle") {
      return;
    }
    if (repoTarget.fetchState.remoteUrl !== undefined) {
      if (repoTarget.fetchState.remoteUrl !== null) {
        void this.runRepoFetch(repoTarget);
      }
      return;
    }
    let initialRemoteUrl: string | null | undefined;
    if (facts?.isGit === true) {
      initialRemoteUrl = facts.remoteUrl;
    } else if (hasOrigin) {
      initialRemoteUrl = fetchWorkspaceTarget.latestGit?.remoteUrl ?? undefined;
    } else {
      initialRemoteUrl = null;
    }
    repoTarget.fetchState = { kind: "idle", remoteUrl: initialRemoteUrl };
    if (hasOrigin) {
      void this.runRepoFetch(repoTarget);
    }
  }

  private async startRepoMetadataObservation(
    target: RepoGitTarget,
    options?: { replaceFallback?: boolean },
  ): Promise<boolean> {
    const paths = target.paths;
    const ignore = getPrunedGitMetadataPaths("common").map((path) =>
      join(target.repoGitRoot, path),
    );
    const matchesRepoGitRoot = paths.matches;
    const canary = this.deps.createWatcherLivenessCanary(target.repoGitRoot);
    let openedSubscription: FileObserverSubscription | null = null;
    let abandoned = false;
    let activeSubscription: FileObserverSubscription | null = null;
    let watcherErrored = false;
    let subscribeSettled = false;
    const markSubscribeSettled = () => {
      subscribeSettled = true;
      if (watcherErrored) {
        this.scheduleRepoMetadataWatchRecovery(target);
      }
    };
    try {
      const subscription = await this.subscribeWithDeadline(
        target.repoGitRoot,
        (error, events) => {
          if (
            abandoned ||
            target.closed ||
            (activeSubscription && target.subscription !== activeSubscription)
          ) {
            return;
          }
          const liveEvents = canary.filterEvents(
            events.map((event) => ({ ...event, path: paths.toWatchPath(event.path) })),
          );
          if (error) {
            if (watcherErrored) {
              return;
            }
            watcherErrored = true;
            this.watcherErrorCallbackCount += 1;
            this.logger.warn(
              { err: error, repoGitRoot: target.repoGitRoot },
              "Repository metadata watcher error; using degraded polling",
            );
            this.degradeRepoMetadataWatch(target);
            if (subscribeSettled) {
              this.scheduleRepoMetadataWatchRecovery(target);
            }
            return;
          }
          if (watcherErrored) {
            return;
          }
          if (liveEvents.length === 0) {
            return;
          }
          const relevantEvents = liveEvents.filter(
            (event) =>
              !matchesRepoGitRoot(event.path) &&
              ignore.every((ignoredPath) => !isPathInsideRoot(ignoredPath, event.path)),
          );
          if (relevantEvents.length > 0) {
            // Invalidate metadataReader immediately for all relevant repo events (including
            // remote-ref events buffered during an in-flight fetch) so the watcher epoch
            // never lags behind on-disk ref mutations.
            this.invalidateMetadataReaderFromRepoEvents(target, relevantEvents);
            const immediateEvents =
              target.fetchState.kind === "in-flight"
                ? relevantEvents.filter((event) => {
                    if (this.isFetchRemoteMetadataEvent(target, event)) {
                      target.bufferedFetchMetadataEvents.push(event);
                      return false;
                    }
                    return true;
                  })
                : relevantEvents;
            if (immediateEvents.length > 0) {
              this.refreshWorkingTreeIgnoresFromRepoMetadataEvents(target, immediateEvents);
              this.processRepoMetadataBatch(target, immediateEvents, "git-metadata-watch");
            }
          }
        },
        { ignore },
        markSubscribeSettled,
      );
      openedSubscription = subscription;
      await canary.verify(this.disposeController.signal);
      if (watcherErrored) {
        abandoned = true;
        await this.unsubscribeWatcherSubscription(subscription, target.repoGitRoot);
        return false;
      }
      if (
        target.closed ||
        (target.fallbackPolling && !options?.replaceFallback) ||
        this.repoTargets.get(target.repoGitRoot) !== target
      ) {
        abandoned = true;
        await this.unsubscribeWatcherSubscription(subscription, target.repoGitRoot);
        return false;
      }
      activeSubscription = subscription;
      target.subscription = subscription;
      // See `advanceWatchRecoveryLadder`: do not reset `attemptCount` on
      // subscribe success alone, only record when this subscription was
      // established.
      target.recovery.establishedAt = this.deps.now().getTime();
      this.watchSetupTimeouts.delete(target.recovery.setupKey);
      if (options?.replaceFallback) {
        target.fallbackPolling = false;
        if (target.fallbackPollTimer) {
          clearTimeout(target.fallbackPollTimer);
          target.fallbackPollTimer = null;
        }
      }
      // Activate immediately in fail-closed mode (`isReftable: true`) so watch recovery never
      // blocks on a libuv `stat` call, then upgrade to the 0-stat watch fast path once
      // `isReftableRepository` confirms the files backend.
      const activated = this.activateRepoMetadataWatch({
        target,
        subscription,
        isReftable: true,
      });
      if (activated && !target.reftableDetected) {
        void this.upgradeRepoMetadataWatchIfFilesBackend({ target, subscription });
      }
      return activated;
    } catch (error) {
      abandoned = true;
      if (openedSubscription) {
        await this.unsubscribeWatcherSubscription(openedSubscription, target.repoGitRoot);
      }
      if (watcherErrored) {
        return false;
      }
      if (this.disposed || target.closed) {
        return false;
      }
      this.logger.warn(
        { err: error, repoGitRoot: target.repoGitRoot },
        "Failed to start repository metadata watcher; using degraded polling",
      );
      this.noteWatchSetupFailure(target.recovery, error);
      if (!options?.replaceFallback) {
        this.startRepoMetadataFallback(target);
      }
      this.scheduleRepoMetadataWatchRecovery(target);
      return false;
    }
  }

  private async upgradeRepoMetadataWatchIfFilesBackend(input: {
    readonly target: RepoGitTarget;
    readonly subscription: FileObserverSubscription;
  }): Promise<void> {
    const { target, subscription } = input;
    const isReftable = await isReftableRepository(target.repoGitRoot);
    if (isReftable) {
      target.reftableDetected = true;
      return;
    }
    if (!target.reftableDetected) {
      this.activateRepoMetadataWatch({ target, subscription, isReftable: false });
    }
  }

  private activateRepoMetadataWatch(input: {
    readonly target: RepoGitTarget;
    readonly subscription: FileObserverSubscription;
    readonly isReftable: boolean;
  }): boolean {
    const { target, subscription, isReftable } = input;
    if (
      this.disposed ||
      target.closed ||
      target.subscription !== subscription ||
      this.repoTargets.get(target.repoGitRoot) !== target
    ) {
      return false;
    }
    this.metadataReader.setRepoWatchActive(target.repoGitRoot, true, { isReftable });
    return true;
  }

  private degradeRepoMetadataWatch(target: RepoGitTarget): void {
    const subscription = target.subscription;
    target.subscription = null;
    target.sharedConfig = null;
    this.metadataReader.setRepoWatchActive(target.repoGitRoot, false);
    this.metadataReader.invalidateRepo(target.repoGitRoot, "all");
    if (subscription) {
      void this.unsubscribeWatcherSubscription(subscription, target.repoGitRoot);
    }
    this.scheduleRepoMetadataRefresh(target, "git-metadata-watch-error", true);
    this.startRepoMetadataFallback(target);
  }

  private scheduleRepoMetadataWatchRecovery(target: RepoGitTarget, retryInMs?: number): void {
    if (target.closed || target.subscription || target.recovery.timer) {
      return;
    }
    const delayMs = retryInMs ?? this.advanceWatchRecoveryLadder(target.recovery);
    target.recovery.timer = setTimeout(() => {
      target.recovery.timer = null;
      void this.recoverRepoMetadataWatch(target).catch((error) => {
        if (this.disposed || target.closed) {
          return;
        }
        this.logger.warn({ err: error }, "Git watcher recovery failed; retrying with backoff");
        this.scheduleRepoMetadataWatchRecovery(target);
      });
    }, delayMs);
  }

  private async recoverRepoMetadataWatch(target: RepoGitTarget): Promise<void> {
    if (target.closed || target.subscription) {
      return;
    }
    const recovered = await this.startRepoMetadataObservation(target, { replaceFallback: true });
    if (!recovered) {
      this.scheduleRepoMetadataWatchRecovery(target);
      return;
    }
    this.logger.info({ repoGitRoot: target.repoGitRoot }, "Repository metadata watcher recovered");
    void this.seedSharedConfig(target);
    await this.refreshWorkingTreeIgnoresForWorkspaces(target.workspaceKeys);
    this.scheduleRepoMetadataRefresh(target, "git-metadata-watch-recovered", true);
  }

  private async seedSharedConfig(target: RepoGitTarget): Promise<void> {
    const next = await this.deps.readSharedGitConfig(target.repoGitRoot);
    if (
      target.closed ||
      this.repoTargets.get(target.repoGitRoot) !== target ||
      target.sharedConfig !== null ||
      target.sharedConfigResolve.inFlight !== null
    ) {
      return;
    }
    target.sharedConfig = next;
  }

  private routeRepoMetadataEvents(
    target: RepoGitTarget,
    events: FileChange[],
  ): Map<string, RepoMetadataWorkspaceRefresh> | null {
    const refreshes = new Map<string, RepoMetadataWorkspaceRefresh>();
    const matchesRepoGitRoot = target.paths.matches;
    const remoteRefsInBatch: string[] = [];
    for (const event of events) {
      const commonRelativePath = target.paths.relative(event.path);
      const effect = classifyGitMetadataPath("common", commonRelativePath ?? "");
      if (effect.kind === "ref" && effect.namespace === "remote") {
        remoteRefsInBatch.push(effect.ref);
      }
    }
    const remoteRefPrefixesInBatch = collectRemoteRefParentPrefixes(remoteRefsInBatch);

    for (const event of events) {
      if (
        !this.routeRepoMetadataEvent(
          target,
          event,
          matchesRepoGitRoot,
          refreshes,
          remoteRefPrefixesInBatch,
        )
      ) {
        return null;
      }
    }

    return refreshes;
  }

  private refreshWorkingTreeIgnoresFromRepoMetadataEvents(
    target: RepoGitTarget,
    events: FileChange[],
  ): void {
    const workspaceKeys = new Set<string>();
    for (const event of events) {
      const commonRelativePath = target.paths.relative(event.path)?.replaceAll("\\", "/");
      // Shared `.git/config` ignore refreshes are decided asynchronously in
      // `triggerSharedConfigResolution` once branch-only edits are ruled out.
      if (commonRelativePath === "config") continue;
      if (commonRelativePath === "info/exclude") {
        for (const workspaceKey of target.workspaceKeys) workspaceKeys.add(workspaceKey);
        continue;
      }
      for (const workspaceKey of target.workspaceKeys) {
        const facts = this.workspaceTargets.get(workspaceKey)?.latestFacts;
        if (
          facts?.isGit &&
          facts.absoluteGitDir &&
          this.workspaceTargets
            .get(workspaceKey)
            ?.gitDirPaths?.relative(event.path)
            ?.replaceAll("\\", "/") === "config.worktree"
        ) {
          workspaceKeys.add(workspaceKey);
        }
      }
    }
    void this.refreshWorkingTreeIgnoresForWorkspaces(workspaceKeys);
  }

  private async refreshWorkingTreeIgnoresForWorkspaces(
    workspaceKeys: Iterable<string>,
  ): Promise<void> {
    const targets = new Set<WorkingTreeWatchTarget>();
    for (const workspaceKey of workspaceKeys) {
      const workspaceTarget = this.workspaceTargets.get(workspaceKey);
      const workingTreeTarget = workspaceTarget
        ? this.getWorkingTreeWatchTargetForWorkspace(workspaceTarget)
        : null;
      if (workingTreeTarget) targets.add(workingTreeTarget);
    }
    await Promise.all(
      [...targets].map((target) => this.refreshWorkingTreeIgnoredDirectories(target)),
    );
  }

  private isFetchRemoteMetadataEvent(target: RepoGitTarget, event: FileChange): boolean {
    const relativePath = target.paths.relative(event.path);
    const effect = classifyGitMetadataPath("common", relativePath ?? "");
    return (
      (effect.kind === "ref" && effect.namespace === "remote") ||
      (effect.kind === "all" &&
        (relativePath === "packed-refs" || relativePath?.startsWith("reftable/") === true))
    );
  }

  private routeRepoMetadataEvent(
    target: RepoGitTarget,
    event: FileChange,
    matchesRepoGitRoot: (candidate: string) => boolean,
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
    remoteRefPrefixesInBatch: ReadonlySet<string>,
  ): boolean {
    if (this.routePrivateGitDirEvent(target, event, matchesRepoGitRoot, refreshes)) return true;

    const commonRelativePath = target.paths.relative(event.path);
    const effect = classifyGitMetadataPath("common", commonRelativePath ?? "");
    switch (effect.kind) {
      case "ignore":
        return true;
      case "owner":
        this.routeMainCheckoutMetadata(target, matchesRepoGitRoot, effect.refreshBase, refreshes);
        return true;
      case "ref":
        if (effect.namespace === "local") {
          this.routeLocalBranchRef(target, effect.ref, refreshes);
          return true;
        }
        return this.routeLooseRemoteRefEvent(
          target,
          event,
          effect.ref,
          refreshes,
          remoteRefPrefixesInBatch,
        );
      case "all":
        if (
          commonRelativePath === "packed-refs" ||
          commonRelativePath?.startsWith("reftable/") === true
        ) {
          target.knownRemoteRefs = null;
        }
        return false;
    }
  }

  private routeLooseRemoteRefEvent(
    target: RepoGitTarget,
    event: FileChange,
    remoteRef: string,
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
    remoteRefPrefixesInBatch: ReadonlySet<string>,
  ): boolean {
    if (isRemoteHeadRef(remoteRef)) {
      target.recentFetchRemoteRefChanges.delete(remoteRef);
      if (event.type === "delete") {
        target.knownRemoteRefs?.delete(remoteRef);
      }
      return false;
    }

    // Bare remote directories (`refs/remotes/<remote>`) are never branch refs; delete events
    // are deferred to `for-each-ref` verification in `processRepoMetadataBatch`, and
    // create/update events only materialize the namespace directory before leaf refs arrive.
    if (!remoteRef.includes("/")) {
      return true;
    }

    if (remoteRefPrefixesInBatch.has(remoteRef)) {
      return true;
    }

    if (event.type === "delete") {
      return this.routeLooseRemoteRefDelete(target, remoteRef, refreshes);
    }

    const recent = target.recentFetchRemoteRefChanges.get(remoteRef);
    if (recent && recent.expiresAtMs >= this.deps.now().getTime()) {
      return this.routeRemoteBranchRef(target, remoteRef, refreshes, {
        narrow: recent.change.kind === "moved",
        existenceChange: recent.change.kind === "moved" ? undefined : recent.change.kind,
      });
    }

    target.recentFetchRemoteRefChanges.delete(remoteRef);
    if (target.knownRemoteRefs?.has(remoteRef)) {
      return this.routeRemoteBranchRef(target, remoteRef, refreshes, { narrow: true });
    }
    if (
      event.type === "create" &&
      target.knownRemoteRefs &&
      [...target.knownRemoteRefs].some((ref) => ref.startsWith(`${remoteRef}/`))
    ) {
      return true;
    }
    if (target.knownRemoteRefs !== null) {
      deleteAncestorPrefixes(target.knownRemoteRefs, remoteRef);
      target.knownRemoteRefs.add(remoteRef);
      return this.routeRemoteBranchRef(target, remoteRef, refreshes, {
        existenceChange: "added",
      });
    }
    return this.routeRemoteBranchRef(target, remoteRef, refreshes, {
      existenceChange: "unknown",
    });
  }

  private routeLooseRemoteRefDelete(
    target: RepoGitTarget,
    remoteRef: string,
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
  ): boolean {
    const deletedChildren = target.knownRemoteRefs
      ? [...target.knownRemoteRefs].filter((ref) => ref.startsWith(`${remoteRef}/`))
      : [];
    if (deletedChildren.length > 0) {
      for (const childRef of deletedChildren) {
        target.recentFetchRemoteRefChanges.delete(childRef);
        target.knownRemoteRefs?.delete(childRef);
        if (
          !this.routeRemoteBranchRef(target, childRef, refreshes, { existenceChange: "deleted" })
        ) {
          return false;
        }
      }
      return true;
    }
    target.recentFetchRemoteRefChanges.delete(remoteRef);
    target.knownRemoteRefs?.delete(remoteRef);
    return this.routeRemoteBranchRef(target, remoteRef, refreshes, {
      existenceChange: "deleted",
    });
  }

  private routePrivateGitDirEvent(
    target: RepoGitTarget,
    event: FileChange,
    matchesRepoGitRoot: (candidate: string) => boolean,
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
  ): boolean {
    let matched = false;
    for (const workspaceKey of target.workspaceKeys) {
      const facts = this.workspaceTargets.get(workspaceKey)?.latestFacts;
      if (!facts?.isGit || !facts.absoluteGitDir || matchesRepoGitRoot(facts.absoluteGitDir)) {
        continue;
      }
      const relativePath = this.workspaceTargets
        .get(workspaceKey)
        ?.gitDirPaths?.relative(event.path);
      if (relativePath == null) continue;
      matched = true;
      const effect = classifyGitMetadataPath("worktree", relativePath);
      if (effect.kind === "owner") {
        this.addWorkspaceMetadataRefresh(refreshes, workspaceKey, effect.refreshBase);
      } else if (effect.kind !== "ignore") {
        throw new Error(`Invalid ${effect.kind} effect for worktree metadata`);
      }
    }
    return matched;
  }

  private routeMainCheckoutMetadata(
    target: RepoGitTarget,
    matchesRepoGitRoot: (candidate: string) => boolean,
    refreshBase: boolean,
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
  ): void {
    for (const workspaceKey of target.workspaceKeys) {
      const facts = this.workspaceTargets.get(workspaceKey)?.latestFacts;
      if (facts?.isGit && facts.absoluteGitDir && matchesRepoGitRoot(facts.absoluteGitDir)) {
        this.addWorkspaceMetadataRefresh(refreshes, workspaceKey, refreshBase);
      }
    }
  }

  private routeLocalBranchRef(
    target: RepoGitTarget,
    branch: string,
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
  ): void {
    for (const workspaceKey of target.workspaceKeys) {
      const facts = this.workspaceTargets.get(workspaceKey)?.latestFacts;
      if (!facts?.isGit) continue;
      const dependentRefs = [
        facts.storedBaseRef,
        facts.resolvedBaseRef,
        facts.comparisonBaseRef,
        configuredUpstreamRef(facts.upstreamStatus),
      ];
      const usesBranch = dependentRefs.some(
        (ref) => ref === branch || ref === `refs/heads/${branch}`,
      );
      if (facts.currentBranch === branch || usesBranch) {
        this.addWorkspaceMetadataRefresh(refreshes, workspaceKey, true);
      }
    }
  }

  private routeConfigBranchChange(
    target: RepoGitTarget,
    branch: string,
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
  ): void {
    this.routeLocalBranchRef(target, branch, refreshes);
    for (const workspaceKey of target.workspaceKeys) {
      const facts = this.workspaceTargets.get(workspaceKey)?.latestFacts;
      if (!facts?.isGit) continue;
      if (
        (facts.defaultBaseRef && branchNameFromRef(facts.defaultBaseRef) === branch) ||
        (!facts.defaultBaseRef && isConventionalDefaultBranch(branch))
      ) {
        this.addWorkspaceMetadataRefresh(refreshes, workspaceKey, true);
      }
    }
  }

  private routeRemoteBranchRef(
    target: RepoGitTarget,
    remoteRef: string,
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
    options?: {
      narrow?: boolean;
      queueIfBusy?: boolean;
      existenceChange?: RemoteRefExistenceChange;
    },
  ): boolean {
    if (isRemoteHeadRef(remoteRef)) {
      // Loose writes to `refs/remotes/<remote>/HEAD` are already handled repo-wide in
      // `routeLooseRemoteRefEvent`. A narrow ("moved") diff from `for-each-ref` is only
      // the symref dereferencing its moved target branch (routed alongside it); existence
      // changes on `<remote>/HEAD` still require a repository-wide structural refresh.
      return options?.narrow === true;
    }
    const firstSlash = remoteRef.indexOf("/");
    if (firstSlash <= 0 || firstSlash === remoteRef.length - 1) {
      return false;
    }
    const qualifiedRemoteRef = `refs/remotes/${remoteRef}`;
    const existenceChange = options?.existenceChange;
    const changedBranch = existenceChange ? remoteRef.slice(firstSlash + 1) : null;
    const remotePrefix = remoteRef.slice(0, firstSlash + 1);
    for (const workspaceKey of target.workspaceKeys) {
      const facts = this.workspaceTargets.get(workspaceKey)?.latestFacts;
      if (!facts?.isGit) continue;
      if (
        workspaceUsesRemoteBranchRef(facts, {
          remoteRef,
          qualifiedRemoteRef,
          remotePrefix,
          changedBranch,
          existenceChange,
        })
      ) {
        this.addWorkspaceMetadataRefresh(refreshes, workspaceKey, true, {
          structural: options?.narrow !== true,
          movedRemoteRef: options?.narrow === true ? remoteRef : undefined,
          queueIfBusy: options?.queueIfBusy,
        });
      }
    }
    return true;
  }

  private addWorkspaceMetadataRefresh(
    refreshes: Map<string, RepoMetadataWorkspaceRefresh>,
    workspaceKey: string,
    refreshBase: boolean,
    options?: {
      structural?: boolean;
      movedRemoteRef?: string;
      queueIfBusy?: boolean;
    },
  ): void {
    const previous = refreshes.get(workspaceKey);
    const movedRemoteRefs = new Set(previous?.movedRemoteRefs);
    if (options?.movedRemoteRef) {
      movedRemoteRefs.add(options.movedRemoteRef);
    }
    refreshes.set(workspaceKey, {
      refreshBase: previous?.refreshBase === true || refreshBase,
      structural: previous?.structural === true || options?.structural !== false,
      movedRemoteRefs,
      queueIfBusy: (previous?.queueIfBusy ?? false) || (options?.queueIfBusy ?? true),
    });
  }

  private scheduleRepoMetadataRefresh(
    target: RepoGitTarget,
    reason: string,
    refreshWorktree: boolean,
    routedRefreshes: Map<string, RepoMetadataWorkspaceRefresh> | null = null,
  ): void {
    if (target.closed || this.repoTargets.get(target.repoGitRoot) !== target) {
      return;
    }
    const workingTreeTargets = new Set<WorkingTreeWatchTarget>();
    const refreshes =
      routedRefreshes ??
      new Map(
        Array.from(target.workspaceKeys, (workspaceKey) => [
          workspaceKey,
          {
            refreshBase: true,
            structural: true,
            movedRemoteRefs: new Set<string>(),
            queueIfBusy: true,
          },
        ]),
      );
    for (const [workspaceKey, refresh] of refreshes) {
      const workspaceTarget = this.workspaceTargets.get(workspaceKey);
      if (workspaceTarget) {
        let scope: ScheduledWorkspaceGitRefreshOptions["scope"] = "refs";
        if (refresh.structural) {
          scope = refreshWorktree ? undefined : "structure";
        }
        if (refresh.refreshBase) {
          this.invalidateCheckoutDiffCache(workspaceTarget.cwd, "base");
          if (workspaceTarget.latestFacts?.isGit) {
            this.invalidateCheckoutDiffCache(workspaceTarget.latestFacts.worktreeRoot, "base");
          }
        }
        if (refreshWorktree && refresh.structural) {
          const workingTreeTarget = this.getWorkingTreeWatchTargetForWorkspace(workspaceTarget);
          if (workingTreeTarget) {
            workingTreeTargets.add(workingTreeTarget);
          }
        }
        this.scheduleWorkspaceRefresh(workspaceTarget, {
          origin: "observation",
          scope,
          emitUnchanged: refresh.refreshBase,
          reason,
          queueIfBusy: refresh.queueIfBusy,
          movedRemoteRefs: refresh.movedRemoteRefs,
        });
      }
    }
    for (const workingTreeTarget of workingTreeTargets) {
      this.notifyWorkingTreeConsumers(workingTreeTarget);
    }
  }

  private startRepoMetadataFallback(target: RepoGitTarget): void {
    if (target.fallbackPolling || target.closed) {
      return;
    }
    target.fallbackPolling = true;
    target.fallbackPollQuietTickCount = 0;
    const poll = async () => {
      target.fallbackPollTimer = null;
      if (target.closed || this.repoTargets.get(target.repoGitRoot) !== target) {
        return;
      }
      const workingTreeTargets = new Set<WorkingTreeWatchTarget>();
      const changes = await Promise.all(
        Array.from(target.workspaceKeys, async (workspaceKey) => {
          const workspaceTarget = this.workspaceTargets.get(workspaceKey);
          if (!workspaceTarget) {
            return false;
          }
          this.invalidateCheckoutDiffCache(workspaceTarget.cwd, "base");
          if (workspaceTarget.latestFacts?.isGit) {
            this.invalidateCheckoutDiffCache(workspaceTarget.latestFacts.worktreeRoot, "base");
          }
          const workingTreeTarget = this.getWorkingTreeWatchTargetForWorkspace(workspaceTarget);
          if (workingTreeTarget) {
            workingTreeTargets.add(workingTreeTarget);
          }
          return await this.refreshDegradedPollTarget(workspaceTarget, {
            origin: "observation",
            force: false,
            refreshStructure: true,
            refreshWorktree: true,
            includeForge: false,
            emitUnchanged: true,
            reason: "git-metadata-watch-fallback",
            queueIfBusy: true,
            movedRemoteRefs: new Set(),
          });
        }),
      );
      for (const workingTreeTarget of workingTreeTargets) {
        this.notifyWorkingTreeConsumers(workingTreeTarget);
      }
      if (!target.closed && target.subscription === null) {
        target.fallbackPollQuietTickCount = changes.some(Boolean)
          ? 0
          : target.fallbackPollQuietTickCount + 1;
        target.fallbackPollTimer = setTimeout(
          poll,
          this.degradedPollDelayMs(target.fallbackPollQuietTickCount),
        );
      } else {
        target.fallbackPolling = false;
      }
    };
    target.fallbackPollTimer = setTimeout(poll, DEGRADED_GIT_POLL_INTERVAL_MS);
  }

  private scheduleWorkspaceRefresh(
    targetOrCwd: WorkspaceGitTarget | string,
    options: ScheduledWorkspaceGitRefreshOptions,
  ): void {
    const target =
      typeof targetOrCwd === "string"
        ? this.workspaceTargets.get(resolve(targetOrCwd))
        : targetOrCwd;
    if (!target || target.closed || this.workspaceTargets.get(target.cwd) !== target) {
      return;
    }
    if (options.origin === "observation" && this.releaseChangedWarmTarget(target)) {
      return;
    }

    const request = this.buildScheduledRefreshRequest(options);
    target.pendingDebounceRequest = this.mergeRefreshRequests(
      target.pendingDebounceRequest,
      request,
    );

    if (target.debounceTimer) {
      clearTimeout(target.debounceTimer);
    }

    target.debounceTimer = setTimeout(() => {
      if (target.closed || this.workspaceTargets.get(target.cwd) !== target) {
        return;
      }
      target.debounceTimer = null;
      const merged = target.pendingDebounceRequest;
      target.pendingDebounceRequest = null;
      if (merged) {
        void this.refreshWorkspaceTarget(target, merged);
      }
    }, WORKSPACE_GIT_WATCH_DEBOUNCE_MS);
  }

  private startWorkspaceSubscriptionTimers(target: WorkspaceGitTarget): void {
    if (!target.observationReensureTimer) {
      const reensureObservation = () => {
        if (!this.isActiveObservedWorkspaceTarget(target)) {
          target.observationReensureTimer = null;
          return;
        }
        target.observationReensureTimer = setTimeout(
          reensureObservation,
          WORKSPACE_GIT_OBSERVATION_REENSURE_INTERVAL_MS,
        );
        this.scheduleWorkspaceObservationSetup(target);
      };
      target.observationReensureTimer = setTimeout(
        reensureObservation,
        this.deps.getWorkspaceGitSelfHealPhaseMs(target.cwd),
      );
    }

    this.updateForgePrStatusPollForTarget(target);
  }

  private updateForgePrStatusPollForTarget(
    target: WorkspaceGitTarget,
    resolvedOverride?: ForgeResolution,
  ): void {
    if (!this.isActiveForgeObservedWorkspaceTarget(target)) {
      this.stopForgePrStatusPollForTarget(target);
      return;
    }

    const git = target.latestGit;
    if (!git?.remoteUrl) {
      this.stopForgePrStatusPollForTarget(target);
      return;
    }

    const resolution = resolvedOverride ?? this.forgeResolver.resolveFromRemoteUrl(git.remoteUrl);
    if (!resolution) {
      this.stopForgePrStatusPollForTarget(target);
      this.probeForgeForObservationTarget(target, git.remoteUrl);
      return;
    }

    const pollTarget = this.resolveForgePrStatusPollTarget(target);
    const remoteUrl = git.remoteUrl;
    if (!pollTarget) {
      this.stopForgePrStatusPollForTarget(target);
      return;
    }
    const pollKey = buildWorkspaceForgePrStatusPollKey({
      forge: resolution.forge,
      remoteUrl,
      target: pollTarget,
    });
    const previousPollKey = target.forgePrStatusPollKey;
    if (target.forgePrStatusPollKey === pollKey && target.forgePrStatusPollSubscription) {
      return;
    }
    const pollImmediately =
      target.latestForgeLoadedAtMs === null ||
      (previousPollKey !== null && previousPollKey !== pollKey);

    this.stopForgePrStatusPollForTarget(target);
    target.forgePrStatusPollKey = pollKey;
    if (resolution.service.retainCurrentPullRequestStatusPoll) {
      target.forgePrStatusPollSubscription = resolution.service.retainCurrentPullRequestStatusPoll({
        cwd: target.cwd,
        ...pollTarget,
        pollRemoteUrl: remoteUrl,
        onStatus: (status) => {
          if (!this.isActiveForgeObservedWorkspaceTarget(target)) {
            return;
          }
          this.rememberForgePrStatusSnapshot(
            target,
            pollKey,
            buildForgeSnapshotFromStatus(status, resolution.forge),
            resolution,
          );
        },
        onError: (error) => {
          this.recordForgePollError(target, pollKey, resolution, error);
          this.logger.warn(
            {
              err: error,
              cwd: target.cwd,
              forge: resolution.forge,
              headRef: pollTarget.headRef,
              headRepositoryOwner: pollTarget.headRepositoryOwner,
              reason: "self-heal-forge-pr-status",
            },
            "Failed to run forge PR status self-heal refresh",
          );
        },
      });
      return;
    }

    target.forgePrStatusPollSubscription = this.retainGenericForgePrStatusPoll({
      target,
      resolution,
      pollTarget,
      pollImmediately,
      pollKey,
    });
  }

  private probeForgeForObservationTarget(target: WorkspaceGitTarget, remoteUrl: string): void {
    if (target.probingForgeRemoteUrl === remoteUrl) {
      return;
    }
    target.probingForgeRemoteUrl = remoteUrl;
    void (async () => {
      try {
        const resolution = await this.forgeResolver.resolveFromRemoteUrlAsync(remoteUrl);
        if (target.probingForgeRemoteUrl === remoteUrl) {
          target.probingForgeRemoteUrl = null;
        }
        if (
          !this.isActiveForgeObservedWorkspaceTarget(target) ||
          target.latestGit?.remoteUrl !== remoteUrl
        ) {
          return;
        }
        if (resolution) {
          this.ensureObservedForgeIdentity(target, remoteUrl, resolution);
          this.updateForgePrStatusPollForTarget(target, resolution);
          return;
        }
        if (target.latestForgeLoadedAtMs === null) {
          this.rememberForgePrStatusSnapshot(
            target,
            null,
            buildUnresolvedRemoteForgeSnapshot(remoteUrl),
          );
        }
      } catch {
        if (target.probingForgeRemoteUrl === remoteUrl) {
          target.probingForgeRemoteUrl = null;
        }
      }
    })();
  }

  private retainGenericForgePrStatusPoll({
    target,
    resolution,
    pollTarget,
    pollImmediately,
    pollKey,
  }: {
    target: WorkspaceGitTarget;
    resolution: ForgeResolution;
    pollTarget: WorkspaceForgePrStatusPollTarget;
    pollImmediately: boolean;
    pollKey: string;
  }): { unsubscribe: () => void } {
    const { forge, service } = resolution;
    let closed = false;
    let timer: NodeJS.Timeout | null = null;
    let latestStatus: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"] =
      target.latestForge?.pullRequest ?? null;
    let consecutiveErrors = 0;

    const schedule = (delayMs: number) => {
      if (closed) {
        return;
      }
      timer = setTimeout(() => {
        timer = null;
        void poll();
      }, delayMs);
    };

    const poll = async () => {
      if (closed || !this.isActiveForgeObservedWorkspaceTarget(target)) {
        return;
      }
      try {
        const status = await service.getCurrentPullRequestStatus({
          cwd: target.cwd,
          ...pollTarget,
          reason: "self-heal-forge-pr-status",
          pollRemoteUrl: target.latestGit?.remoteUrl ?? undefined,
        });
        if (!closed && this.isActiveForgeObservedWorkspaceTarget(target)) {
          latestStatus = status;
          consecutiveErrors = 0;
          this.rememberForgePrStatusSnapshot(
            target,
            pollKey,
            buildForgeSnapshotFromStatus(status, forge),
            resolution,
          );
        }
      } catch (error) {
        if (!closed && this.isActiveForgeObservedWorkspaceTarget(target)) {
          this.recordForgePollError(target, pollKey, resolution, error);
        }
        consecutiveErrors += 1;
        this.logger.warn(
          {
            err: error,
            cwd: target.cwd,
            forge,
            headRef: pollTarget.headRef,
            headRepositoryOwner: pollTarget.headRepositoryOwner,
            reason: "self-heal-forge-pr-status",
          },
          "Failed to run forge PR status self-heal refresh",
        );
      } finally {
        schedule(computeGenericForgeNextInterval(latestStatus, consecutiveErrors));
      }
    };

    // A git-only refresh clears forge state when the commit-aware poll identity
    // changes. Revalidate that new identity immediately instead of leaving the
    // PR panel empty for the full stable polling interval.
    schedule(
      pollImmediately ? 0 : computeGenericForgeNextInterval(latestStatus, consecutiveErrors),
    );
    return {
      unsubscribe: () => {
        closed = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
    };
  }

  private resolveForgePrStatusPollTarget(
    target: WorkspaceGitTarget,
  ): WorkspaceForgePrStatusPollTarget | null {
    const git = target.latestGit;
    if (!git?.currentBranch) {
      return null;
    }

    const lookupTarget =
      target.latestFacts?.isGit && target.latestFacts.currentBranch === git.currentBranch
        ? target.latestFacts.pullRequestLookupTarget
        : target.retainedPullRequestLookupTarget;
    if (lookupTarget) {
      return git.currentBranch === lookupTarget.headRef
        ? lookupTarget
        : { ...lookupTarget, currentBranch: git.currentBranch };
    }
    if (
      (target.latestFacts?.isGit && target.latestFacts.paseoWorktree.isPaseoOwnedWorktree) ||
      git.isPaseoOwnedWorktree
    ) {
      return null;
    }
    return { headRef: git.currentBranch };
  }

  private stopForgePrStatusPollForTarget(target: WorkspaceGitTarget): void {
    target.forgePrStatusPollSubscription?.unsubscribe();
    target.forgePrStatusPollSubscription = null;
    target.forgePrStatusPollKey = null;
  }

  /**
   * `previous` is what the caller should get back on failure. `runGitCommand`
   * rejects on any non-zero exit or timeout, and a timeout is plausible under
   * exactly the churn storm this ignore-refresh path targets. Returning an
   * empty set on failure would read to the caller as "nothing is ignored" —
   * indistinguishable from a real, freshly-computed empty result — and
   * `replaceWorkingTreeIgnoredDirectories` treats its return value as
   * authoritative, replacing `target.ignoredDirectories` and re-ingesting
   * every directory that was previously ignored. Returning the previous set
   * instead means a failed refresh leaves the watcher's ignore state
   * unchanged rather than un-ignoring the entire dependency tree.
   *
   * `failed` lets the caller distinguish "ran fresh and happened to match
   * `previous`" from "the git command itself failed" — the two are
   * indistinguishable by comparing sets alone, but `replaceWorkingTreeIgnoredDirectories`
   * needs to know which one happened to decide whether directories newly
   * marked known since the last refresh can be trusted or must be re-armed.
   */
  private async loadIgnoredDirs(
    rootPath: string,
    previous: Set<string> = new Set(),
  ): Promise<{ ignored: Set<string>; failed: boolean }> {
    const ignored = new Set<string>();
    try {
      const result = await this.observationIgnoredDirsGit(
        ["ls-files", "-o", "-i", "--directory", "--exclude-standard"],
        {
          cwd: rootPath,
          env: READ_ONLY_GIT_ENV,
        },
      );
      for (const raw of result.stdout.split("\n")) {
        if (!raw.endsWith("/")) {
          continue;
        }
        const rel = raw.replace(/\/+$/, "");
        if (!rel) {
          continue;
        }
        ignored.add(resolve(rootPath, rel));
      }
    } catch (error) {
      this.logger.warn(
        { err: error, rootPath },
        "Failed to load gitignore directories; keeping previous ignore set",
      );
      return { ignored: previous, failed: true };
    }

    return { ignored, failed: false };
  }

  private async refreshWorkspaceTarget(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
  ): Promise<void> {
    if (target.closed || this.workspaceTargets.get(target.cwd) !== target) {
      return;
    }
    if (request.origin === "observation" && this.releaseChangedWarmTarget(target)) {
      return;
    }
    try {
      await this.requestWorkspaceSnapshot(target, request);
    } catch (error) {
      if (this.disposed || target.closed) {
        return;
      }
      this.logger.warn(
        { err: error, cwd: target.cwd, reason: request.reason },
        "Failed to refresh workspace git snapshot",
      );
    }
  }

  private requestWorkspaceSnapshot(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
  ): Promise<WorkspaceGitRefreshResult> {
    if (target.folderMissing) {
      return Promise.resolve({
        snapshot: target.latestSnapshot ?? buildNotGitSnapshot(target.cwd),
      });
    }
    if (target.refreshState.status === "in-flight") {
      this.workspaceRefreshLimit.promote(target.cwd, refreshOriginPriority(request.origin));
      if (request.queueIfBusy || refreshRequestAddsWork(target.refreshState.request, request)) {
        target.refreshState.queued = this.mergeRefreshRequests(target.refreshState.queued, request);
      }
      return target.refreshState.promise;
    }

    if (
      !request.force &&
      !request.queueIfBusy &&
      !this.needsInitialForgeHydration(target, request) &&
      this.shouldThrottleNonForcedRefresh(target)
    ) {
      return Promise.resolve({ snapshot: target.latestSnapshot });
    }

    const promise = this.runWorkspaceRefreshLoop(target, request).finally(() => {
      this.pendingRefreshes.delete(promise);
      const state = target.refreshState;
      if (state.status === "in-flight" && state.promise === promise) {
        target.refreshState = { status: "idle" };
      }
      if (!this.hasAnyWorkspaceListeners(target)) {
        this.scheduleOrphanWorkspaceRelease(target);
      }
    });
    this.pendingRefreshes.add(promise);
    target.refreshState = {
      status: "in-flight",
      promise,
      request,
      queued: null,
    };

    return promise;
  }

  private normalizeRefreshRequest(
    options: WorkspaceGitSnapshotOptions,
    defaultReason: string,
  ): WorkspaceGitRefreshRequest {
    if (options.force && !options.reason) {
      throw new Error(`WorkspaceGitService.${defaultReason} force refresh requires a reason`);
    }

    const force = options.force === true;
    return {
      origin: options.priority === "background" ? "observation" : "demand",
      force,
      refreshStructure: true,
      refreshWorktree: true,
      includeForge: options.includeForge,
      reason: options.reason ?? defaultReason,
      queueIfBusy: force && options.afterInFlight === true,
      movedRemoteRefs: new Set(),
    };
  }

  private shouldThrottleNonForcedRefresh(
    target: WorkspaceGitTarget,
  ): target is WorkspaceGitTarget & {
    latestSnapshot: WorkspaceGitRuntimeSnapshot;
  } {
    if (!target.latestSnapshot || target.lastShellOutAtMs === null) {
      return false;
    }

    return this.deps.now().getTime() - target.lastShellOutAtMs < WORKSPACE_GIT_INTERNAL_MIN_GAP_MS;
  }

  private buildScheduledRefreshRequest(
    options: ScheduledWorkspaceGitRefreshOptions,
  ): WorkspaceGitRefreshRequest {
    const scope = options?.scope;
    return {
      origin: options.origin,
      force: options?.force === true,
      refreshStructure: scope !== "worktree" && scope !== "refs",
      refreshWorktree: scope !== "structure" && scope !== "refs",
      includeForge: options?.includeForge ?? false,
      emitUnchanged: options?.emitUnchanged,
      reason: options?.reason ?? "watch",
      queueIfBusy: options?.queueIfBusy ?? true,
      movedRemoteRefs: new Set(options?.movedRemoteRefs),
    };
  }

  private mergeRefreshRequests(
    pending: WorkspaceGitRefreshRequest | null,
    request: WorkspaceGitRefreshRequest,
  ): WorkspaceGitRefreshRequest {
    if (!pending) {
      return request;
    }

    const force = pending.force || request.force;
    const upgradesForce = request.force && !pending.force;
    const upgradesStructure = request.refreshStructure && !pending.refreshStructure;
    const upgradesWorktree = request.refreshWorktree && !pending.refreshWorktree;
    const upgradesForge = request.includeForge && !pending.includeForge;
    const upgradesEmit = request.emitUnchanged === true && pending.emitUnchanged !== true;
    const { merged: movedRemoteRefs, added: upgradesMovedRefs } = mergeSets(
      pending.movedRemoteRefs,
      request.movedRemoteRefs,
    );
    return {
      origin: mergeRefreshOrigins(pending.origin, request.origin),
      force,
      refreshStructure: pending.refreshStructure || request.refreshStructure,
      refreshWorktree: pending.refreshWorktree || request.refreshWorktree,
      includeForge: pending.includeForge || request.includeForge,
      emitUnchanged: pending.emitUnchanged === true || request.emitUnchanged === true,
      reason:
        upgradesForce ||
        upgradesStructure ||
        upgradesWorktree ||
        upgradesForge ||
        upgradesEmit ||
        upgradesMovedRefs
          ? request.reason
          : pending.reason,
      queueIfBusy: pending.queueIfBusy || request.queueIfBusy,
      movedRemoteRefs,
    };
  }

  private async runWorkspaceRefreshLoop(
    target: WorkspaceGitTarget,
    initialRequest: WorkspaceGitRefreshRequest,
  ): Promise<WorkspaceGitRefreshResult> {
    let request = initialRequest;
    let snapshot = target.latestSnapshot ?? buildNotGitSnapshot(target.cwd);
    let failure: { error: unknown } | null = null;
    let forcedForgeError: string | null | undefined;

    while (true) {
      const forcesForge = request.force && request.includeForge;
      if (
        request.emitUnchanged === true &&
        request.movedRemoteRefs.size === 0 &&
        target.latestSnapshot
      ) {
        this.rememberSnapshot(target, target.latestSnapshot, {
          forceEmit: true,
          partial: true,
        });
      }
      try {
        // Demand refreshes keep the caller's lane, so a user action running at
        // "high" is not demoted.
        const runRefreshGitCommand = withManagedGitDiscoveryCeiling(
          createRunGitCommand(`workspace-refresh:${request.reason}`, {
            priority: request.origin === "observation" ? "background" : undefined,
          }),
          this.paseoHome,
        );
        const admittedSnapshot = await this.workspaceRefreshLimit.run(
          target.cwd,
          refreshOriginPriority(request.origin),
          () => {
            if (
              target.closed ||
              target.folderMissing ||
              this.workspaceTargets.get(target.cwd) !== target
            ) {
              return null;
            }
            return this.refreshSnapshot(target, request, runRefreshGitCommand);
          },
        );
        if (target.folderMissing) {
          failure = null;
          break;
        }
        if (!admittedSnapshot) {
          break;
        }
        snapshot = admittedSnapshot;
        if (forcesForge) {
          forcedForgeError = getWorkspaceForgeError(snapshot.forge);
        }
        this.rememberSnapshot(target, snapshot, {
          forceEmit:
            request.force || (request.emitUnchanged === true && request.movedRemoteRefs.size > 0),
        });
        this.queueForgeWebReferenceLookupIfDue(target, { includeForge: request.includeForge });
        failure = null;
      } catch (error) {
        failure = { error };
        if (forcesForge) {
          forcedForgeError = error instanceof Error ? error.message : String(error);
        }
      }

      if (target.folderMissing) {
        failure = null;
        break;
      }
      const queued = this.takeQueuedWorkspaceRefresh(target);
      if (!queued) break;
      request = queued;
    }

    if (failure) {
      this.recordPrRefreshError(target, failure.error);
      throw failure.error;
    }
    return { snapshot, forcedForgeError };
  }

  private takeQueuedWorkspaceRefresh(
    target: WorkspaceGitTarget,
  ): WorkspaceGitRefreshRequest | null {
    if (this.disposed || target.closed || this.workspaceTargets.get(target.cwd) !== target) {
      return null;
    }
    const state = target.refreshState;
    if (state.status !== "in-flight" || !state.queued) return null;

    const request = state.queued;
    state.queued = null;
    state.request = request;
    state.invalidated = false;
    return request;
  }

  private async refreshSnapshot(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
    runRefreshGitCommand: RunGitCommand,
  ): Promise<WorkspaceGitRuntimeSnapshot> {
    let facts = target.latestFacts;
    if (request.movedRemoteRefs.size > 0 && !request.refreshStructure && !request.refreshWorktree) {
      if (facts?.isGit && target.latestGit?.isGit) {
        try {
          await this.refreshRefDerivedSnapshot(
            target,
            facts,
            request.movedRemoteRefs,
            runRefreshGitCommand,
          );
          return this.combineSnapshot(target);
        } catch (error) {
          this.logger.debug(
            { err: error, cwd: target.cwd, movedRemoteRefs: [...request.movedRemoteRefs] },
            "Narrow remote ref refresh failed; using structural refresh",
          );
        }
      }
      facts = await this.refreshGitSnapshot(
        target,
        {
          ...request,
          refreshStructure: true,
          refreshWorktree: true,
        },
        runRefreshGitCommand,
      );
      return this.combineSnapshot(target);
    }
    if (request.refreshStructure || !facts || !target.latestGit) {
      facts = await this.refreshGitSnapshot(target, request, runRefreshGitCommand);
    } else if (request.refreshWorktree) {
      await this.refreshWorktreeSnapshot(target, facts, runRefreshGitCommand);
    }
    if (!facts) {
      facts = await this.refreshGitSnapshot(target, request, runRefreshGitCommand);
    }
    if (request.includeForge) {
      await this.refreshForgeSnapshot(target, request, facts, runRefreshGitCommand);
    } else if (this.hasRemoteChangedSinceForgeRefresh(target)) {
      // `git remote set-url` reaches here as a git-only refresh. The forge, its host and the
      // fork's parent all belong to the old remote, so resolve the new one now.
      await this.refreshForgeSnapshot(
        target,
        { ...request, includeForge: true, force: true },
        facts,
        runRefreshGitCommand,
      );
    }

    const snapshot = this.combineSnapshot(target);
    target.latestSnapshotLoadedAtMs = this.deps.now().getTime();
    return snapshot;
  }

  private async refreshRefDerivedSnapshot(
    target: WorkspaceGitTarget,
    facts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
    movedRemoteRefs: ReadonlySet<string>,
    runRefreshGitCommand: RunGitCommand,
  ): Promise<void> {
    const latestGit = target.latestGit;
    if (!latestGit?.isGit) {
      throw new Error("Remote ref refresh requires a warmed Git snapshot");
    }
    target.lastShellOutAtMs = this.deps.now().getTime();
    type ResolvedUpdate<T> = { kind: "unresolved" } | { kind: "resolved"; value: T };
    const mergeBaseUpdate: { state: ResolvedUpdate<KnownMergeBase | null> } = {
      state: { kind: "unresolved" },
    };
    const comparisonBaseOidUpdate: { state: ResolvedUpdate<string | null> } = {
      state: { kind: "unresolved" },
    };
    const derived = await this.deps.getCheckoutRefDerivedState(
      target.cwd,
      facts,
      {
        aheadBehind: latestGit.aheadBehind,
        diffStat: latestGit.diffStat,
      },
      movedRemoteRefs,
      {
        paseoHome: this.paseoHome,
        worktreesRoot: this.worktreesRoot,
        logger: this.logger,
        facts,
        runGitCommand: runRefreshGitCommand,
        metadataReader: this.metadataReader,
        knownMergeBase: target.latestMergeBase,
        onMergeBaseResolved: (resolved) => {
          mergeBaseUpdate.state = { kind: "resolved", value: resolved };
        },
        onComparisonBaseOidResolved: (comparisonBaseOid) => {
          comparisonBaseOidUpdate.state = { kind: "resolved", value: comparisonBaseOid };
        },
      },
    );
    const nextFacts: Extract<CheckoutSnapshotFacts, { isGit: true }> = {
      ...facts,
      upstreamStatus: derived.upstreamStatus,
    };
    if (comparisonBaseOidUpdate.state.kind === "resolved") {
      nextFacts.comparisonBaseOid = comparisonBaseOidUpdate.state.value;
    }
    target.latestFacts = nextFacts;
    if (mergeBaseUpdate.state.kind === "resolved") {
      target.latestMergeBase = mergeBaseUpdate.state.value;
    }
    target.latestGit = {
      ...latestGit,
      aheadBehind: derived.aheadBehind,
      diffStat: derived.diffStat,
      ...projectUpstreamStatus(derived.upstreamStatus),
    };
    const loadedAtMs = this.deps.now().getTime();
    target.latestGitLoadedAtMs = loadedAtMs;
  }

  private async refreshWorktreeSnapshot(
    target: WorkspaceGitTarget,
    facts: CheckoutSnapshotFacts,
    runRefreshGitCommand: RunGitCommand,
  ): Promise<void> {
    const latestGit = target.latestGit;
    if (!latestGit || !facts.isGit) {
      return;
    }

    target.lastShellOutAtMs = this.deps.now().getTime();
    const mergeBaseUpdate: { value: KnownMergeBase | null } = { value: target.latestMergeBase };
    const context: CheckoutContext = {
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      logger: this.logger,
      facts,
      runGitCommand: runRefreshGitCommand,
      metadataReader: this.metadataReader,
      onMergeBaseResolved: (resolved) => {
        mergeBaseUpdate.value = resolved;
      },
    };
    const worktree = await this.deps.getCheckoutWorktreeState(target.cwd, context);
    target.latestMergeBase = mergeBaseUpdate.value;
    target.latestGit = {
      ...latestGit,
      isDirty: worktree.isDirty,
      diffStat: worktree.diffStat,
    };
    const loadedAtMs = this.deps.now().getTime();
    target.latestGitLoadedAtMs = loadedAtMs;
  }

  private async resolveGitSnapshotDiffStat(input: {
    target: WorkspaceGitTarget;
    request: WorkspaceGitRefreshRequest;
    context: CheckoutContext;
    facts: CheckoutSnapshotFacts;
    previousFacts: CheckoutSnapshotFacts | null;
    refreshWorktree: boolean;
    isDirty: boolean;
  }): Promise<{ additions: number; deletions: number } | null> {
    const { target, request, context, facts, previousFacts, refreshWorktree, isDirty } = input;
    if (!refreshWorktree) {
      const bothGit = facts.isGit && previousFacts?.isGit === true;
      const headChanged = !bothGit || (facts.headSha ?? null) !== (previousFacts.headSha ?? null);
      const baseOidChanged =
        !bothGit || (facts.comparisonBaseOid ?? null) !== (previousFacts.comparisonBaseOid ?? null);
      const baseRefChanged = !bothGit || facts.resolvedBaseRef !== previousFacts.resolvedBaseRef;
      if (headChanged || baseOidChanged || baseRefChanged) {
        target.latestMergeBase = null;
      }
      return target.latestGit?.diffStat ?? null;
    }

    const mergeBaseUpdate: { value: KnownMergeBase | null } = { value: null };
    let shortstatFailed = false;
    const diffStat = await this.deps
      .getCheckoutShortstat(
        target.cwd,
        {
          ...context,
          onMergeBaseResolved: (resolved) => {
            mergeBaseUpdate.value = resolved;
          },
        },
        {
          force: request.force || target.latestGit !== null,
          hasUntracked: resolveFactsHasUntracked(facts),
          isDirty,
        },
      )
      .catch(() => {
        shortstatFailed = true;
        return null;
      });
    target.latestMergeBase = shortstatFailed ? null : mergeBaseUpdate.value;
    return diffStat;
  }

  private async refreshGitSnapshot(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
    runRefreshGitCommand: RunGitCommand,
  ): Promise<CheckoutSnapshotFacts> {
    const now = this.deps.now();
    target.lastShellOutAtMs = now.getTime();

    const cwd = target.cwd;
    const hadPreviousGit = target.latestGit !== null;
    const previousRemoteUrl = target.latestGit?.isGit ? target.latestGit.remoteUrl : null;
    const previousForgePrStatusPollKey = this.getForgePrStatusPollKey(target);
    const previousFacts = target.latestFacts;
    const previousBaseRef = previousFacts?.isGit ? previousFacts.resolvedBaseRef : null;
    const refreshWorktree = request.refreshWorktree || target.latestGit === null;
    const baseContext: CheckoutContext = {
      paseoHome: this.paseoHome,
      worktreesRoot: this.worktreesRoot,
      logger: this.logger,
      ...(!refreshWorktree && typeof target.latestGit?.isDirty === "boolean"
        ? { preservedWorktreeDirty: target.latestGit.isDirty }
        : {}),
      runGitCommand: runRefreshGitCommand,
      metadataReader: this.metadataReader,
    };
    const facts = await this.loadCheckoutFacts(target, baseContext);
    if (facts.isGit && facts.resolvedBaseRef !== previousBaseRef) {
      this.invalidateCheckoutDiffCache(cwd, "base");
      this.invalidateCheckoutDiffCache(facts.worktreeRoot, "base");
    }
    const context: CheckoutContext = { ...baseContext, facts };
    const checkoutStatus = await this.deps.getCheckoutStatus(cwd, context);
    if (!checkoutStatus.isGit) {
      target.latestMergeBase = null;
      target.latestGit = buildNotGitSnapshot(cwd).git;
      const loadedAtMs = this.deps.now().getTime();
      target.latestGitLoadedAtMs = loadedAtMs;
      target.latestForge = buildForgeUnavailableSnapshot();
      target.latestForgeWeb = null;
      target.latestForgeLoadedAtMs = target.latestGitLoadedAtMs;
      target.latestForgeFallbackError = null;
      this.syncRepoFetchRemoteUrl(target, hadPreviousGit, previousRemoteUrl, null);
      return facts;
    }

    const diffStat = await this.resolveGitSnapshotDiffStat({
      target,
      request,
      context,
      facts,
      previousFacts,
      refreshWorktree,
      isDirty: checkoutStatus.isDirty,
    });

    target.latestGit = {
      isGit: true,
      repoRoot: checkoutStatus.repoRoot,
      mainRepoRoot: checkoutStatus.mainRepoRoot,
      worktreeRelativeCwd: checkoutStatus.worktreeRelativeCwd,
      currentBranch: checkoutStatus.currentBranch,
      headSha: resolveFactsHeadSha(facts),
      remoteUrl: checkoutStatus.remoteUrl,
      isPaseoOwnedWorktree: checkoutStatus.isPaseoOwnedWorktree,
      isDirty: refreshWorktree
        ? checkoutStatus.isDirty
        : (target.latestGit?.isDirty ?? checkoutStatus.isDirty),
      baseRef: checkoutStatus.baseRef,
      baseRefExact: checkoutStatus.baseRefExact,
      comparisonBaseRef: checkoutStatus.comparisonBaseRef,
      defaultBaseRef: checkoutStatus.defaultBaseRef,
      baseRefBranch: checkoutStatus.baseRefBranch,
      aheadBehind: checkoutStatus.aheadBehind,
      upstreamRef: checkoutStatus.upstreamRef,
      aheadOfOrigin: checkoutStatus.aheadOfOrigin,
      behindOfOrigin: checkoutStatus.behindOfOrigin,
      upstreamState: checkoutStatus.upstreamState,
      hasRemote: checkoutStatus.hasRemote,
      pullRemote: checkoutStatus.pullRemote,
      pushRemote: checkoutStatus.pushRemote,
      firstPushRemote: checkoutStatus.firstPushRemote,
      diffStat,
    };
    const loadedAtMs = this.deps.now().getTime();
    target.latestGitLoadedAtMs = loadedAtMs;
    this.syncRepoFetchRemoteUrl(
      target,
      hadPreviousGit,
      previousRemoteUrl,
      checkoutStatus.remoteUrl,
    );

    this.reconcileForgeStateAfterGitRefresh(
      target,
      hadPreviousGit,
      previousRemoteUrl,
      previousForgePrStatusPollKey,
      checkoutStatus.remoteUrl,
    );
    return facts;
  }

  private reconcileForgeStateAfterGitRefresh(
    target: WorkspaceGitTarget,
    hadPreviousGit: boolean,
    previousRemoteUrl: string | null,
    previousForgePrStatusPollKey: string | null,
    remoteUrl: string | null,
  ): void {
    const remoteChanged = hadPreviousGit && previousRemoteUrl !== remoteUrl;
    if (remoteChanged) {
      // Replacement polls must resolve the new remote before querying its repository.
      this.forgeResolver.invalidate(target.cwd);
      target.latestForgeWeb = null;
    }

    const lookupUnavailable =
      !remoteUrl ||
      !target.latestGit?.currentBranch ||
      isCheckoutPrLookupUnavailable(target.latestFacts);
    if (
      !lookupUnavailable &&
      !hadPreviousGit &&
      this.restoreRetainedForgeState(target, remoteUrl)
    ) {
      return;
    }

    const identityChanged =
      remoteChanged || previousForgePrStatusPollKey !== this.getForgePrStatusPollKey(target);
    const needsUnavailableSnapshot =
      lookupUnavailable &&
      (target.latestForge?.authState !== "no_remote" || target.latestForgeLoadedAtMs === null);
    if (identityChanged || needsUnavailableSnapshot) {
      target.latestForge = buildForgeUnavailableSnapshot();
      target.latestForgeLoadedAtMs = lookupUnavailable ? target.latestGitLoadedAtMs : null;
      target.latestForgeFallbackError = null;
    }
    if (remoteUrl && (remoteChanged || !hadPreviousGit)) {
      this.seedForgeIdentityFromSyncResolution(target, remoteUrl);
    }
  }

  private restoreRetainedForgeState(target: WorkspaceGitTarget, remoteUrl: string): boolean {
    const retained = target.retainedSnapshot;
    const published = retained?.publishedForgeStatus;
    // A missing directory can discard the Git snapshot while retaining the PR observation.
    const snapshot = retained?.snapshot ?? published?.snapshot;
    if (!retained || !snapshot || !retainedSnapshotMatchesGit(snapshot, target.latestGit)) {
      return false;
    }

    target.latestForge = snapshot.forge;
    target.latestForgeLoadedAtMs =
      published?.snapshot.forge === snapshot.forge
        ? (published.updatedAtMs ?? target.latestGitLoadedAtMs)
        : null;
    this.restoreRetainedForgeWeb(target, remoteUrl, retained);
    return true;
  }

  private seedForgeIdentityFromSyncResolution(target: WorkspaceGitTarget, remoteUrl: string): void {
    const resolution = this.forgeResolver.resolveFromRemoteUrl(remoteUrl);
    if (!resolution) {
      return;
    }
    const nowMs = this.deps.now().getTime();
    target.latestForgeWeb = forgeWebForResolution({
      remoteUrl,
      resolution,
      previous: target.latestForgeWeb,
      nowMs,
    });
    target.latestForge = {
      ...(target.latestForge ?? buildForgeUnavailableSnapshot()),
      forge: resolution.forge,
    };
  }

  private ensureObservedForgeIdentity(
    target: WorkspaceGitTarget,
    remoteUrl: string,
    resolution: ForgeResolution,
  ): void {
    const nowMs = this.deps.now().getTime();
    const nextForgeWeb = forgeWebForResolution({
      remoteUrl,
      resolution,
      previous: target.latestForgeWeb,
      nowMs,
    });
    const forgeWebChanged = target.latestForgeWeb !== nextForgeWeb;
    const needsForgeId = target.latestForge?.forge !== resolution.forge;
    target.latestForgeWeb = nextForgeWeb;
    if (needsForgeId) {
      target.latestForge = {
        ...(target.latestForge ?? buildForgeUnavailableSnapshot()),
        forge: resolution.forge,
      };
    }
    if (forgeWebChanged || needsForgeId) {
      this.rememberSnapshot(target, this.combineSnapshot(target), { partial: true });
    }
    this.queueForgeWebReferenceLookupIfDue(target);
  }

  private restoreRetainedForgeWeb(
    target: WorkspaceGitTarget,
    remoteUrl: string,
    retained: RetainedWorkspaceSnapshot,
  ): void {
    if (target.latestForgeWeb) {
      return;
    }
    if (retained.forgeWeb && retained.forgeWeb.remoteUrl === remoteUrl) {
      target.latestForgeWeb = retained.forgeWeb;
      return;
    }
    if (!retained.snapshot?.forgeWeb) {
      return;
    }
    const resolution = this.forgeResolver.resolveFromRemoteUrl(remoteUrl);
    if (!resolution) {
      return;
    }
    target.latestForgeWeb = {
      remoteUrl,
      remoteKey: `${resolution.forge}\0${remoteUrl}`,
      forgeWeb: retained.snapshot.forgeWeb,
      retryAtMs: resolution.service.getReferenceRepository ? this.deps.now().getTime() : null,
    };
  }

  private hasRemoteChangedSinceForgeRefresh(target: WorkspaceGitTarget): boolean {
    const refreshedFor = target.forgeRefreshedForRemote;
    return (
      refreshedFor !== null &&
      target.latestGit?.isGit === true &&
      refreshedFor.remoteUrl !== target.latestGit.remoteUrl
    );
  }

  private async refreshForgeSnapshot(
    target: WorkspaceGitTarget,
    request: WorkspaceGitRefreshRequest,
    facts: CheckoutSnapshotFacts,
    runRefreshGitCommand: RunGitCommand,
  ): Promise<void> {
    const remoteUrl = target.latestGit?.remoteUrl ?? null;
    const remoteChangedSinceLastForge =
      target.forgeRefreshedForRemote !== null &&
      target.forgeRefreshedForRemote.remoteUrl !== remoteUrl;
    target.forgeRefreshedForRemote = { remoteUrl };
    const resolution = await this.forgeResolver.resolveFromRemoteUrlAsync(remoteUrl);
    // Every forge gates on the resolver alone: a cloud host matches synchronously
    // and a self-hosted/Enterprise host is recognized by the adapter probe (which
    // this async resolution populates), so GitHub Enterprise is no longer gated
    // out by a cloud-only identity check.
    if (!resolution || !remoteUrl) {
      target.latestForgeFallbackError = null;
      target.latestForge = isCheckoutPrLookupUnavailable(facts)
        ? buildForgeUnavailableSnapshot()
        : buildUnresolvedRemoteForgeSnapshot(remoteUrl);
      target.latestForgeWeb = null;
      target.latestForgeLoadedAtMs = this.deps.now().getTime();
      return;
    }
    const forgeService: ForgeService = resolution.service;
    const forceForge = request.force && request.includeForge;
    if (forceForge) {
      forgeService.invalidate({ cwd: target.cwd });
    }

    const {
      forge: forgeSnapshot,
      checkedAtMs,
      fallbackError,
    } = await loadForgeSnapshot({
      cwd: target.cwd,
      forgeService,
      deps: this.deps,
      force: forceForge,
      reason: request.reason,
      facts,
      remoteUrl,
      runGitCommand: runRefreshGitCommand,
    });
    // Carry the resolved forge (probe-aware) so the wire projection labels
    // self-managed GitLab hosts correctly instead of falling back to "github".
    // Preserve the last known PR across transient lookup errors on the same remote
    // so a temporary CLI timeout does not erase a known open PR or stop Forge polling.
    const previousForge = target.latestForge;
    const preservePreviousPullRequest =
      forgeSnapshot.error !== null &&
      forgeSnapshot.pullRequest === null &&
      !remoteChangedSinceLastForge &&
      previousForge !== null &&
      previousForge.forge === resolution.forge;
    const pullRequest = preservePreviousPullRequest
      ? previousForge.pullRequest
      : forgeSnapshot.pullRequest;
    target.latestForge = { ...forgeSnapshot, pullRequest, forge: resolution.forge };
    target.latestForgeFallbackError = fallbackError ?? null;
    // Publish the host with the snapshot; the parent lookup finishes in the background. Read the
    // previous entry after the wait: a lookup for the old entry may have completed meanwhile.
    const loadedAtMs = this.deps.now().getTime();
    target.latestForgeWeb = forgeWebForResolution({
      remoteUrl,
      resolution,
      previous: target.latestForgeWeb,
      nowMs: loadedAtMs,
    });
    const forgeSucceeded = forgeSnapshot.error === null && forgeSnapshot.authState !== "error";
    target.latestForgeLoadedAtMs = forgeSucceeded ? (checkedAtMs ?? loadedAtMs) : null;
    this.queueForgeWebReferenceLookup(target);
  }

  private combineSnapshot(target: WorkspaceGitTarget): WorkspaceGitRuntimeSnapshot {
    if (!target.latestGit) {
      return target.latestSnapshot ?? buildNotGitSnapshot(target.cwd);
    }

    return {
      cwd: target.cwd,
      git: target.latestGit,
      forge: target.latestForge ?? buildForgeUnavailableSnapshot(),
      // Only the remote it was resolved for: after `git remote set-url` the old host and
      // parent are wrong until the next forge refresh resolves the new remote.
      ...(target.latestForgeWeb?.remoteUrl === target.latestGit.remoteUrl
        ? { forgeWeb: target.latestForgeWeb.forgeWeb }
        : {}),
    };
  }

  private getForgePrStatusPollKey(target: WorkspaceGitTarget): string | null {
    const git = target.latestGit;
    if (!git?.currentBranch || !git.remoteUrl) {
      return null;
    }

    const resolution = this.forgeResolver.resolveFromRemoteUrl(git.remoteUrl);
    if (!resolution) {
      return null;
    }

    const pollTarget = this.resolveForgePrStatusPollTarget(target);
    if (!pollTarget) {
      return null;
    }

    return buildWorkspaceForgePrStatusPollKey({
      forge: resolution.forge,
      remoteUrl: git.remoteUrl,
      target: pollTarget,
    });
  }

  private isCurrentForgePrStatusPoll(target: WorkspaceGitTarget, pollKey: string): boolean {
    return (
      target.forgePrStatusPollKey === pollKey && this.getForgePrStatusPollKey(target) === pollKey
    );
  }

  private rememberForgePrStatusSnapshot(
    target: WorkspaceGitTarget,
    pollKey: string | null,
    github: WorkspaceGitRuntimeSnapshot["forge"],
    resolution?: ForgeResolution,
  ): void {
    if (pollKey !== null && !this.isCurrentForgePrStatusPoll(target, pollKey)) {
      return;
    }

    const nowMs = this.deps.now().getTime();
    target.latestForge = github;
    target.latestForgeFallbackError = null;
    target.latestForgeLoadedAtMs = nowMs;
    const remoteUrl = target.latestGit?.remoteUrl ?? null;
    if (resolution && remoteUrl) {
      target.forgeRefreshedForRemote = { remoteUrl };
      target.latestForgeWeb = forgeWebForResolution({
        remoteUrl,
        resolution,
        previous: target.latestForgeWeb,
        nowMs,
      });
    }
    this.rememberSnapshot(target, this.combineSnapshot(target), {
      forceEmit: false,
    });
    this.queueForgeWebReferenceLookup(target);
  }

  private queueForgeWebReferenceLookupIfDue(
    target: WorkspaceGitTarget,
    options?: { includeForge?: boolean },
  ): void {
    if (!options?.includeForge && !this.hasAnyWorkspaceListeners(target)) {
      return;
    }
    if (target.latestForgeWeb?.retryAtMs != null) {
      this.queueForgeWebReferenceLookup(target);
    }
  }

  private queueForgeWebReferenceLookup(target: WorkspaceGitTarget): void {
    const lookup = this.resolveForgeWebReferenceIfDue(target)
      .catch((error) => {
        if (!this.disposed) {
          this.logger.warn(
            { err: error, cwd: target.cwd },
            "Failed to resolve the forge reference repository",
          );
        }
      })
      .finally(() => {
        this.pendingForgeWebLookups.delete(lookup);
      });
    this.pendingForgeWebLookups.add(lookup);
  }

  // The status poll is the only periodic work an idle workspace has, so it also
  // retries a parent lookup that failed or ran before the forge CLI was signed in.
  private async resolveForgeWebReferenceIfDue(target: WorkspaceGitTarget): Promise<void> {
    const entry = target.latestForgeWeb;
    const remoteUrl = target.latestGit?.remoteUrl ?? null;
    const nowMs = this.deps.now().getTime();
    if (
      !entry ||
      !remoteUrl ||
      entry.remoteUrl !== remoteUrl ||
      entry.retryAtMs === null ||
      nowMs < entry.retryAtMs ||
      target.forgeWebLookupEntry === entry
    ) {
      return;
    }
    target.forgeWebLookupEntry = entry;
    try {
      // The async resolver, like the forge refresh: only it reports the `ssh -G` host for an alias.
      const resolution = await this.forgeResolver.resolveFromRemoteUrlAsync(remoteUrl);
      if (!resolution) {
        return;
      }
      const next = await resolveForgeWebReference({
        cwd: target.cwd,
        resolution,
        entry,
        nowMs,
      });
      if (target.closed || this.workspaceTargets.get(target.cwd) !== target) {
        return;
      }
      // The origin can change while the lookup runs; the old remote's answer is not ours to publish.
      if (target.latestForgeWeb !== entry || target.latestGit?.remoteUrl !== entry.remoteUrl) {
        return;
      }
      target.latestForgeWeb = next;
      const snapshot = target.latestSnapshot;
      if (snapshot?.git.remoteUrl === next.remoteUrl) {
        this.rememberSnapshot(target, { ...snapshot, forgeWeb: next.forgeWeb }, { partial: true });
      }
    } finally {
      if (target.forgeWebLookupEntry === entry) {
        target.forgeWebLookupEntry = null;
      }
    }
  }

  private publishForgeStatus(
    target: WorkspaceGitTarget,
    snapshot: WorkspaceGitRuntimeSnapshot,
  ): void {
    const previous = target.publishedForgeStatus;
    if (previous?.snapshot.forge === snapshot.forge) return;

    target.prRefreshError = null;
    const forge = snapshot.forge;
    const checkedAtMs = target.latestForgeLoadedAtMs;
    const fallbackError = target.latestForgeFallbackError;
    const error = fallbackError ?? getWorkspaceForgeError(forge);
    if (checkedAtMs === null && error === null) {
      target.publishedForgeStatus = null;
      return;
    }
    const previousForBranch = getForgeStatusForBranch(previous, snapshot.git);
    if (
      fallbackError !== null &&
      checkedAtMs !== null &&
      previousForBranch?.updatedAtMs != null &&
      previousForBranch.updatedAtMs > checkedAtMs
    ) {
      // Self-heal polls publish independently of the checkout lookup's fallback cache.
      target.publishedForgeStatus = { ...previousForBranch, snapshot, error: fallbackError };
      return;
    }

    const retainPrevious = error !== null && fallbackError === null;
    const retained = retainPrevious ? previousForBranch : null;
    const updatedAtMs = retainPrevious ? (retained?.updatedAtMs ?? null) : checkedAtMs;
    target.publishedForgeStatus = {
      snapshot,
      forge: forge.forge ?? null,
      authState: forge.authState,
      error,
      updatedAtMs,
      pullRequest: forge.pullRequest ?? retained?.pullRequest ?? null,
    };
  }

  private recordForgePollError(
    target: WorkspaceGitTarget,
    pollKey: string,
    resolution: ForgeResolution,
    error: unknown,
  ): void {
    if (!this.isCurrentForgePrStatusPoll(target, pollKey)) return;

    const message = error instanceof Error ? error.message : String(error);
    const { forge } = resolution;
    if (isForgeAuthError(error)) {
      this.rememberForgePrStatusSnapshot(
        target,
        pollKey,
        { ...buildForgeSnapshot(forgeAuthStateFromError(error), null, { message }), forge },
        resolution,
      );
      return;
    }
    const published = target.publishedForgeStatus;
    if (published) {
      target.publishedForgeStatus = {
        ...published,
        error: message,
      };
      return;
    }

    // A Git-only refresh can publish the new checkout before its first forge result.
    target.publishedForgeStatus = {
      snapshot: target.latestSnapshot ?? this.combineSnapshot(target),
      forge,
      authState: null,
      updatedAtMs: null,
      pullRequest: null,
      error: message,
    };
  }

  // Only the newest target for a cwd may retain its snapshot, so a slow refresh from an older
  // target never replaces facts a later target already read.
  private retainSnapshot(
    target: WorkspaceGitTarget,
    snapshot: WorkspaceGitRuntimeSnapshot | null,
  ): void {
    if (this.disposed) {
      return;
    }
    const liveTarget = this.workspaceTargets.get(target.cwd);
    const retained = this.retainedSnapshots.get(target.cwd);
    if (
      (liveTarget && liveTarget !== target) ||
      (retained && retained.generation > target.generation)
    ) {
      return;
    }
    if (!target.folderMissing && snapshot && snapshot !== target.latestSnapshot) {
      this.publishForgeStatus(target, snapshot);
    }
    const retainedSnapshot = target.folderMissing ? null : (snapshot ?? retained?.snapshot ?? null);
    this.retainedSnapshots.set(target.cwd, {
      generation: target.generation,
      snapshot: retainedSnapshot,
      ...this.getRetainedForgeState(target, retainedSnapshot, retained?.forgeWeb ?? null),
      publishedForgeStatus: target.publishedForgeStatus,
      prRefreshError: target.prRefreshError,
      folderMissing: target.folderMissing,
    });
  }

  private getRetainedForgeState(
    target: WorkspaceGitTarget,
    snapshot: WorkspaceGitRuntimeSnapshot | null,
    retainedForgeWeb: ForgeWebEntry | null,
  ): Pick<RetainedWorkspaceSnapshot, "forgeWeb" | "forgeLoaded" | "pullRequestLookupTarget"> {
    if (!snapshot) {
      return { forgeWeb: null, forgeLoaded: false, pullRequestLookupTarget: null };
    }

    const forgeWeb = target.latestForgeWeb ?? retainedForgeWeb;
    const facts = target.latestFacts;
    return {
      forgeWeb: forgeWeb?.remoteUrl === snapshot.git.remoteUrl ? forgeWeb : null,
      forgeLoaded: target.latestForgeLoadedAtMs !== null && snapshotHasLoadedForge(snapshot),
      pullRequestLookupTarget:
        facts?.isGit && facts.currentBranch === snapshot.git.currentBranch
          ? (facts.pullRequestLookupTarget ?? null)
          : target.retainedPullRequestLookupTarget,
    };
  }

  private rememberSnapshot(
    target: WorkspaceGitTarget,
    snapshot: WorkspaceGitRuntimeSnapshot,
    options?: RememberSnapshotOptions,
  ): void {
    if (target.folderMissing) {
      return;
    }
    if (target.closed || this.workspaceTargets.get(target.cwd) !== target) {
      this.retainSnapshot(target, snapshot);
      return;
    }
    const explicitlyPartial = options?.partial === true;
    const invalidatedInFlight =
      target.refreshState.status === "in-flight" && target.refreshState.invalidated === true;
    if (invalidatedInFlight) {
      target.latestGitLoadedAtMs = null;
      target.latestForgeLoadedAtMs = null;
    }
    const gitAndForgeLoaded =
      target.latestGitLoadedAtMs !== null && target.latestForgeLoadedAtMs !== null;
    const canPublishForge = !explicitlyPartial && !invalidatedInFlight;
    const refreshed = canPublishForge && gitAndForgeLoaded;
    target.latestSnapshot = snapshot;
    target.retainedSnapshot = null;
    this.retainedSnapshots.delete(target.cwd);
    if (canPublishForge) {
      this.publishForgeStatus(target, snapshot);
    }
    if (this.hasAnyWorkspaceListeners(target)) {
      this.updateForgePrStatusPollForTarget(target);
    }
    const fingerprint = JSON.stringify(snapshot);
    const fingerprintMatches = target.latestFingerprint === fingerprint;
    if (fingerprintMatches && !options?.forceEmit) {
      return;
    }
    target.latestFingerprint = invalidatedInFlight ? null : fingerprint;
    for (const listener of this.snapshotUpdatedListeners) {
      try {
        listener(snapshot, { refreshed });
      } catch (error) {
        this.logger.warn(
          { err: error, cwd: snapshot.cwd },
          "Workspace git snapshot listener threw",
        );
      }
    }
    for (const listener of Array.from(target.listeners)) {
      listener(snapshot);
    }
    for (const listener of Array.from(target.forgeListeners)) {
      listener(snapshot);
    }
  }

  private stopRepoFetchSchedule(target: RepoGitTarget): void {
    if (target.fetchState.kind === "scheduled") {
      clearTimeout(target.fetchState.timer);
    }
    if (!target.closed && target.fetchState.kind === "in-flight") {
      target.fetchState = {
        kind: "in-flight",
        remoteUrl: null,
        consecutiveErrors: 0,
        pendingRetry: "none",
      };
      return;
    }
    target.fetchState = { kind: "idle", remoteUrl: null };
  }

  private resumeRepoFetch(target: RepoGitTarget, remoteUrlOverride?: string): void {
    if (target.closed || this.repoTargets.get(target.repoGitRoot) !== target) {
      return;
    }
    const remoteUrl =
      remoteUrlOverride !== undefined ? remoteUrlOverride : target.fetchState.remoteUrl;
    if (remoteUrl === null) {
      return;
    }
    if (target.fetchState.kind === "in-flight") {
      const pendingRetry =
        remoteUrlOverride !== undefined || target.fetchState.pendingRetry === "always"
          ? "always"
          : "on-error";
      target.fetchState = {
        kind: "in-flight",
        remoteUrl,
        consecutiveErrors: 0,
        pendingRetry,
      };
      return;
    }
    if (target.fetchState.kind === "scheduled") {
      clearTimeout(target.fetchState.timer);
    }
    target.fetchState = { kind: "idle", remoteUrl };
    void this.runRepoFetch(target);
  }

  private resumeRepoFetchIfPausedOrErrored(workspaceTarget: WorkspaceGitTarget): void {
    if (!workspaceTarget.repoGitRoot) {
      return;
    }
    const repoTarget = this.repoTargets.get(workspaceTarget.repoGitRoot);
    if (!repoTarget || repoTarget.closed) {
      return;
    }
    const state = repoTarget.fetchState;
    if (
      state.kind === "in-flight" ||
      state.kind === "paused-auth" ||
      (state.kind === "scheduled" && state.consecutiveErrors > 0)
    ) {
      this.resumeRepoFetch(repoTarget);
    }
  }

  private syncRepoFetchRemoteUrl(
    workspaceTarget: WorkspaceGitTarget,
    hadPreviousGit: boolean,
    previousRemoteUrl: string | null,
    nextRemoteUrl: string | null,
  ): void {
    if (!workspaceTarget.repoGitRoot) {
      return;
    }
    const repoTarget = this.repoTargets.get(workspaceTarget.repoGitRoot);
    if (!repoTarget || repoTarget.closed) {
      return;
    }
    if (repoTarget.fetchState.remoteUrl === undefined) {
      if (nextRemoteUrl === null) {
        this.stopRepoFetchSchedule(repoTarget);
      } else {
        repoTarget.fetchState = { ...repoTarget.fetchState, remoteUrl: nextRemoteUrl };
      }
      return;
    }
    if (!hadPreviousGit || previousRemoteUrl === nextRemoteUrl) {
      return;
    }
    if (repoTarget.fetchState.remoteUrl === nextRemoteUrl) {
      return;
    }
    if (nextRemoteUrl === null) {
      this.stopRepoFetchSchedule(repoTarget);
      return;
    }
    this.resumeRepoFetch(repoTarget, nextRemoteUrl);
  }

  private armRepoFetchTimer(
    target: RepoGitTarget,
    remoteUrl: string | undefined,
    consecutiveErrors: number,
    delayMs: number,
  ): void {
    if (target.fetchState.kind === "scheduled") {
      clearTimeout(target.fetchState.timer);
    }
    const timer = this.deps.scheduleRepoFetch(() => {
      void this.runRepoFetch(target);
    }, delayMs);
    target.fetchState = { kind: "scheduled", remoteUrl, timer, consecutiveErrors };
  }

  private scheduleNextRepoFetch(
    target: RepoGitTarget,
    remoteUrl: string | undefined,
    previousErrors: number,
    fetchError: unknown | null,
  ): void {
    if (target.closed || this.disposed || this.repoTargets.get(target.repoGitRoot) !== target) {
      target.fetchState = { kind: "idle", remoteUrl: null };
      return;
    }

    if (fetchError !== null && isGitFetchAuthError(fetchError)) {
      target.fetchState = { kind: "paused-auth", remoteUrl };
      this.logger.warn(
        { err: fetchError, repoGitRoot: target.repoGitRoot, cwd: target.cwd },
        "Background git fetch paused due to authentication failure",
      );
      return;
    }

    if (fetchError !== null) {
      const consecutiveErrors = previousErrors + 1;
      const delayMs = computeBackgroundGitFetchDelayMs(consecutiveErrors);
      this.logger.warn(
        {
          err: fetchError,
          repoGitRoot: target.repoGitRoot,
          cwd: target.cwd,
          attempt: consecutiveErrors,
          retryInMs: delayMs,
        },
        "Background git fetch failed; retrying with backoff",
      );
      this.armRepoFetchTimer(target, remoteUrl, consecutiveErrors, delayMs);
      return;
    }

    this.armRepoFetchTimer(target, remoteUrl, 0, BACKGROUND_GIT_FETCH_INTERVAL_MS);
  }

  private async runRepoFetch(target: RepoGitTarget): Promise<void> {
    if (
      target.closed ||
      target.fetchState.kind === "in-flight" ||
      target.fetchState.remoteUrl === null ||
      this.repoTargets.get(target.repoGitRoot) !== target
    ) {
      return;
    }
    const previousErrors =
      target.fetchState.kind === "scheduled" ? target.fetchState.consecutiveErrors : 0;
    if (target.fetchState.kind === "scheduled") {
      clearTimeout(target.fetchState.timer);
    }

    target.fetchState = {
      kind: "in-flight",
      remoteUrl: target.fetchState.remoteUrl,
      consecutiveErrors: previousErrors,
      pendingRetry: "none",
    };
    this.logger.debug(
      { repoGitRoot: target.repoGitRoot, cwd: target.cwd },
      "Running background git fetch",
    );

    let result: WorkspaceGitFetchResult | null = null;
    let thrownError: unknown = null;
    const eventsBeforeFetchSnapshot: FileChange[] = [];
    let sawPackedRefEventDuringFetch = false;
    try {
      try {
        const memoizedObjectsDir = target.objectsDir ?? undefined;
        const skipRefSnapshotsWhenNoOp = target.knownRefs !== null;
        const fetchObserver: WorkspaceGitFetchObserver = {
          onRefSnapshot: (phase) => {
            const events = target.bufferedFetchMetadataEvents.splice(0);
            if (events.some((event) => this.isPackedRefStoreEvent(target, event))) {
              sawPackedRefEventDuringFetch = true;
            }
            if (phase === "before") {
              eventsBeforeFetchSnapshot.push(...events);
            }
          },
        };
        const fetchRunGit = createRunGitCommand("background-fetch", { priority: "background" });
        const fetchOptions: WorkspaceGitFetchOptions = {};
        if (memoizedObjectsDir !== undefined) {
          fetchOptions.objectsDir = memoizedObjectsDir;
        }
        if (skipRefSnapshotsWhenNoOp) {
          fetchOptions.skipRefSnapshotsWhenNoOp = true;
        }
        result = await this.deps.runGitFetch(target.cwd, fetchObserver, fetchRunGit, fetchOptions);
      } catch (error) {
        thrownError = error;
      }
      if (target.closed || this.repoTargets.get(target.repoGitRoot) !== target) {
        return;
      }
      const fetchError = thrownError ?? result?.error ?? null;
      this.applyRepoFetchResult({
        target,
        result,
        eventsBeforeFetchSnapshot,
        sawPackedRefEventDuringFetch,
      });
      this.completeInFlightRepoFetch(target, fetchError);
    } finally {
      this.finalizeInFlightRepoFetch(target);
    }
  }

  private completeInFlightRepoFetch(target: RepoGitTarget, fetchError: unknown | null): void {
    const state = target.fetchState;
    if (state.kind !== "in-flight") {
      return;
    }
    if (state.remoteUrl === null) {
      target.fetchState = { kind: "idle", remoteUrl: null };
      return;
    }
    const shouldRetryImmediately =
      state.pendingRetry === "always" || (state.pendingRetry === "on-error" && fetchError !== null);
    if (shouldRetryImmediately) {
      return;
    }
    this.scheduleNextRepoFetch(target, state.remoteUrl, state.consecutiveErrors, fetchError);
  }

  private finalizeInFlightRepoFetch(target: RepoGitTarget): void {
    if (target.fetchState.kind !== "in-flight") {
      return;
    }
    const { remoteUrl, pendingRetry } = target.fetchState;
    target.fetchState = { kind: "idle", remoteUrl };
    if (
      remoteUrl !== null &&
      pendingRetry !== "none" &&
      !target.closed &&
      this.repoTargets.get(target.repoGitRoot) === target
    ) {
      void this.runRepoFetch(target);
    }
  }

  private recordRepoFetchKnownState(
    target: RepoGitTarget,
    result: WorkspaceGitFetchResult & { changes: WorkspaceGitRemoteRefChange[] },
  ): boolean {
    const expiresAtMs = this.deps.now().getTime() + FETCH_METADATA_ECHO_TTL_MS;
    const remoteRefShapeChanged =
      target.knownRemoteRefs !== null &&
      result.remoteRefs !== undefined &&
      !remoteRefShapeExplainedByChanges(target.knownRemoteRefs, result.remoteRefs, result.changes);
    if (result.remoteRefs) {
      target.knownRemoteRefs = new Set(result.remoteRefs);
    }
    if (result.allRefs) {
      target.knownRefs = new Map(result.allRefs);
    }
    if (result.objectsDir) {
      target.objectsDir = result.objectsDir;
    }
    target.recentFetchRemoteRefChanges.clear();
    for (const change of result.changes) {
      target.recentFetchRemoteRefChanges.set(change.ref, { change, expiresAtMs });
    }
    return remoteRefShapeChanged;
  }

  private mergePreSnapshotPackedRefChanges(input: {
    preSnapshotKnownRefs: Map<string, string> | null;
    preSnapshotKnownRemoteRefs: Set<string> | null;
    hasPreSnapshotPackedRefEvent: boolean;
    sawPackedRefEventDuringFetch: boolean;
    result: WorkspaceGitFetchResult & { changes: WorkspaceGitRemoteRefChange[] };
  }): { changes: WorkspaceGitRemoteRefChange[]; preSnapshotNonRemoteChanged: boolean } {
    const {
      preSnapshotKnownRefs,
      preSnapshotKnownRemoteRefs,
      hasPreSnapshotPackedRefEvent,
      sawPackedRefEventDuringFetch,
      result,
    } = input;
    if (
      preSnapshotKnownRefs === null ||
      result.allRefs === undefined ||
      !sawPackedRefEventDuringFetch
    ) {
      return { changes: result.changes, preSnapshotNonRemoteChanged: false };
    }
    const diff = diffWorkspaceGitRefs(preSnapshotKnownRefs, result.allRefs);
    const covered = new Set(result.changes.map((change) => change.ref));
    const reconciled = [...result.changes];
    for (const change of diff.remoteChanges) {
      if (covered.has(change.ref)) {
        continue;
      }
      // A loose remote ref created earlier while idle is already recorded in `knownRemoteRefs`
      // and routed; do not re-emit it as a newly added ref during fetch reconciliation.
      if (change.kind === "added" && preSnapshotKnownRemoteRefs?.has(change.ref)) {
        continue;
      }
      reconciled.push(change);
    }
    return {
      changes: reconciled,
      // Only treat baseline non-remote diffs as requiring a full refresh when a packed-ref or
      // reftable store event arrived before the fetch `before` snapshot (e.g. a concurrent local
      // branch commit in a reftable repo). Events between `before` and `after` come from fetch
      // itself (such as pruning a packed ref) and must not let older loose local commits derail
      // narrow remote routing.
      preSnapshotNonRemoteChanged: hasPreSnapshotPackedRefEvent && diff.nonRemoteRefsChanged,
    };
  }

  private flushPreSnapshotFetchMetadataEvents(input: {
    target: RepoGitTarget;
    eventsBeforeFetchSnapshot: FileChange[];
    canReconcilePackedRefsFromFetch: boolean;
  }): void {
    const { target, eventsBeforeFetchSnapshot, canReconcilePackedRefsFromFetch } = input;
    if (!canReconcilePackedRefsFromFetch) {
      this.flushFetchMetadataEvents(target, eventsBeforeFetchSnapshot);
      return;
    }
    this.invalidateMetadataReaderFromRepoEvents(target, eventsBeforeFetchSnapshot);
    target.packedRefsLoosePruneUntilMs =
      this.deps.now().getTime() + PACKED_REFS_LOOSE_PRUNE_WINDOW_MS;
    const remainingPreSnapshotEvents = eventsBeforeFetchSnapshot.filter(
      (event) =>
        !this.isPackedRefStoreEvent(target, event) && !this.isLooseRefDeleteEvent(target, event),
    );
    this.flushFetchMetadataEvents(target, remainingPreSnapshotEvents);
  }

  private routeFetchRemoteChanges(
    target: RepoGitTarget,
    changes: readonly WorkspaceGitRemoteRefChange[],
  ): void {
    if (changes.length === 0) {
      return;
    }
    const refreshes = new Map<string, RepoMetadataWorkspaceRefresh>();
    for (const change of changes) {
      const routed = this.routeRemoteBranchRef(target, change.ref, refreshes, {
        narrow: change.kind === "moved",
        existenceChange: change.kind === "moved" ? undefined : change.kind,
      });
      if (!routed) {
        const hasMovedRemoteRef = changes.some((entry) => entry.kind === "moved");
        this.scheduleRepoMetadataRefresh(target, "repo-fetch-ref-shape", hasMovedRemoteRef);
        return;
      }
    }
    if (refreshes.size > 0) {
      const structureAbsorbedMove = Array.from(refreshes.values()).some(
        (refresh) => refresh.structural && refresh.movedRemoteRefs.size > 0,
      );
      this.scheduleRepoMetadataRefresh(target, "repo-fetch", structureAbsorbedMove, refreshes);
    }
  }

  private applyRepoFetchResult(input: {
    target: RepoGitTarget;
    result: WorkspaceGitFetchResult | null;
    eventsBeforeFetchSnapshot: FileChange[];
    sawPackedRefEventDuringFetch?: boolean;
  }): void {
    const {
      target,
      result,
      eventsBeforeFetchSnapshot,
      sawPackedRefEventDuringFetch = false,
    } = input;
    const preSnapshotKnownRefs = target.knownRefs;
    const preSnapshotKnownRemoteRefs = target.knownRemoteRefs;
    const hasPreSnapshotPackedRefEvent = eventsBeforeFetchSnapshot.some((event) =>
      this.isPackedRefStoreEvent(target, event),
    );
    const canReconcilePackedRefsFromFetch =
      result !== null &&
      result.changes !== null &&
      result.allRefs !== undefined &&
      preSnapshotKnownRefs !== null &&
      hasPreSnapshotPackedRefEvent;
    this.flushPreSnapshotFetchMetadataEvents({
      target,
      eventsBeforeFetchSnapshot,
      canReconcilePackedRefsFromFetch,
    });
    if (!result || result.changes === null) {
      target.recentFetchRemoteRefChanges.clear();
      target.knownRemoteRefs = null;
      target.knownRefs = null;
      target.objectsDir = null;
      this.flushBufferedFetchMetadataEvents(target);
      if (result && !result.error) {
        this.logger.warn(
          { repoGitRoot: target.repoGitRoot, cwd: target.cwd },
          "Background git fetch ref classification failed; using structural refresh",
        );
      }
      this.scheduleRepoMetadataRefresh(target, "repo-fetch-unclassified", false);
      return;
    }
    if (result.error && (result.changes.length > 0 || result.nonRemoteRefsChanged === true)) {
      this.logger.warn(
        { err: result.error, repoGitRoot: target.repoGitRoot, cwd: target.cwd },
        "Background git fetch completed with errors after changing refs",
      );
    }
    const reconciled = this.mergePreSnapshotPackedRefChanges({
      preSnapshotKnownRefs,
      preSnapshotKnownRemoteRefs,
      hasPreSnapshotPackedRefEvent,
      sawPackedRefEventDuringFetch: sawPackedRefEventDuringFetch || hasPreSnapshotPackedRefEvent,
      result: { ...result, changes: result.changes },
    });
    const remoteRefShapeChanged = this.recordRepoFetchKnownState(target, {
      ...result,
      changes: reconciled.changes,
    });
    this.flushBufferedFetchMetadataEvents(target);
    if (
      reconciled.preSnapshotNonRemoteChanged ||
      result.nonRemoteRefsChanged === true ||
      remoteRefShapeChanged
    ) {
      const refreshWorktree =
        reconciled.preSnapshotNonRemoteChanged ||
        reconciled.changes.some((change) => change.kind === "moved");
      this.scheduleRepoMetadataRefresh(target, "repo-fetch-ref-shape", refreshWorktree);
      return;
    }
    this.routeFetchRemoteChanges(target, reconciled.changes);
  }

  private flushBufferedFetchMetadataEvents(target: RepoGitTarget): void {
    this.flushFetchMetadataEvents(target, target.bufferedFetchMetadataEvents.splice(0));
  }

  private flushFetchMetadataEvents(target: RepoGitTarget, events: FileChange[]): void {
    if (events.length === 0) {
      return;
    }
    this.processRepoMetadataBatch(target, events, "git-metadata-watch-after-fetch");
  }

  private isPackedRefStoreEvent(target: RepoGitTarget, event: FileChange): boolean {
    const relative = target.paths.relative(event.path);
    if (!relative) {
      return false;
    }
    const effect = classifyGitMetadataPath("common", relative);
    return (
      effect.kind === "all" && (relative === "packed-refs" || relative.startsWith("reftable/"))
    );
  }

  private isSharedConfigEvent(target: RepoGitTarget, event: FileChange): boolean {
    return target.paths.relative(event.path)?.replaceAll("\\", "/") === "config";
  }

  private isLooseRefDeleteEvent(target: RepoGitTarget, event: FileChange): boolean {
    if (event.type !== "delete") {
      return false;
    }
    const relative = target.paths.relative(event.path);
    if (!relative) {
      return false;
    }
    const effect = classifyGitMetadataPath("common", relative);
    if (effect.kind !== "ref") {
      return false;
    }
    return effect.namespace !== "remote" || !isRemoteHeadRef(effect.ref);
  }

  private isBareRemoteDirDeleteEvent(target: RepoGitTarget, event: FileChange): boolean {
    if (event.type !== "delete") {
      return false;
    }
    const relative = target.paths.relative(event.path);
    if (!relative) {
      return false;
    }
    const effect = classifyGitMetadataPath("common", relative);
    return effect.kind === "ref" && effect.namespace === "remote" && !effect.ref.includes("/");
  }

  private invalidateWorktreeMetadataFromEvent(target: RepoGitTarget, eventPath: string): void {
    for (const workspaceKey of target.workspaceKeys) {
      const workspaceTarget = this.workspaceTargets.get(workspaceKey);
      const worktreeRel = workspaceTarget?.gitDirPaths?.relative(eventPath)?.replaceAll("\\", "/");
      if (
        worktreeRel !== "commondir" &&
        worktreeRel !== "config.worktree" &&
        worktreeRel !== "HEAD"
      ) {
        continue;
      }
      this.metadataReader.invalidateWorktree(workspaceKey);
      const worktreeGitDir = workspaceTarget?.latestFacts?.isGit
        ? workspaceTarget.latestFacts.absoluteGitDir
        : null;
      if (worktreeGitDir) {
        this.metadataReader.invalidateWorktree(worktreeGitDir);
      }
    }
  }

  private invalidateMetadataReaderFromRepoEvents(
    target: RepoGitTarget,
    events: readonly FileChange[],
  ): void {
    let invalidatedConfig = false;
    let invalidatedRefs = false;
    let markedReftable = false;
    for (const event of events) {
      const commonRel = target.paths.relative(event.path)?.replaceAll("\\", "/");
      if (commonRel === "commondir") {
        this.metadataReader.invalidateRepo(target.repoGitRoot, "all");
        return;
      }
      if (isRepoConfigInvalidationPath(commonRel)) {
        if (!invalidatedConfig) {
          this.metadataReader.invalidateRepo(target.repoGitRoot, "config");
          invalidatedConfig = true;
        }
        continue;
      }
      if (commonRel?.startsWith("reftable/")) {
        target.reftableDetected = true;
        if (!markedReftable) {
          this.metadataReader.setRepoWatchActive(target.repoGitRoot, true, { isReftable: true });
          markedReftable = true;
        }
        if (!invalidatedRefs) {
          this.metadataReader.invalidateRepo(target.repoGitRoot, "refs");
          invalidatedRefs = true;
        }
        continue;
      }
      if (isRepoRefsInvalidationPath(commonRel)) {
        if (!invalidatedRefs) {
          this.metadataReader.invalidateRepo(target.repoGitRoot, "refs");
          invalidatedRefs = true;
        }
        continue;
      }
      this.invalidateWorktreeMetadataFromEvent(target, event.path);
    }
  }

  private processRepoMetadataBatch(
    target: RepoGitTarget,
    events: FileChange[],
    reason: string,
  ): void {
    this.invalidateMetadataReaderFromRepoEvents(target, events);
    const nonDeferredEvents: FileChange[] = [];
    const packedRefEvents: FileChange[] = [];
    const deferredRefCheckEvents: FileChange[] = [];
    const sharedConfigEvents: FileChange[] = [];
    const nowMs = this.deps.now().getTime();
    const hasPackedRefEvent = events.some((event) => this.isPackedRefStoreEvent(target, event));
    if (hasPackedRefEvent) {
      target.packedRefsLoosePruneUntilMs = nowMs + PACKED_REFS_LOOSE_PRUNE_WINDOW_MS;
    }
    const inPackedRefsLoosePruneWindow =
      hasPackedRefEvent ||
      target.packedRefsResolve.inFlight !== null ||
      target.packedRefsLoosePruneUntilMs >= nowMs;
    for (const event of events) {
      if (this.isPackedRefStoreEvent(target, event)) {
        packedRefEvents.push(event);
      } else if (this.isSharedConfigEvent(target, event)) {
        sharedConfigEvents.push(event);
      } else if (
        (inPackedRefsLoosePruneWindow && this.isLooseRefDeleteEvent(target, event)) ||
        this.isBareRemoteDirDeleteEvent(target, event)
      ) {
        // `git pack-refs` rewrites `packed-refs` and prunes the newly packed loose ref
        // files (and empty parent dirs like `refs/remotes/origin`), sometimes across
        // separate watcher callbacks on macOS FSEvents. Verify against `for-each-ref`
        // instead of mistaking a loose-file prune for a ref deletion.
        deferredRefCheckEvents.push(event);
      } else {
        nonDeferredEvents.push(event);
      }
    }

    let scheduledRepoWide = false;
    if (nonDeferredEvents.length > 0) {
      const routed = this.routeRepoMetadataEvents(target, nonDeferredEvents);
      scheduledRepoWide = routed === null;
      if (routed === null || routed.size > 0) {
        this.scheduleRepoMetadataRefresh(target, reason, true, routed);
      }
    }

    if (sharedConfigEvents.length > 0) {
      this.triggerSharedConfigResolution(target, reason);
    }

    if (packedRefEvents.length === 0 && deferredRefCheckEvents.length === 0) {
      return;
    }

    if (target.knownRefs === null) {
      if (!scheduledRepoWide) {
        target.knownRemoteRefs = null;
        this.scheduleRepoMetadataRefresh(target, reason, true, null);
      }
      this.triggerPackedRefsResolution(target, reason, true);
      return;
    }

    this.triggerPackedRefsResolution(target, reason, scheduledRepoWide);
  }

  private runCoalescedRepoRead(
    target: RepoGitTarget,
    state: CoalescedRepoReadState,
    runPass: () => Promise<void>,
    onFinally?: () => void,
  ): void {
    if (state.inFlight) {
      state.pending = true;
      return;
    }

    state.inFlight = (async () => {
      do {
        state.pending = false;
        await runPass();
      } while (
        state.pending &&
        !target.closed &&
        this.repoTargets.get(target.repoGitRoot) === target
      );
    })().finally(() => {
      state.inFlight = null;
      state.pending = false;
      onFinally?.();
    });
  }

  private triggerSharedConfigResolution(target: RepoGitTarget, reason: string): void {
    this.runCoalescedRepoRead(target, target.sharedConfigResolve, async () => {
      const next = await this.deps.readSharedGitConfig(target.repoGitRoot);
      if (target.closed || this.repoTargets.get(target.repoGitRoot) !== target) {
        return;
      }
      this.applySharedConfigSnapshot(target, reason, next);
    });
  }

  private applySharedConfigSnapshot(
    target: RepoGitTarget,
    reason: string,
    next: GitConfigSections | null,
  ): void {
    const previous = target.sharedConfig;
    target.sharedConfig = next;
    const changedBranches = previous && next ? changedBranchSections(previous, next) : null;
    if (changedBranches === null) {
      void this.refreshWorkingTreeIgnoresForWorkspaces(target.workspaceKeys);
      this.scheduleRepoMetadataRefresh(target, reason, true, null);
      return;
    }
    if (changedBranches.size === 0) {
      return;
    }
    const refreshes = new Map<string, RepoMetadataWorkspaceRefresh>();
    for (const branch of changedBranches) {
      this.routeConfigBranchChange(target, branch, refreshes);
    }
    if (refreshes.size > 0) {
      this.scheduleRepoMetadataRefresh(target, reason, true, refreshes);
    }
  }

  private triggerPackedRefsResolution(
    target: RepoGitTarget,
    reason: string,
    seedOnly: boolean,
  ): void {
    if (target.packedRefsResolve.inFlight) {
      target.packedRefsResolve.pending = true;
      if (!seedOnly) {
        target.packedRefsResolvePendingRequiresRefresh = true;
      }
      return;
    }

    let skipRefreshFirstPass = seedOnly;
    this.runCoalescedRepoRead(
      target,
      target.packedRefsResolve,
      async () => {
        const after = await tryReadWorkspaceGitRefs(target.cwd, this.observationPackedRefsGit);
        if (target.closed || this.repoTargets.get(target.repoGitRoot) !== target) {
          return;
        }
        if (target.packedRefsResolvePendingRequiresRefresh) {
          skipRefreshFirstPass = false;
          target.packedRefsResolvePendingRequiresRefresh = false;
        }
        this.applyPackedRefsSnapshot(target, reason, after, skipRefreshFirstPass);
        skipRefreshFirstPass = false;
      },
      () => {
        target.packedRefsResolvePendingRequiresRefresh = false;
      },
    );
  }

  private applyPackedRefsSnapshot(
    target: RepoGitTarget,
    reason: string,
    after: Map<string, string> | null,
    skipRefresh: boolean,
  ): void {
    const before = target.knownRefs;
    if (after === null) {
      if (!skipRefresh) {
        target.knownRemoteRefs = null;
        target.knownRefs = null;
        this.scheduleRepoMetadataRefresh(target, reason, true, null);
      }
      return;
    }
    if (before === null) {
      target.knownRefs = after;
      target.knownRemoteRefs = collectWorkspaceGitRemoteRefs(after);
      if (!skipRefresh) {
        this.scheduleRepoMetadataRefresh(target, reason, true, null);
      }
      return;
    }

    const changedRefs = collectChangedRefNames(before, after);

    target.knownRefs = after;
    const afterRemoteRefs = collectWorkspaceGitRemoteRefs(after);
    if (skipRefresh) {
      target.knownRemoteRefs = afterRemoteRefs;
      return;
    }

    const routed = this.routePackedRefChanges(target, changedRefs, afterRemoteRefs);
    target.knownRemoteRefs = afterRemoteRefs;
    if (routed === null) {
      this.scheduleRepoMetadataRefresh(target, reason, true, null);
    } else if (routed.size > 0) {
      this.scheduleRepoMetadataRefresh(target, reason, true, routed);
    }
  }

  private routePackedRefChanges(
    target: RepoGitTarget,
    changedRefs: string[],
    afterRemoteRefs: Set<string>,
  ): Map<string, RepoMetadataWorkspaceRefresh> | null {
    const refreshes = new Map<string, RepoMetadataWorkspaceRefresh>();
    for (const ref of changedRefs) {
      const effect = classifyGitMetadataPath("common", ref);
      if (effect.kind === "ref" && effect.namespace === "remote") {
        const existedBefore = target.knownRemoteRefs?.has(effect.ref) === true;
        const existsAfter = afterRemoteRefs.has(effect.ref);
        if (existedBefore && existsAfter) {
          if (!this.routeRemoteBranchRef(target, effect.ref, refreshes, { narrow: true })) {
            return null;
          }
        } else if (
          !this.routeRemoteBranchRef(target, effect.ref, refreshes, {
            existenceChange: existsAfter ? "added" : "deleted",
          })
        ) {
          return null;
        }
      } else if (effect.kind === "ref" && effect.namespace === "local") {
        this.routeLocalBranchRef(target, effect.ref, refreshes);
      } else if (effect.kind === "all") {
        return null;
      }
    }
    return refreshes;
  }

  private removeWorkspaceListener(cwd: string, listener: WorkspaceGitListener): void {
    const target = this.workspaceTargets.get(cwd);
    if (!target) {
      return;
    }

    target.listeners.delete(listener);
    if (target.listeners.size > 0) {
      return;
    }
    if (target.forgeListeners.size > 0) {
      // Downgrading from full live watch to Forge-only polling releases filesystem watchers
      // immediately while keeping the batched Forge PR poll (or missing-folder probe) alive.
      this.stopFilesystemObservation(target);
      if (target.folderMissing) {
        this.scheduleMissingFolderProbe(target);
      }
      return;
    }

    this.releaseTargetIfUnobserved(target);
  }

  private removeForgeListener(cwd: string, listener: WorkspaceGitListener): void {
    const target = this.workspaceTargets.get(cwd);
    if (!target) {
      return;
    }

    target.forgeListeners.delete(listener);
    if (this.hasAnyWorkspaceListeners(target)) {
      return;
    }

    this.releaseTargetIfUnobserved(target);
  }

  private releaseTargetIfUnobserved(target: WorkspaceGitTarget): void {
    if (
      !target.explicitPrRefresh &&
      (this.releaseGraceMs <= 0 || !this.isWorkspaceObservationEstablished(target))
    ) {
      this.removeWorkspaceTarget(target);
      return;
    }

    // Stop polling when the last observer leaves. Explicit refresh work keeps the target alive.
    this.stopForgePrStatusPollForTarget(target);
    if (!target.explicitPrRefresh) this.armWorkspaceReleaseTimer(target);
  }

  private scheduleOrphanWorkspaceRelease(target: WorkspaceGitTarget): void {
    if (
      this.disposed ||
      target.closed ||
      target.explicitPrRefresh ||
      this.hasAnyWorkspaceListeners(target) ||
      this.workspaceTargets.get(target.cwd) !== target
    ) {
      return;
    }
    if (this.releaseGraceMs <= 0) {
      if (
        target.refreshState.status === "idle" &&
        !target.folderRestorePromise &&
        !target.observationSetupPromise
      ) {
        this.removeWorkspaceTarget(target);
      }
      return;
    }
    this.armWorkspaceReleaseTimer(target);
  }

  private armWorkspaceReleaseTimer(target: WorkspaceGitTarget): void {
    this.cancelWorkspaceRelease(target);
    target.releaseTimer = setTimeout(() => {
      target.releaseTimer = null;
      if (
        this.disposed ||
        target.closed ||
        target.explicitPrRefresh ||
        this.hasAnyWorkspaceListeners(target) ||
        this.workspaceTargets.get(target.cwd) !== target
      ) {
        return;
      }
      if (target.refreshState.status === "in-flight" || target.folderRestorePromise) {
        this.scheduleOrphanWorkspaceRelease(target);
        return;
      }
      this.removeWorkspaceTarget(target);
    }, this.releaseGraceMs);
    target.releaseTimer.unref?.();
  }

  /** Only a fully watched target stays warm; one still recovering a watcher is released now. */
  private isWorkspaceObservationEstablished(target: WorkspaceGitTarget): boolean {
    const repoTarget = target.repoGitRoot ? this.repoTargets.get(target.repoGitRoot) : undefined;
    return Boolean(
      target.latestSnapshot &&
      !target.folderMissing &&
      target.workingTreeWatchTarget?.subscription &&
      repoTarget?.subscription,
    );
  }

  /** A change seen while nobody listens ends the grace: the next consumer re-reads, nobody pays now. */
  private releaseChangedWarmTarget(target: WorkspaceGitTarget): boolean {
    if (
      this.hasAnyWorkspaceListeners(target) ||
      target.explicitPrRefresh ||
      !target.releaseTimer ||
      !this.isWorkspaceObservationEstablished(target)
    ) {
      return false;
    }
    this.cancelWorkspaceRelease(target);
    this.removeWorkspaceTarget(target);
    return true;
  }

  private cancelWorkspaceRelease(target: WorkspaceGitTarget): void {
    if (target.releaseTimer) {
      clearTimeout(target.releaseTimer);
      target.releaseTimer = null;
    }
  }

  private removeWorkspaceTarget(target: WorkspaceGitTarget): void {
    if (target.folderMissing || target.latestSnapshot || target.prRefreshError !== null) {
      this.retainSnapshot(target, target.latestSnapshot);
    }
    this.detachWorkspaceFromRepoTarget(target);
    this.closeWorkspaceTarget(target);
    this.workspaceTargets.delete(target.cwd);
  }

  private detachWorkspaceFromRepoTarget(target: WorkspaceGitTarget): void {
    if (!target.repoGitRoot) {
      return;
    }
    const repoTarget = this.repoTargets.get(target.repoGitRoot);
    repoTarget?.workspaceKeys.delete(target.cwd);
    if (repoTarget && repoTarget.workspaceKeys.size === 0) {
      this.closeRepoTarget(repoTarget);
      this.repoTargets.delete(target.repoGitRoot);
    } else if (repoTarget?.cwd === target.cwd) {
      repoTarget.cwd = repoTarget.workspaceKeys.values().next().value ?? repoTarget.cwd;
    }
  }

  private removeWorkingTreeWatchListener(cwd: string, listener: () => void): void {
    const target = this.workingTreeWatchTargets.get(cwd);
    if (!target) {
      return;
    }

    target.listeners.delete(listener);
    if (target.listeners.size > 0 || target.workspaceKeys.size > 0) {
      return;
    }

    this.closeWorkingTreeWatchTarget(target);
    this.workingTreeWatchTargets.delete(cwd);
  }

  private removeWorkspaceWorkingTreeLink(
    target: WorkingTreeWatchTarget,
    workspaceKey: string,
  ): void {
    target.workspaceKeys.delete(workspaceKey);
    if (target.workspaceKeys.size > 0 || target.listeners.size > 0) {
      return;
    }
    this.closeWorkingTreeWatchTarget(target);
    if (this.workingTreeWatchTargets.get(target.cwd) === target) {
      this.workingTreeWatchTargets.delete(target.cwd);
    }
  }

  private closeWorkingTreeWatchTargetIfUnused(target: WorkingTreeWatchTarget): void {
    if (
      target.closed ||
      target.workspaceKeys.size > 0 ||
      target.listeners.size > 0 ||
      this.workingTreeWatchTargets.get(target.cwd) !== target
    ) {
      return;
    }
    this.closeWorkingTreeWatchTarget(target);
    this.workingTreeWatchTargets.delete(target.cwd);
  }

  private closeWorkspaceTarget(target: WorkspaceGitTarget): void {
    target.closed = true;
    this.settlePendingInitialFacts({
      target,
      pending: target.pendingInitialFacts,
      outcome: { kind: "skipped" },
    });
    this.cancelWorkspaceRelease(target);
    this.stopWorkspaceObservation(target);
    target.listeners.clear();
    target.forgeListeners.clear();
  }

  private stopFilesystemObservation(target: WorkspaceGitTarget): void {
    this.settlePendingInitialFacts({ target, pending: target.pendingInitialFacts });
    if (target.workingTreeWatchTarget) {
      this.removeWorkspaceWorkingTreeLink(target.workingTreeWatchTarget, target.cwd);
      target.workingTreeWatchTarget = null;
    }
    if (target.debounceTimer) {
      clearTimeout(target.debounceTimer);
      target.debounceTimer = null;
    }
    target.pendingDebounceRequest = null;
    if (target.observationReensureTimer) {
      clearTimeout(target.observationReensureTimer);
      target.observationReensureTimer = null;
    }
    this.detachWorkspaceFromRepoTarget(target);
    target.repoGitRoot = null;
    target.observationSetupComplete = false;
    target.latestGitLoadedAtMs = null;
  }

  private stopWorkspaceObservation(target: WorkspaceGitTarget): void {
    this.stopFilesystemObservation(target);
    this.stopForgePrStatusPollForTarget(target);
  }

  private closeWorkingTreeWatchTarget(target: WorkingTreeWatchTarget): void {
    target.closed = true;
    for (const alias of target.aliases) {
      if (this.workingTreeWatchAliases.get(alias) === target.cwd) {
        this.workingTreeWatchAliases.delete(alias);
      }
    }
    target.aliases.clear();
    if (target.fallbackPollTimer) {
      clearTimeout(target.fallbackPollTimer);
      target.fallbackPollTimer = null;
    }
    target.fallbackPolling = false;
    if (target.recovery.timer) {
      clearTimeout(target.recovery.timer);
      target.recovery.timer = null;
    }
    if (target.ignoreRefreshTimer) {
      clearTimeout(target.ignoreRefreshTimer);
      target.ignoreRefreshTimer = null;
    }
    target.ignoreRefreshDeadlineMs = null;

    if (target.subscription) {
      const subscription = target.subscription;
      target.subscription = null;
      void subscription.unsubscribe().catch((error) => {
        this.logger.warn({ err: error, cwd: target.cwd }, "Failed to stop working tree watcher");
      });
    }
    target.workspaceKeys.clear();
    target.listeners.clear();
  }

  private closeRepoTarget(target: RepoGitTarget): void {
    target.closed = true;
    this.metadataReader.setRepoWatchActive(target.repoGitRoot, false);
    this.metadataReader.invalidateRepo(target.repoGitRoot, "all");
    this.stopRepoFetchSchedule(target);
    if (target.fallbackPollTimer) {
      clearTimeout(target.fallbackPollTimer);
      target.fallbackPollTimer = null;
    }
    target.fallbackPolling = false;
    if (target.recovery.timer) {
      clearTimeout(target.recovery.timer);
      target.recovery.timer = null;
    }
    if (target.subscription) {
      const subscription = target.subscription;
      target.subscription = null;
      void subscription.unsubscribe().catch((error) => {
        this.logger.warn(
          { err: error, repoGitRoot: target.repoGitRoot },
          "Failed to stop repository metadata watcher",
        );
      });
    }
    target.workspaceKeys.clear();
  }
}

function isRepoConfigInvalidationPath(commonRel: string | undefined): boolean {
  if (!commonRel) {
    return false;
  }
  return (
    commonRel === "config" ||
    commonRel === "config.worktree" ||
    commonRel === "HEAD" ||
    /^worktrees\/[^/]+\/config\.worktree$/.test(commonRel)
  );
}

function isRepoRefsInvalidationPath(commonRel: string | undefined): boolean {
  if (!commonRel) {
    return false;
  }
  return (
    commonRel === "packed-refs" ||
    commonRel.startsWith("refs/") ||
    commonRel.startsWith("remotes/") ||
    commonRel.startsWith("branches/")
  );
}

async function loadForgeSnapshot(options: {
  cwd: string;
  forgeService: ForgeService | null;
  deps: Pick<WorkspaceGitServiceDependencies, "getPullRequestStatus">;
  force?: boolean;
  reason?: string;
  facts?: CheckoutSnapshotFacts;
  remoteUrl?: string | null;
  runGitCommand: RunGitCommand;
}): Promise<{
  forge: WorkspaceGitRuntimeSnapshot["forge"];
  checkedAtMs?: number;
  fallbackError?: string;
}> {
  const forgeService = options.forgeService;
  if (!forgeService || isCheckoutPrLookupUnavailable(options.facts)) {
    return { forge: buildForgeUnavailableSnapshot() };
  }
  let remoteUrl: string | null | undefined = options.remoteUrl;
  if (remoteUrl === undefined && options.facts?.isGit) {
    remoteUrl = options.facts.remoteUrl;
  }

  // GitHub's isAuthenticated throws the precise CLI-missing / auth error; GitLab's
  // and Gitea's return false without throwing (the precise kind surfaces from
  // the PR-status lookup below instead), so probing them here can't change the
  // outcome and would just be a wasted CLI spawn on every refresh.
  if (forgeService.authProbeCanThrow) {
    try {
      await forgeService.isAuthenticated({
        cwd: options.cwd,
        ...(remoteUrl !== undefined ? { remoteUrl } : {}),
      });
    } catch (error) {
      if (isForgeAuthError(error)) {
        return { forge: buildForgeSnapshot(forgeAuthStateFromError(error), null, null) };
      }
      return {
        forge: buildForgeSnapshot("error", null, {
          message: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  }

  try {
    const result = await options.deps.getPullRequestStatus(
      options.cwd,
      forgeService,
      {
        force: options.force,
        reason: options.reason,
        ...(remoteUrl !== undefined ? { remoteUrl } : {}),
      },
      { facts: options.facts, runGitCommand: options.runGitCommand },
    );
    return {
      forge: buildForgeSnapshot(result.authState, result.status, null),
      checkedAtMs: result.checkedAtMs,
      fallbackError: result.fallbackError,
    };
  } catch (error) {
    // The auth probe succeeded, so a failure here is a command error, not an
    // auth problem — surface it as an error while keeping features enabled.
    return {
      forge: buildForgeSnapshot("authenticated", null, {
        message: error instanceof Error ? error.message : String(error),
      }),
    };
  }
}

function getWorkspacePrStatusState(
  error: string | null,
  updatedAtMs: number | null,
  authState: ForgeAuthState | null,
): CachedWorkspacePrStatus["state"] {
  if (error) return "error";
  if (updatedAtMs === null) return "pending";
  return authState === "no_remote" ? "unavailable" : "ready";
}

function getWorkspacePrStatusReadError(
  cached: Pick<WorkspaceGitTarget, "prRefreshError" | "publishedForgeStatus" | "folderMissing">,
): string | null {
  if (cached.folderMissing) return "Workspace directory is unavailable.";
  return cached.prRefreshError ?? cached.publishedForgeStatus?.error ?? null;
}

function isWorkspacePrStatusRefreshing(target: WorkspaceGitTarget | undefined): boolean {
  if (!target) return false;
  const { explicitPrRefresh, refreshState } = target;
  return (
    explicitPrRefresh !== null ||
    (refreshState.status === "in-flight" && refreshState.request.includeForge)
  );
}

function getForgeStatusForBranch(
  status: PublishedForgeStatus | null,
  git: WorkspaceGitRuntimeSnapshot["git"],
): PublishedForgeStatus | null {
  if (
    status &&
    status.snapshot.git.currentBranch === git.currentBranch &&
    status.snapshot.git.remoteUrl === git.remoteUrl
  ) {
    return status;
  }
  return null;
}

function getWorkspaceForgeError(forge: WorkspaceGitRuntimeSnapshot["forge"]): string | null {
  if (forge.error) return forge.error.message;
  switch (forge.authState) {
    case "unauthenticated":
      return "Forge authentication is unavailable.";
    case "cli_missing":
      return "The forge CLI is unavailable.";
    case "error":
      return "The forge authentication check failed.";
    default:
      return null;
  }
}

function buildForgeSnapshot(
  authState: ForgeAuthState,
  pullRequest: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"],
  error: WorkspaceGitRuntimeSnapshot["forge"]["error"],
): WorkspaceGitRuntimeSnapshot["forge"] {
  return {
    featuresEnabled: authState === "authenticated",
    authState,
    pullRequest,
    error,
  };
}

function parseWorkspaceGitStashList(
  stdout: string,
  options: { paseoOnly: boolean },
): WorkspaceGitStashEntry[] {
  const entries: WorkspaceGitStashEntry[] = [];
  const lines = stdout.trim().split("\n").filter(Boolean);

  for (const line of lines) {
    const sepIdx = line.indexOf("\0");
    if (sepIdx < 0) {
      continue;
    }

    const refPart = line.slice(0, sepIdx);
    const subject = line.slice(sepIdx + 1);
    const indexMatch = refPart.match(/\{(\d+)\}/);
    if (!indexMatch) {
      continue;
    }

    const index = Number(indexMatch[1]);
    const prefix = "paseo-auto-stash:";
    const prefixIdx = subject.indexOf(prefix);
    const isPaseo = prefixIdx >= 0;
    const branch = isPaseo ? subject.slice(prefixIdx + prefix.length).trim() || null : null;

    if (options.paseoOnly && !isPaseo) {
      continue;
    }

    entries.push({ index, message: subject, branch, isPaseo });
  }

  return entries;
}

function buildNotGitSnapshot(cwd: string): WorkspaceGitRuntimeSnapshot {
  return {
    cwd,
    git: {
      isGit: false,
      repoRoot: null,
      mainRepoRoot: null,
      worktreeRelativeCwd: null,
      currentBranch: null,
      remoteUrl: null,
      isPaseoOwnedWorktree: false,
      isDirty: null,
      baseRef: null,
      defaultBaseRef: null,
      baseRefBranch: null,
      aheadBehind: null,
      upstreamRef: null,
      aheadOfOrigin: null,
      behindOfOrigin: null,
      upstreamState: "none",
      hasRemote: false,
      pullRemote: null,
      pushRemote: null,
      firstPushRemote: null,
      diffStat: null,
    },
    forge: buildForgeUnavailableSnapshot(),
  };
}

function buildForgeUnavailableSnapshot(): WorkspaceGitRuntimeSnapshot["forge"] {
  return buildForgeSnapshot("no_remote", null, null);
}

/**
 * Snapshot for a remote whose host matched no registered forge and no
 * CLI-authenticated host. Deliberate choice: expose the hostname as the open
 * `forge` id with `authState: "unauthenticated"`, because a self-hosted
 * GitLab/Gitea becomes resolvable the moment its CLI is authenticated for
 * that host — so "authenticate" is the actionable next step. The trade-off:
 * a genuinely unsupported host (e.g. Bitbucket) also reads as a login
 * problem; clients that want to distinguish can check the id against the
 * forge registry.
 */
function buildUnresolvedRemoteForgeSnapshot(
  remoteUrl: string | null,
): WorkspaceGitRuntimeSnapshot["forge"] {
  const host = remoteUrl ? parseGitRemoteLocation(remoteUrl)?.host : null;
  if (!host) {
    return buildForgeUnavailableSnapshot();
  }
  return { ...buildForgeSnapshot("unauthenticated", null, null), forge: host };
}

function toLocalWorkspaceGitSnapshot(
  snapshot: WorkspaceGitRuntimeSnapshot,
): WorkspaceGitLocalSnapshot {
  return {
    cwd: snapshot.cwd,
    git: snapshot.git,
    ...(snapshot.forgeWeb ? { forgeWeb: snapshot.forgeWeb } : {}),
  };
}

function buildForgeSnapshotFromStatus(
  status: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"],
  forge: string,
): WorkspaceGitRuntimeSnapshot["forge"] {
  return { ...buildForgeSnapshot("authenticated", status, null), forge };
}

function buildWorkspaceForgePrStatusPollKey({
  forge,
  remoteUrl,
  target,
}: {
  forge: string;
  remoteUrl: string;
  target: WorkspaceForgePrStatusPollTarget;
}): string {
  return JSON.stringify([
    forge,
    remoteUrl,
    target.headRef,
    target.currentBranch ?? null,
    target.headSha ?? null,
    target.headRepositoryOwner ?? null,
  ]);
}

function computeGenericForgeNextInterval(
  status: WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"],
  consecutiveErrors: number,
): number {
  const isPending =
    status?.checksStatus === "pending" ||
    status?.checks?.some((check) => check.status === "pending") === true;
  const baseInterval = isPending
    ? FORGE_PR_STATUS_POLL_FAST_INTERVAL_MS
    : FORGE_PR_STATUS_POLL_SLOW_INTERVAL_MS;
  if (consecutiveErrors <= 1) {
    return baseInterval;
  }
  return Math.min(
    baseInterval * 2 ** (consecutiveErrors - 1),
    FORGE_PR_STATUS_POLL_ERROR_BACKOFF_CAP_MS,
  );
}

function resolveFactsHeadSha(facts: CheckoutSnapshotFacts): string | undefined {
  if (!facts.isGit) {
    return undefined;
  }
  return facts.headSha ?? facts.pullRequestLookupTarget?.headSha ?? undefined;
}

function resolveFactsHasUntracked(facts: CheckoutSnapshotFacts): boolean | undefined {
  return facts.isGit ? facts.worktreeStatus?.hasUntracked : undefined;
}

function normalizeUpstreamShortName(fullRef: string): string {
  if (fullRef.startsWith("refs/remotes/")) {
    return fullRef.slice("refs/remotes/".length);
  }
  if (fullRef.startsWith("refs/heads/")) {
    return fullRef.slice("refs/heads/".length);
  }
  return fullRef;
}

function hasCoverageStructuralChange(
  probe: CheckoutCoverageState,
  latestGit: WorkspaceGitRuntimeSnapshot["git"],
  latestFacts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
): boolean {
  const knownHeadSha = latestFacts.headSha ?? latestGit.headSha ?? null;
  if (probe.headOid !== knownHeadSha) {
    return true;
  }
  if (probe.isUnborn) {
    return latestGit.currentBranch !== null;
  }
  if (probe.isDetached) {
    return latestGit.currentBranch !== null;
  }
  if (probe.branchHead !== latestGit.currentBranch) {
    return true;
  }
  const upstream = latestFacts.upstreamStatus;
  if (upstream.state === "tracked") {
    return (
      probe.upstreamGone ||
      probe.upstreamName !== normalizeUpstreamShortName(upstream.ref) ||
      !probe.upstreamAheadBehind ||
      probe.upstreamAheadBehind.ahead !== upstream.aheadBehind.ahead ||
      probe.upstreamAheadBehind.behind !== upstream.aheadBehind.behind
    );
  }
  if (upstream.state === "gone") {
    return !probe.upstreamGone || probe.upstreamName !== normalizeUpstreamShortName(upstream.ref);
  }
  return probe.upstreamName !== null;
}
