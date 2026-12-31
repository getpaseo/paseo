import {
  resolveBaseRefBranch,
  resolveBaseRefInput,
  resolveBranchComparisonBaseRef,
  resolveCheckoutBase,
  resolveRepositoryDefaultBranch,
  resolveTrackedBaseRef,
  selectComparisonBaseRefInput,
  type BaseBranch,
  type CheckoutBaseBranch,
} from "./worktree-base-ref.js";
import { MAX_RELAY_WEBSOCKET_MESSAGE_BYTES } from "@getpaseo/protocol/websocket-message-limit";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { resolve, dirname, basename, isAbsolute } from "path";
import {
  open as openFile,
  readFile,
  lstat,
  stat as statFile,
  mkdtemp,
  copyFile,
  utimes,
  realpath,
  access,
  rm,
  writeFile,
} from "fs/promises";
import { tmpdir } from "node:os";
import { setImmediate } from "node:timers/promises";
import { TTLCache } from "@isaacs/ttlcache";
import type { CheckoutCommit, CheckoutCommitFile } from "@getpaseo/protocol/messages";
import { parseGitHubRemoteIdentity, parseGitRemoteLocation } from "@getpaseo/protocol/git-remote";
import { maxSecuredPlaintextByteLength } from "@getpaseo/relay";
import type { Logger } from "pino";
import type { ParsedDiffFile } from "../server/utils/diff-highlighter.js";
import {
  highlightDiffWithFileContent,
  parseAndHighlightDiff,
  parseDiff,
} from "../server/utils/diff-highlighter.js";
import { parseGitHubRepoFromRemote } from "../server/workspace-git-metadata.js";
import { createGitHubService } from "../services/github-service.js";
import type {
  ApprovedPullRequestTarget,
  ForgeAuthState,
  ForgeReadOptions,
  ForgeService,
  ForgeSpecificStatusFacts,
  PullRequestCheck as ForgePullRequestCheck,
  PullRequestMergeable,
} from "../services/forge-service.js";
import {
  ForgeAuthenticationError,
  ForgeCliMissingError,
  ForgeCommandError,
} from "../services/forge-cli-command.js";
import {
  createGitMetadataReader,
  hasGitConfigFileEnvOverride,
  hasLegacyGitRemotesDir,
  parseObjectId,
  readGitConfigSnapshot,
  readRebaseHeadBranch,
  readValidatedRefOid,
  type GitConfigSnapshot,
  type GitMetadataReader,
  type RepoRefsSnapshot,
  type ResolvedHeadState,
  type ValidatedGitDirs,
} from "../git-metadata/index.js";
import type { CheckoutReadSession } from "./checkout-read-session.js";
import {
  areEquivalentPaths,
  getRealpathAwareRelativePathAsync,
  isRealpathInsideRootAsync,
  normalizePathForComparison,
} from "./path.js";
import {
  withManagedGitDiscoveryCeiling,
  resolveManagedWorkspaceScopeAsync,
} from "./managed-workspace.js";
import { parseGitRevParsePath, resolveGitRevParsePath } from "./git-rev-parse-path.js";
import {
  type GitStatusPorcelainV2,
  type GitWorktreeDirtyState,
  readGitStatusPorcelainV2,
  readGitWorktreeDirtyState,
} from "./git-status-v2.js";
import {
  GitCommandError,
  runGitCommand,
  runGitWithLiteralPaths,
  type RunGitCommand,
} from "./run-git-command.js";
import { formatGitOutput, joinGitOutput } from "./git-command-output.js";
import { isGitVersionAtLeast, readGitVersion } from "./git-version.js";
import { runGitRepositoryOperation } from "./git-repository-queue.js";
import { readGitFileContents, readGitFileContentAtRef } from "./git-file-contents.js";
import {
  isPaseoOwnedWorktreeCwd,
  readWorktreeRegistration,
  resolvePaseoWorktreesBaseRoot,
} from "./worktree.js";
import {
  branchNameFromRef,
  findPaseoWorktreeRootForCwd,
  hasPaseoWorktreeMetadata,
  getPaseoWorktreeChangeRequestHintForBranch,
  type PaseoWorktreeMetadata,
  readPaseoWorktreeMetadata,
  rebindPaseoWorktreeChangeRequestHint,
  setPaseoWorktreeBaseRef,
  isMainCheckoutRoot,
} from "./worktree-metadata.js";
const READ_ONLY_GIT_ENV = {
  GIT_OPTIONAL_LOCKS: "0",
  LC_ALL: "C",
} as const;

/**
 * Why a git mutation is forcing a workspace snapshot refresh. Shared between the
 * Session shell (which owns the refresh primitive) and the checkout subsystem
 * (which triggers most of these reasons after a write).
 */
export type GitMutationRefreshReason =
  | "commit-changes"
  | "fetch"
  | "sync"
  | "pull"
  | "push"
  | "merge-to-base"
  | "merge-from-base"
  | "merge-pr"
  | "enable-pr-auto-merge"
  | "disable-pr-auto-merge"
  | "create-pr"
  | "switch-branch"
  | "rename-branch"
  | "create-branch"
  | "stash-push"
  | "stash-pop"
  | "discard-changes"
  | "create-worktree";

const DISCARD_CHANGES_TIMEOUT_MS = 120_000;
// How long an operation someone started may take. That can be minutes: a slow remote, a commit
// hook, or a person approving a credential prompt. The client waits just as long.
const USER_OPERATION_TIMEOUT_MS = 300_000;
const DEFAULT_PULL_REQUEST_STATUS_CACHE_TTL_MS = 30_000;
const PULL_REQUEST_STATUS_CACHE_MAX = 1_000;
const DEFAULT_SHORTSTAT_CACHE_TTL_MS = 15_000;
const SHORTSTAT_CACHE_MAX = 1_000;

let pullRequestStatusCacheTtlMs = DEFAULT_PULL_REQUEST_STATUS_CACHE_TTL_MS;
let pullRequestStatusCache = createPullRequestStatusCache(pullRequestStatusCacheTtlMs);
const pullRequestStatusInFlight = new Map<string, Promise<PullRequestStatusResult>>();
const lastSuccessfulPullRequestStatus = new Map<string, PullRequestStatusResult>();
let shortstatCacheTtlMs = DEFAULT_SHORTSTAT_CACHE_TTL_MS;
let shortstatCache = createShortstatCache(shortstatCacheTtlMs);
const shortstatInFlight = new Map<string, Promise<CachedShortstatEntry>>();

export interface KnownMergeBase {
  readonly mergeBaseOid: string;
  readonly headOid: string | null;
  readonly comparisonRef: string;
  readonly comparisonBaseOid: string | null;
}

interface CheckoutReadCacheOptions {
  force?: boolean;
  reason?: string;
  /**
   * When known from a fresh `git status --porcelain=v2` read for the same refresh,
   * `false` lets `getCheckoutShortstat` skip `git ls-files --others`.
   */
  hasUntracked?: boolean | Promise<boolean | undefined>;
  /**
   * When known from a fresh `git status --porcelain=v2` read for the same refresh,
   * `false` combined with `mergeBase === headOid` lets `getCheckoutShortstat` skip
   * `git diff --shortstat` and `git ls-files --others` (`null` shortstat).
   */
  isDirty?: boolean | Promise<boolean | undefined>;
  /** Origin remote URL already resolved for this checkout, forwarded to forge reads. */
  remoteUrl?: string | null;
}

interface PullRequestStatusLookupTarget {
  headRef: string;
  headSha?: string;
  headRepositoryOwner?: string;
}

interface PullRequestLookupTargetBranchConfig {
  currentBranch: string;
  branchRemoteName: string | null;
  branchMergeRef: string | null;
  branchRemoteUrl: string | null;
  originRemoteUrl: string | null;
  resolvedBaseRef: string | null;
}

interface PullRequestLookupTargetPushConfig {
  currentBranch: string;
  pushRemoteName: string | null;
  pushRefspec: string | null;
  pushRemoteUrl: string | null;
  originRemoteUrl: string | null;
  resolvedBaseRef: string | null;
}

function getErrorStderr(error: Error): string {
  return "stderr" in error && typeof error.stderr === "string" ? error.stderr : "";
}

function getErrorStdout(error: Error): string {
  return "stdout" in error && typeof error.stdout === "string" ? error.stdout : "";
}

function throwBranchNotFound(branch: string | undefined): never {
  throw new Error(`Branch not found: ${branch ?? "unknown"}`);
}

function createPullRequestStatusCache(ttlMs: number) {
  return new TTLCache<string, PullRequestStatusResult>({
    ttl: ttlMs,
    max: PULL_REQUEST_STATUS_CACHE_MAX,
    checkAgeOnGet: true,
  });
}

interface CachedShortstatEntry {
  shortstat: CheckoutShortstat | null;
  mergeBase: KnownMergeBase | null;
}

function createShortstatCache(ttlMs: number) {
  return new TTLCache<string, CachedShortstatEntry>({
    ttl: ttlMs,
    max: SHORTSTAT_CACHE_MAX,
    checkAgeOnGet: true,
  });
}

function getPullRequestStatusCacheKey(
  cwd: string,
  currentBranch: string | null,
  headSha: string | null,
): string {
  return `${resolve(cwd)}\u0000${currentBranch ?? ""}\u0000${headSha ?? ""}`;
}

function rememberPullRequestStatus(cacheKey: string, status: PullRequestStatusResult): void {
  lastSuccessfulPullRequestStatus.set(cacheKey, status);
  if (lastSuccessfulPullRequestStatus.size <= PULL_REQUEST_STATUS_CACHE_MAX) {
    return;
  }
  const oldest = lastSuccessfulPullRequestStatus.keys().next();
  if (!oldest.done) {
    lastSuccessfulPullRequestStatus.delete(oldest.value);
  }
}

function getShortstatCacheKey(cwd: string): string {
  return resolve(cwd);
}

export function __resetPullRequestStatusCacheForTests(): void {
  pullRequestStatusCache.clear();
  pullRequestStatusCache.cancelTimer();
  pullRequestStatusCacheTtlMs = DEFAULT_PULL_REQUEST_STATUS_CACHE_TTL_MS;
  pullRequestStatusCache = createPullRequestStatusCache(pullRequestStatusCacheTtlMs);
  pullRequestStatusInFlight.clear();
  lastSuccessfulPullRequestStatus.clear();
}

export function __setPullRequestStatusCacheTtlForTests(ttlMs: number): void {
  pullRequestStatusCache.clear();
  pullRequestStatusCache.cancelTimer();
  pullRequestStatusCacheTtlMs = ttlMs;
  pullRequestStatusCache = createPullRequestStatusCache(ttlMs);
  pullRequestStatusInFlight.clear();
  lastSuccessfulPullRequestStatus.clear();
}

export function __resetCheckoutShortstatCacheForTests(): void {
  shortstatCache.clear();
  shortstatCache.cancelTimer();
  shortstatCacheTtlMs = DEFAULT_SHORTSTAT_CACHE_TTL_MS;
  shortstatCache = createShortstatCache(shortstatCacheTtlMs);
  shortstatInFlight.clear();
}

export function __setCheckoutShortstatCacheTtlForTests(ttlMs: number): void {
  shortstatCache.clear();
  shortstatCache.cancelTimer();
  shortstatCacheTtlMs = ttlMs;
  shortstatCache = createShortstatCache(ttlMs);
  shortstatInFlight.clear();
}

interface CheckoutFileChange {
  path: string;
  oldPath?: string;
  status: string;
  isNew: boolean;
  isDeleted: boolean;
  isUntracked?: boolean;
}

interface CheckoutDiffRefs {
  indexEnv?: { GIT_INDEX_FILE: string };
  baseRef: string;
  targetRef?: string;
  includeUntracked: boolean;
}

function getCheckoutDiffRefArgs(refs: CheckoutDiffRefs): string[] {
  return [refs.baseRef, ...(refs.targetRef ? [refs.targetRef] : [])];
}

function normalizeBranchSuggestionName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  let normalized = trimmed;
  if (normalized.startsWith("refs/heads/")) {
    normalized = normalized.slice("refs/heads/".length);
  } else if (normalized.startsWith("refs/remotes/")) {
    normalized = normalized.slice("refs/remotes/".length);
  }

  if (normalized.startsWith("origin/")) {
    normalized = normalized.slice("origin/".length);
  }

  if (!normalized || normalized === "HEAD" || normalized === "origin") {
    return null;
  }

  return normalized;
}

interface GitRef {
  name: string;
  committerDate: number;
  oid: string;
}

export interface BranchSuggestion {
  name: string;
  committerDate: number;
  hasLocal: boolean;
  hasRemote: boolean;
  localAhead?: number;
  localBehind?: number;
}

async function listGitRefs(cwd: string, refPrefix: string): Promise<GitRef[]> {
  const { stdout } = await runGitCommand(
    [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname)%09%(committerdate:unix)%09%(objectname)",
      refPrefix,
    ],
    { cwd, envOverlay: READ_ONLY_GIT_ENV },
  );
  return stdout
    .split("\n")
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return null;
      const [name, dateStr, oid] = trimmed.split("\t");
      if (!name || !oid) return null;
      return { name, committerDate: Number(dateStr) || 0, oid };
    })
    .filter((ref): ref is GitRef => ref !== null);
}

interface BranchSuggestionMeta {
  committerDate: number;
  hasLocal: boolean;
  hasRemote: boolean;
  localOid?: string;
  remoteOid?: string;
}

function sortBranchSuggestions(
  branchNames: string[],
  branchMeta: Map<string, BranchSuggestionMeta>,
  query: string,
): string[] {
  const normalizedQuery = query.trim().toLowerCase();
  const hasQuery = normalizedQuery.length > 0;
  return branchNames.sort((a, b) => {
    if (hasQuery) {
      const aPrefix = a.toLowerCase().startsWith(normalizedQuery);
      const bPrefix = b.toLowerCase().startsWith(normalizedQuery);
      if (aPrefix !== bPrefix) {
        return aPrefix ? -1 : 1;
      }
    }

    const aMeta = branchMeta.get(a);
    const bMeta = branchMeta.get(b);
    const aDate = aMeta?.committerDate ?? 0;
    const bDate = bMeta?.committerDate ?? 0;
    if (aDate !== bDate) {
      return bDate - aDate;
    }

    return a.localeCompare(b);
  });
}

export async function listBranchSuggestions(
  cwd: string,
  options: { query?: string; limit?: number; refMode?: "exact" } = {},
): Promise<BranchSuggestion[]> {
  await requireGitRepo(cwd);

  const requestedLimit = options.limit ?? 50;
  const limit = Math.max(1, Math.min(200, requestedLimit));
  const rawQuery = options.query?.trim().toLowerCase() ?? "";
  const query = normalizeBranchSuggestionName(rawQuery) ?? rawQuery;

  if (options.refMode === "exact") {
    const refs = await listGitRefs(cwd, "refs");
    const branches = refs.filter((ref) => {
      const isBranch = ref.name.startsWith("refs/heads/") || ref.name.startsWith("refs/remotes/");
      return isBranch && !ref.name.endsWith("/HEAD") && ref.name.toLowerCase().includes(rawQuery);
    });
    branches.sort((a, b) => b.committerDate - a.committerDate || a.name.localeCompare(b.name));
    return branches.slice(0, limit).map((ref) => ({
      name: ref.name,
      committerDate: ref.committerDate,
      hasLocal: ref.name.startsWith("refs/heads/"),
      hasRemote: ref.name.startsWith("refs/remotes/"),
    }));
  }

  const [localRefs, remoteRefs] = await Promise.all([
    listGitRefs(cwd, "refs/heads"),
    listGitRefs(cwd, "refs/remotes/origin"),
  ]);

  const branchMeta = new Map<string, BranchSuggestionMeta>();

  for (const ref of localRefs) {
    const normalized = normalizeBranchSuggestionName(ref.name);
    if (!normalized) continue;
    const existing = branchMeta.get(normalized);
    branchMeta.set(normalized, {
      hasLocal: true,
      hasRemote: existing?.hasRemote ?? false,
      localOid: ref.oid,
      ...(existing?.remoteOid ? { remoteOid: existing.remoteOid } : {}),
      committerDate: Math.max(ref.committerDate, existing?.committerDate ?? 0),
    });
  }

  for (const ref of remoteRefs) {
    const normalized = normalizeBranchSuggestionName(ref.name);
    if (!normalized) continue;
    const existing = branchMeta.get(normalized);
    if (!existing) {
      branchMeta.set(normalized, {
        hasLocal: false,
        hasRemote: true,
        remoteOid: ref.oid,
        committerDate: ref.committerDate,
      });
    } else {
      branchMeta.set(normalized, {
        ...existing,
        hasRemote: true,
        remoteOid: ref.oid,
        committerDate: Math.max(ref.committerDate, existing.committerDate),
      });
    }
  }

  const filteredNames = Array.from(branchMeta.keys()).filter((name) =>
    query ? name.toLowerCase().includes(query) : true,
  );
  if (filteredNames.length === 0) {
    return [];
  }

  const ordered = sortBranchSuggestions(filteredNames, branchMeta, query);
  return Promise.all(
    ordered.slice(0, limit).map(async (name): Promise<BranchSuggestion> => {
      const meta = branchMeta.get(name);
      const suggestion: BranchSuggestion = {
        name,
        committerDate: meta?.committerDate ?? 0,
        hasLocal: meta?.hasLocal ?? false,
        hasRemote: meta?.hasRemote ?? false,
      };
      if (!suggestion.hasLocal || !suggestion.hasRemote) {
        return suggestion;
      }
      if (meta?.localOid && meta.localOid === meta.remoteOid) {
        suggestion.localAhead = 0;
        suggestion.localBehind = 0;
        return suggestion;
      }

      try {
        const { stdout } = await runGitCommand(
          [
            "rev-list",
            "--left-right",
            "--count",
            `refs/heads/${name}...refs/remotes/origin/${name}`,
          ],
          { cwd, envOverlay: READ_ONLY_GIT_ENV },
        );
        const [localAhead, localBehind] = stdout.trim().split(/\s+/).map(Number);
        if (Number.isFinite(localAhead) && Number.isFinite(localBehind)) {
          suggestion.localAhead = localAhead;
          suggestion.localBehind = localBehind;
        }
      } catch {
        // A ref may disappear between listing and comparison. Keep the branch
        // available without divergence metadata and let creation re-resolve it.
      }
      return suggestion;
    }),
  );
}

export interface LocalBranchCheckoutResolution {
  kind: "local";
  name: string;
}

export interface RemoteOnlyBranchCheckoutResolution {
  kind: "remote-only";
  name: string;
  remoteRef: string;
}

export interface NotFoundBranchCheckoutResolution {
  kind: "not-found";
}

export type BranchCheckoutResolution =
  | LocalBranchCheckoutResolution
  | RemoteOnlyBranchCheckoutResolution
  | NotFoundBranchCheckoutResolution;

export async function isValidGitBranchName(cwd: string, branchName: string): Promise<boolean> {
  // --branch can expand previous-checkout shorthand. Only accept literal names.
  if (branchName.includes("@{") || branchName.includes("\0")) return false;
  const result = await runGitCommand(["check-ref-format", "--branch", branchName], {
    cwd,
    timeout: 30_000,
    acceptExitCodes: [0, 1, 128],
  });
  return result.exitCode === 0;
}

export async function assertCheckoutBranchName(
  cwd: string,
  name: string,
  label = "branch",
): Promise<void> {
  if (name === "@" || !(await isValidGitBranchName(cwd, name))) {
    throw new Error(`Invalid ${label}: ${name}`);
  }
}

export async function resolveBranchCheckout(
  cwd: string,
  name: string,
): Promise<BranchCheckoutResolution> {
  await assertCheckoutBranchName(cwd, name);
  await requireGitRepo(cwd);

  const normalized = normalizeBranchSuggestionName(name);
  if (!normalized) {
    return { kind: "not-found" };
  }

  if (normalized !== name) await assertCheckoutBranchName(cwd, normalized);

  const localRef = `refs/heads/${normalized}`;
  const localResult = await runGitCommand(["rev-parse", "--verify", "--quiet", localRef], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    acceptExitCodes: [0, 1],
  });
  const hasLocal = localResult.exitCode === 0;
  if (hasLocal) {
    return { kind: "local", name: normalized };
  }

  const remoteRef = `origin/${normalized}`;
  const remoteRefPath = `refs/remotes/${remoteRef}`;
  const remoteResult = await runGitCommand(["rev-parse", "--verify", "--quiet", remoteRefPath], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    acceptExitCodes: [0, 1],
  });
  const hasRemote = remoteResult.exitCode === 0;
  if (hasRemote) {
    return { kind: "remote-only", name: normalized, remoteRef };
  }

  return { kind: "not-found" };
}

export type BranchCheckoutSource = "local" | "remote";

export interface CheckoutExistingBranchResult {
  source: BranchCheckoutSource;
}

export interface CheckoutResolvedBranchInput {
  cwd: string;
  resolution: BranchCheckoutResolution;
  requestedBranch?: string;
  context?: CheckoutContext;
}

export function checkoutResolvedBranch(
  input: CheckoutResolvedBranchInput,
): Promise<CheckoutExistingBranchResult> {
  return runGitRepositoryOperation(input.cwd, () => checkoutResolvedBranchUnqueued(input));
}

async function checkoutResolvedBranchUnqueued(
  input: CheckoutResolvedBranchInput,
): Promise<CheckoutExistingBranchResult> {
  const { cwd, resolution, context } = input;
  const runGit = getRunGitCommand(context);

  switch (resolution.kind) {
    case "local": {
      const { stdout } = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd });
      const current = stdout.trim();
      if (current === resolution.name) {
        return { source: "local" };
      }

      await runGit(["checkout", resolution.name], { cwd });
      return { source: "local" };
    }
    case "remote-only":
      await runGit(["checkout", "-b", resolution.name, "--track", resolution.remoteRef], {
        cwd,
      });
      return { source: "remote" };
    default:
      return throwBranchNotFound(input.requestedBranch);
  }
}

async function listCheckoutFileChanges(
  cwd: string,
  refs: CheckoutDiffRefs,
  ignoreWhitespace = false,
): Promise<CheckoutFileChange[]> {
  const changes: CheckoutFileChange[] = [];

  const { stdout: nameStatusOut } = await runGitCommand(
    buildGitDiffArgs({
      ignoreWhitespace,
      extra: ["-z", "--name-status", ...getCheckoutDiffRefArgs(refs)],
    }),
    { cwd, envOverlay: { ...READ_ONLY_GIT_ENV, ...refs.indexEnv } },
  );
  const nameStatusFields = nameStatusOut.split("\0");
  for (let index = 0; index < nameStatusFields.length; ) {
    const rawStatus = nameStatusFields[index++];
    if (!rawStatus) continue;

    if (rawStatus.startsWith("R") || rawStatus.startsWith("C")) {
      const oldPath = nameStatusFields[index++];
      const newPath = nameStatusFields[index++];
      if (newPath) {
        changes.push({
          path: newPath,
          ...(oldPath ? { oldPath } : {}),
          status: rawStatus,
          isNew: false,
          isDeleted: false,
        });
      }
      continue;
    }

    const path = nameStatusFields[index++];
    if (!path) continue;
    const code = rawStatus[0];
    changes.push({
      path,
      status: rawStatus,
      isNew: code === "A",
      isDeleted: code === "D",
    });
  }

  if (refs.includeUntracked) {
    const { stdout: untrackedOut } = await runGitCommand(
      ["ls-files", "-z", "--others", "--exclude-standard"],
      {
        cwd,
        envOverlay: { ...READ_ONLY_GIT_ENV, ...refs.indexEnv },
      },
    );
    for (const file of untrackedOut.split("\0").filter(Boolean)) {
      changes.push({
        path: file,
        status: "U",
        isNew: true,
        isDeleted: false,
        isUntracked: true,
      });
    }
  }

  // Deduplicate by path (prefer tracked status over untracked marker if both appear).
  const byPath = new Map<string, CheckoutFileChange>();
  for (const change of changes) {
    const existing = byPath.get(change.path);
    if (!existing) {
      byPath.set(change.path, change);
      continue;
    }
    if (existing.isUntracked && !change.isUntracked) {
      byPath.set(change.path, change);
    }
  }
  return Array.from(byPath.values());
}

async function tryResolveMergeBase(cwd: string, baseRef: string): Promise<string | null> {
  try {
    const { stdout } = await runGitCommand(["merge-base", baseRef, "HEAD"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

type FileStat = { additions: number; deletions: number; isBinary: boolean } | null;

// Parsed patches need a stable wire format regardless of terminal presentation settings.
// Both `--no-ext-diff` and `--no-textconv` also keep repository config from launching commands.
export function buildGitPatchArgs(command: "diff" | "show", extra: string[]): string[] {
  return [
    "-c",
    "diff.suppressBlankEmpty=false",
    command,
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    ...extra,
  ];
}

function buildGitDiffArgs(args: { ignoreWhitespace?: boolean; extra: string[] }): string[] {
  return buildGitPatchArgs("diff", [...(args.ignoreWhitespace ? ["-w"] : []), ...args.extra]);
}

const TRACKED_DIFF_NUMSTAT_MAX_BYTES = 2 * 1024 * 1024; // 2MB
const TRACKED_DIFF_BATCH_SIZE = 64;
const EMPTY_TREE_OBJECT_ID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

function isUnbornHeadDiffError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("--name-status HEAD") &&
    error.message.includes("ambiguous argument 'HEAD'")
  );
}

// With -z, a rename has an empty path in the counts field followed by the old
// and new paths as separate NUL fields. Every other path is stored verbatim.
function readNumstatEntry(
  field: string,
  fields: Iterator<string, undefined>,
): { path: string; stat: FileStat } | null {
  const parts = field.split("\t");
  if (parts.length < 3) return null;
  let path = parts.slice(2).join("\t");
  if (!path) {
    fields.next();
    path = fields.next().value ?? "";
    if (!path) return null;
  }
  if (parts[0] === "-" || parts[1] === "-") {
    return { path, stat: { additions: 0, deletions: 0, isBinary: true } };
  }
  const additions = Number.parseInt(parts[0], 10);
  const deletions = Number.parseInt(parts[1], 10);
  const stat =
    Number.isNaN(additions) || Number.isNaN(deletions)
      ? null
      : { additions, deletions, isBinary: false };
  return { path, stat };
}

async function getTrackedNumstatByPath(
  cwd: string,
  refs: CheckoutDiffRefs,
  ignoreWhitespace = false,
): Promise<Map<string, FileStat>> {
  const result = await runGitCommand(
    buildGitDiffArgs({
      ignoreWhitespace,
      extra: ["-z", "--numstat", ...getCheckoutDiffRefArgs(refs)],
    }),
    {
      cwd,
      envOverlay: { ...READ_ONLY_GIT_ENV, ...refs.indexEnv },
      maxOutputBytes: TRACKED_DIFF_NUMSTAT_MAX_BYTES,
      acceptExitCodes: [0],
    },
  );

  const stats = new Map<string, FileStat>();
  const fields = result.stdout.split("\0").values();
  for (const field of fields) {
    const entry = readNumstatEntry(field, fields);
    if (entry) stats.set(entry.path, entry.stat);
  }

  return stats;
}

async function getTrackedDiffTextForPath(input: {
  cwd: string;
  refsForDiff: CheckoutDiffRefs;
  path: string;
  oldPath?: string;
  ignoreWhitespace: boolean;
}): Promise<{ path: string; text: string; truncated: boolean }> {
  const paths = input.oldPath ? [input.oldPath, input.path] : [input.path];
  const result = await runGitWithLiteralPaths(
    buildGitDiffArgs({
      ignoreWhitespace: input.ignoreWhitespace,
      extra: [
        ...(input.oldPath ? ["--diff-filter=RC"] : []),
        ...getCheckoutDiffRefArgs(input.refsForDiff),
      ],
    }),
    paths,
    {
      cwd: input.cwd,
      envOverlay: { ...READ_ONLY_GIT_ENV, ...input.refsForDiff.indexEnv },
      maxOutputBytes: PER_FILE_DIFF_MAX_BYTES,
    },
  );

  // A source path can participate in another rename/copy in the same request.
  // Return only the requested destination; the filter keeps source edits out of its budget.
  let text = result.stdout;
  if (input.oldPath && !result.truncated) {
    text = result.stdout
      .split(/(?=^diff --git )/m)
      .filter((section) => {
        const hunkStart = section.indexOf("\n@@ ");
        const header = hunkStart < 0 ? section : section.slice(0, hunkStart);
        return parseDiff(header)[0]?.path === input.path;
      })
      .join("");
  }
  return {
    path: input.path,
    text,
    truncated: result.truncated,
  };
}

async function getTrackedDiffTexts(input: {
  cwd: string;
  refsForDiff: CheckoutDiffRefs;
  paths: string[];
  ignoreWhitespace: boolean;
}): Promise<Array<{ path: string; text: string; truncated: boolean }>> {
  if (input.paths.length === 0) return [];
  if (input.paths.length === 1)
    return [await getTrackedDiffTextForPath({ ...input, path: input.paths[0] })];
  const result = await runGitWithLiteralPaths(
    buildGitDiffArgs({
      ignoreWhitespace: input.ignoreWhitespace,
      extra: getCheckoutDiffRefArgs(input.refsForDiff),
    }),
    input.paths,
    {
      cwd: input.cwd,
      envOverlay: { ...READ_ONLY_GIT_ENV, ...input.refsForDiff.indexEnv },
      maxOutputBytes: 8 * PER_FILE_DIFF_MAX_BYTES,
    },
  );
  const files = new Map<string, { path: string; text: string; truncated: boolean }>();
  if (!result.truncated) {
    for (const text of result.stdout.split(/(?=^diff --git )/m).filter(Boolean)) {
      // Only identify the file here. Oversized bodies must not reach the parser.
      const hunkStart = text.indexOf("\n@@ ");
      const file = parseDiff(hunkStart < 0 ? text : text.slice(0, hunkStart))[0];
      if (!file || !input.paths.includes(file.path)) break;
      files.set(file.path, {
        path: file.path,
        text,
        truncated: Buffer.byteLength(text) > PER_FILE_DIFF_MAX_BYTES,
      });
    }
    // Empty patches are valid when whitespace is ignored. Every emitted section
    // must be accounted for before accepting a combined command.
    if (
      [...files.values()].reduce((length, file) => length + file.text.length, 0) ===
      result.stdout.length
    ) {
      return input.paths.map((path) => files.get(path) ?? { path, text: "", truncated: false });
    }
  }
  // Bound oversized output without letting one large file hide its neighbors.
  const middle = Math.ceil(input.paths.length / 2);
  return [
    ...(await getTrackedDiffTexts({ ...input, paths: input.paths.slice(0, middle) })),
    ...(await getTrackedDiffTexts({ ...input, paths: input.paths.slice(middle) })),
  ];
}

export class NotGitRepoError extends Error {
  readonly cwd: string;
  readonly code = "NOT_GIT_REPO";

  constructor(cwd: string) {
    super(`Not a git repository: ${cwd}`);
    this.name = "NotGitRepoError";
    this.cwd = cwd;
  }
}

interface MergeConflictErrorOptions {
  baseRef: string;
  currentBranch: string;
  conflictFiles: string[];
  cause?: unknown;
}

/** Conflicts stopped an operation. The message says which one and is written for the user. */
export class CheckoutConflictError extends Error {
  override name = "CheckoutConflictError";
}

/** A fetch someone asked for did not reach every remote it needed. */
export class RemoteFetchError extends Error {
  override readonly name = "RemoteFetchError";
}

export class MergeConflictError extends CheckoutConflictError {
  readonly baseRef: string;
  readonly currentBranch: string;
  readonly conflictFiles: string[];

  constructor(options: MergeConflictErrorOptions) {
    super(`Merge conflict while merging ${options.currentBranch} into ${options.baseRef}`, {
      cause: options.cause,
    });
    this.name = "MergeConflictError";
    this.baseRef = options.baseRef;
    this.currentBranch = options.currentBranch;
    this.conflictFiles = options.conflictFiles;
  }
}

export class MergeFromBaseConflictError extends CheckoutConflictError {
  readonly baseRef: string;
  readonly currentBranch: string;
  readonly conflictFiles: string[];

  constructor(options: MergeConflictErrorOptions) {
    super(
      `Merge conflict while merging ${options.baseRef} into ${options.currentBranch}. Please merge manually.`,
      { cause: options.cause },
    );
    this.name = "MergeFromBaseConflictError";
    this.baseRef = options.baseRef;
    this.currentBranch = options.currentBranch;
    this.conflictFiles = options.conflictFiles;
  }
}

export interface AheadBehind {
  ahead: number;
  behind: number;
}

export interface CheckoutStatus {
  isGit: false;
}

export interface CheckoutStatusGitNonPaseo {
  isGit: true;
  repoRoot: string;
  mainRepoRoot: string | null;
  currentBranch: string | null;
  isDirty: boolean;
  // Absent when the working tree was not read.
  conflictedCount?: number;
  baseRef: string | null;
  baseRefExact?: string | null;
  comparisonBaseRef?: string | null;
  // What a worktree created from this repository starts from when no base is named.
  defaultBaseRef: string | null;
  baseRefBranch: CheckoutBaseBranch | null;
  aheadBehind: AheadBehind | null;
  // Remote-tracking ref for currentBranch, e.g. "refs/remotes/origin/main". Null when the
  // branch has no upstream or git could not resolve it. aheadOfOrigin/behindOfOrigin are
  // measured against exactly this ref.
  upstreamRef: string | null;
  aheadOfOrigin: number | null;
  behindOfOrigin: number | null;
  upstreamState: UpstreamState;
  // Whether origin is configured. Pull and Push do not need it; see pullRemote and pushRemote.
  hasRemote: boolean;
  // The remote Pull fetches currentBranch from, as git names it: the remote of the branch's
  // configured upstream, or "." when the upstream is a local branch. Null without an upstream.
  pullRemote: string | null;
  // The remote Push sends currentBranch to, resolved as pushCurrentBranch resolves it. Null when
  // Push has nowhere to send the branch.
  pushRemote: string | null;
  firstPushRemote: string | null;
  worktreeRelativeCwd: string | null;
  remoteUrl: string | null;
  isPaseoOwnedWorktree: false;
}

export interface CheckoutStatusGitPaseo {
  isGit: true;
  repoRoot: string;
  mainRepoRoot: string;
  currentBranch: string | null;
  isDirty: boolean;
  // Absent when the working tree was not read.
  conflictedCount?: number;
  baseRef: string;
  baseRefExact?: string | null;
  comparisonBaseRef?: string | null;
  defaultBaseRef: string | null;
  baseRefBranch: CheckoutBaseBranch | null;
  aheadBehind: AheadBehind | null;
  upstreamRef: string | null;
  aheadOfOrigin: number | null;
  behindOfOrigin: number | null;
  upstreamState: UpstreamState;
  hasRemote: boolean;
  pullRemote: string | null;
  pushRemote: string | null;
  firstPushRemote: string | null;
  worktreeRelativeCwd: string | null;
  remoteUrl: string | null;
  isPaseoOwnedWorktree: true;
}

export type CheckoutStatusGit = CheckoutStatusGitNonPaseo | CheckoutStatusGitPaseo;

export type CheckoutStatusResult = CheckoutStatus | CheckoutStatusGit;

export type CheckoutDiffResult =
  | { diff: string; structured?: ParsedDiffFile[]; diffTooLarge?: false }
  | { diff: ""; structured: []; diffTooLarge: true };

export interface CheckoutDiffCompare {
  mode: "uncommitted" | "base" | "all";
  baseRef?: string;
  ignoreWhitespace?: boolean;
  includeStructured?: boolean;
}

export interface MergeToBaseOptions {
  baseRef?: string;
  mode?: "merge" | "squash";
  commitMessage?: string;
}

export interface MergeFromBaseOptions {
  baseRef?: string;
  requireCleanTarget?: boolean;
}

export interface CheckoutContext {
  paseoHome?: string;
  worktreesRoot?: string;
  logger?: Pick<Logger, "trace" | "warn">;
  facts?: CheckoutSnapshotFacts | null;
  readSession?: CheckoutReadSession;
  runGitCommand?: RunGitCommand;
  /**
   * When provided on structure-only refreshes, `collectCheckoutSnapshotFacts` and
   * `getCheckoutStatus` skip scanning the working tree (`git status`) and report this
   * caller-preserved dirty state rather than fabricating `false`.
   */
  preservedWorktreeDirty?: boolean;
  /** Consolidated `git config --list -z` snapshot shared across lookups of one refresh. */
  gitConfigSnapshot?: GitConfigSnapshot | null;
  /** Shared instance-scoped Git metadata reader (validated topology cache + direct FS HEAD reads). */
  metadataReader?: GitMetadataReader;
  /** Self-verifying merge-base resolved for `(headOid, comparisonRef, comparisonBaseOid)`. */
  knownMergeBase?: KnownMergeBase | null;
  /** Notifies callers of the merge-base resolved during shortstat or ref-derived calculation. */
  onMergeBaseResolved?: (resolved: KnownMergeBase | null) => void;
  /** Notifies callers of the refreshed comparison-base OID when a ref-derived refresh re-reads it. */
  onComparisonBaseOidResolved?: (comparisonBaseOid: string | null) => void;
  // `git config --get` results shared by the lookups of one snapshot, keyed by config key.
  // Several lookups read the same keys; this keeps each to one process.
  gitConfigReads?: Map<string, Promise<string | null>>;
}

export type CheckoutSnapshotFacts =
  | {
      isGit: false;
    }
  | {
      isGit: true;
      worktreeRoot: string;
      currentBranch: string | null;
      headSha?: string | null;
      /** Commit OID of `refs/heads/<currentBranch>` from `for-each-ref` (distinct from detached rebase `HEAD`). */
      currentBranchHeadOid?: string | null;
      remoteUrl: string | null;
      absoluteGitDir: string | null;
      gitCommonDir: string | null;
      paseoWorktree: PaseoWorktreeForCwd;
      storedBaseRef: string | null;
      resolvedBaseRef: string | null;
      defaultBaseRef: string | null;
      baseRefBranch: CheckoutBaseBranch | null;
      mainRepoRoot: string | null;
      comparisonBaseRef: string | null;
      comparisonBaseOid?: string | null;
      hasOriginForCurrentBranch?: boolean;
      worktreeStatus?: GitWorktreeDirtyState | null;
      /**
       * Zero-spawn `stat()` fingerprint of config, packed-refs, and active base refs taken
       * when facts were read, so post-watcher coverage checks detect config/base-ref changes
       * without running a second full refresh when untouched.
       */
      metadataStatStamp?: string;
      branchRemoteName: string | null;
      branchMergeRef: string | null;
      /** Configured remotes this checkout reads from: its upstream's and its base's. */
      fetchRemotes: readonly string[];
      upstreamStatus: UpstreamStatus;
      // Where Push sends the current branch. Null when Push has nowhere to send it.
      pushTarget: PushTarget | null;
      pullRequestLookupTarget: PullRequestStatusLookupTarget | null;
    };

function isNotGitRepositoryError(error: unknown): boolean {
  return error instanceof Error && /not a git repository/i.test(error.message);
}

/** The time left for one operation someone is waiting on, shared by all of its Git commands. */
interface UserOperationDeadline {
  /** Limits for the operation's next command. Throws once nobody is waiting for it any more. */
  nextCommand(): { timeout: number; maxStderrBytes: number };
}

function startUserOperationDeadline(): UserOperationDeadline {
  const endsAt = performance.now() + USER_OPERATION_TIMEOUT_MS;
  return {
    nextCommand() {
      const timeout = Math.ceil(endsAt - performance.now());
      if (timeout <= 0) {
        throw new Error("Stopped before finishing, because Git took longer than 5 minutes.");
      }
      // stderr is shown to the user, so more of it is kept than usual.
      return { timeout, maxStderrBytes: 256 * 1024 };
    },
  };
}

/** Takes a turn in the repository's queue. Waiting for that turn counts towards the deadline. */
function runUserOperation<T>(
  cwd: string,
  operation: (deadline: UserOperationDeadline) => Promise<T>,
): Promise<T> {
  const deadline = startUserOperationDeadline();
  return runGitRepositoryOperation(cwd, () => operation(deadline));
}

function getRunGitCommand(context?: CheckoutContext): RunGitCommand {
  const baseRunGit = context?.runGitCommand ?? runGitCommand;
  return context?.paseoHome
    ? withManagedGitDiscoveryCeiling(baseRunGit, context.paseoHome)
    : baseRunGit;
}

async function requireGitRepo(cwd: string, context?: CheckoutContext): Promise<void> {
  try {
    await getRunGitCommand(context)(["rev-parse", "--git-dir"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    });
  } catch {
    throw new NotGitRepoError(cwd);
  }
}

async function requireGitWorktreeRoot(cwd: string, context?: CheckoutContext): Promise<string> {
  try {
    const { stdout } = await getRunGitCommand(context)(["rev-parse", "--show-toplevel"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    const worktreeRoot = parseGitRevParsePath(stdout);
    if (!worktreeRoot) {
      throw new Error("Git returned no worktree root");
    }
    return worktreeRoot;
  } catch {
    throw new NotGitRepoError(cwd);
  }
}

export async function getCurrentBranch(
  cwd: string,
  context?: CheckoutContext,
  knownAbsoluteGitDir?: string | null,
): Promise<string | null> {
  try {
    const { stdout } = await getRunGitCommand(context)(["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    const branch = stdout.trim();
    if (branch === "HEAD") {
      return await getRebaseHeadBranch(cwd, context, knownAbsoluteGitDir);
    }
    if (branch.startsWith("heads/")) {
      return await readStoredBranchName(cwd, branch, context);
    }
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

async function getCurrentHeadSha(cwd: string, context?: CheckoutContext): Promise<string | null> {
  const knownSha = context?.facts?.isGit
    ? (context.facts.headSha ?? context.facts.pullRequestLookupTarget?.headSha)
    : undefined;
  if (knownSha) {
    return knownSha;
  }
  try {
    const { stdout } = await getRunGitCommand(context)(["rev-parse", "HEAD"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger: context?.logger,
    });
    const sha = stdout.trim();
    return sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

async function addHeadShaToPullRequestLookupTarget(
  cwd: string,
  target: PullRequestStatusLookupTarget | null,
  context?: CheckoutContext,
  knownHeadSha?: string | null,
): Promise<PullRequestStatusLookupTarget | null> {
  if (!target) {
    return null;
  }
  const headSha = knownHeadSha !== undefined ? knownHeadSha : await getCurrentHeadSha(cwd, context);
  return headSha ? { ...target, headSha } : target;
}

function getMetadataReader(context?: CheckoutContext): GitMetadataReader {
  if (context?.metadataReader) {
    return context.metadataReader;
  }
  // Ephemeral uncached reader keeps cold topology discovery and HEAD CLI fallback on one code path.
  return createGitMetadataReader({
    paseoHome: context?.paseoHome,
    logger: context?.logger,
    maxTopologyEntries: 0,
  });
}

function branchNameFromResolvedHead(head: ResolvedHeadState | null): string | null {
  if (!head) {
    return null;
  }
  if (head.kind === "branch") {
    return head.branch;
  }
  if (head.kind === "detached") {
    return head.rebaseBranch;
  }
  return null;
}

async function getRebaseHeadBranch(
  cwd: string,
  context?: CheckoutContext,
  knownAbsoluteGitDir?: string | null,
): Promise<string | null> {
  if (knownAbsoluteGitDir) {
    return readRebaseHeadBranch(knownAbsoluteGitDir);
  }
  const dirs = await readCheckoutTopology(cwd, context);
  return dirs ? readRebaseHeadBranch(dirs.gitDir) : null;
}

async function readCheckoutTopology(
  cwd: string,
  context?: CheckoutContext,
): Promise<ValidatedGitDirs | null> {
  return getMetadataReader(context).readTopology(cwd, {
    runGit: getRunGitCommand(context),
  });
}

async function getWorktreeRoot(cwd: string, context?: CheckoutContext): Promise<string | null> {
  try {
    const { stdout } = await getRunGitCommand(context)(["rev-parse", "--show-toplevel"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger: context?.logger,
    });
    return parseGitRevParsePath(stdout);
  } catch (error) {
    if (!isNotGitRepositoryError(error)) {
      context?.logger?.warn(
        { err: error, cwd },
        "Git worktree discovery failed; treating directory as non-Git",
      );
    }
    return null;
  }
}

export async function getMainRepoRoot(cwd: string, context?: CheckoutContext): Promise<string> {
  const { stdout: commonDirOut } = await getRunGitCommand(context)(
    ["rev-parse", "--git-common-dir"],
    {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    },
  );
  const worktreeRoot = await getRunGitCommand(context)(["rev-parse", "--show-toplevel"], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
  }).then(
    ({ stdout }) => resolveGitRevParsePath(cwd, stdout),
    () => null, // bare repository: no working tree
  );
  return getMainRepoRootFromCommonDir({
    cwd,
    commonDir: resolveGitRevParsePath(cwd, commonDirOut),
    worktreeRoot,
    context,
  });
}

async function getMainRepoRootFromCommonDir({
  cwd,
  commonDir,
  worktreeRoot,
  context,
}: {
  cwd: string;
  commonDir: string | null;
  worktreeRoot: string | null;
  context?: CheckoutContext;
}): Promise<string> {
  if (!commonDir) {
    throw new Error("Not in a git repository");
  }
  const normalized = await realpath(commonDir);

  // Checked first: `git worktree list` names the Git directory, not the working tree, as the main
  // worktree of a repository created with `--separate-git-dir`, even when that directory is
  // itself named `.git`.
  if (worktreeRoot && (await isMainCheckoutRoot(worktreeRoot))) {
    return realpath(worktreeRoot);
  }

  if (basename(normalized) === ".git") {
    return dirname(normalized);
  }

  const session = context?.readSession;
  if (session) {
    return session.readMainCheckout(
      normalizePathForComparison(normalized, process.platform === "win32"),
      async () => {
        const { entries } = await readWorktreeRegistration(
          cwd,
          normalized,
          session,
          getRunGitCommand(context),
        );
        return selectMainCheckout(entries, normalized, context);
      },
    );
  }

  const { stdout: worktreeOut } = await getRunGitCommand(context)(
    ["worktree", "list", "--porcelain"],
    {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    },
  );
  return selectMainCheckout(parseWorktreeList(worktreeOut), normalized, context);
}

async function selectMainCheckout(
  worktrees: readonly Pick<GitWorktreeEntry, "path" | "isBare">[],
  normalized: string,
  context?: CheckoutContext,
): Promise<string> {
  const paseoPaths = new Set(
    (
      await Promise.all(
        worktrees.map(async (wt) => ((await hasPaseoWorktreeMetadata(wt.path)) ? wt.path : null)),
      )
    ).filter((p) => p !== null),
  );
  const nonBareNonPaseo = worktrees.filter(
    (wt) =>
      !wt.isBare &&
      !paseoPaths.has(wt.path) &&
      !isPaseoWorktreePath(wt.path, {
        paseoHome: context?.paseoHome,
        worktreesRoot: context?.worktreesRoot,
      }),
  );
  const childrenOfBareRepo = nonBareNonPaseo.filter((wt) => isDescendantPath(wt.path, normalized));
  const mainChild = childrenOfBareRepo.find((wt) => basename(wt.path) === "main");
  return mainChild?.path ?? childrenOfBareRepo[0]?.path ?? nonBareNonPaseo[0]?.path ?? normalized;
}

export interface GitWorktreeEntry {
  path: string;
  branchRef?: string;
  isBare?: boolean;
}

/** Check whether a path is under Paseo's worktree root. */
export function isPaseoWorktreePath(
  p: string,
  options?: { paseoHome?: string; worktreesRoot?: string },
): boolean {
  if (options?.worktreesRoot || options?.paseoHome) {
    return isDescendantPath(p, resolvePaseoWorktreesBaseRoot(options));
  }
  return /[/\\]\.paseo[/\\]worktrees[/\\]/.test(p);
}

/** True when `child` is strictly inside `parent` (handles both `/` and `\`). */
export function isDescendantPath(child: string, parent: string): boolean {
  let c = child.replace(/\\/g, "/").replace(/\/+$/, "");
  let p = parent.replace(/\\/g, "/").replace(/\/+$/, "");
  // Case-insensitive on Windows (drive letter like C: or D:)
  if (/^[A-Za-z]:/.test(c) || /^[A-Za-z]:/.test(p)) {
    c = c.toLowerCase();
    p = p.toLowerCase();
  }
  if (!c.startsWith(p)) return false;
  if (c.length === p.length) return false;
  return c[p.length] === "/";
}

export function parseWorktreeList(output: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    if (trimmed.startsWith("worktree ")) {
      if (current) {
        entries.push(current);
      }
      current = { path: trimmed.slice("worktree ".length).trim() };
      continue;
    }
    if (current && trimmed.startsWith("branch ")) {
      current.branchRef = trimmed.slice("branch ".length).trim();
    }
    if (current && trimmed === "bare") {
      current.isBare = true;
    }
  }
  if (current) {
    entries.push(current);
  }
  return entries;
}

function localBranchRef(branchName: string): string {
  return branchName.startsWith("refs/heads/") ? branchName : `refs/heads/${branchName}`;
}

async function getWorktreePathForBranch(cwd: string, branchName: string): Promise<string | null> {
  try {
    const ref = localBranchRef(branchName);
    const { stdout } = await runGitCommand(
      ["for-each-ref", "--format=%(refname)%00%(worktreepath)%00", ref],
      { cwd, envOverlay: READ_ONLY_GIT_ENV },
    );
    for (const record of stdout.split("\0\n")) {
      const [reference, worktreePath] = record.split("\0");
      if (reference === ref) return worktreePath || null;
    }
    return null;
  } catch {
    return null;
  }
}

export async function localBranchExists(cwd: string, branchName: string): Promise<boolean> {
  return doesGitRefExist(cwd, `refs/heads/${branchName}`);
}

export function renameCurrentBranch(
  cwd: string,
  newName: string,
  context?: CheckoutContext,
): Promise<{ previousBranch: string | null; currentBranch: string | null }> {
  return runGitRepositoryOperation(cwd, () => renameCurrentBranchUnqueued(cwd, newName, context));
}

async function renameCurrentBranchUnqueued(
  cwd: string,
  newName: string,
  context?: CheckoutContext,
): Promise<{ previousBranch: string | null; currentBranch: string | null }> {
  const worktreeRoot = await requireGitWorktreeRoot(cwd, context);

  const previousBranch = await getCurrentBranch(cwd, context);
  if (!previousBranch || previousBranch === "HEAD") {
    throw new Error("Cannot rename branch in detached HEAD state");
  }

  await getRunGitCommand(context)(["branch", "-m", newName], {
    cwd,
    timeout: 120_000,
  });

  const currentBranch = await getCurrentBranch(cwd, context);
  if (currentBranch) {
    await rebindPaseoWorktreeChangeRequestHint(worktreeRoot, previousBranch, currentBranch);
  }
  return { previousBranch, currentBranch };
}

type PaseoWorktreeForCwd =
  | { isPaseoOwnedWorktree: false }
  | { isPaseoOwnedWorktree: true; worktreeRoot: string };

interface PaseoWorktreeLookupOptions {
  context?: CheckoutContext;
  knownWorktreeRoot?: string | null;
  knownGitCommonDir?: string | null;
}

async function getPaseoWorktreeForCwd(
  cwd: string,
  options: PaseoWorktreeLookupOptions = {},
): Promise<PaseoWorktreeForCwd> {
  if (await resolveManagedWorkspaceScopeAsync(cwd, options.context?.paseoHome)) {
    return { isPaseoOwnedWorktree: false };
  }
  // Fast-path reject: non-worktree paths do not need expensive ownership checks.
  if (!/[\\/]worktrees[\\/]/.test(cwd) && (await findPaseoWorktreeRootForCwd(cwd)) === null) {
    return { isPaseoOwnedWorktree: false };
  }

  const ownership = await isPaseoOwnedWorktreeCwd(cwd, {
    paseoHome: options.context?.paseoHome,
    worktreesRoot: options.context?.worktreesRoot,
    knownGitCommonDir: options.knownGitCommonDir,
    readSession: options.context?.readSession,
    runGitCommand: options.context?.runGitCommand,
  });
  if (!ownership.allowed) {
    return { isPaseoOwnedWorktree: false };
  }

  return {
    isPaseoOwnedWorktree: true,
    worktreeRoot: options.knownWorktreeRoot ?? (await getWorktreeRoot(cwd, options.context)) ?? cwd,
  };
}

// Worktrees created before baseRef existed only stored the stripped name; it resolves
// local-first, which is the base they were actually cut from.
function storedBaseRefFromMetadata(metadata: PaseoWorktreeMetadata | null): string | null {
  return metadata?.baseRef ?? metadata?.baseRefName ?? null;
}

async function readPaseoWorktreeBaseRef(worktreeRoot: string): Promise<string | null> {
  return storedBaseRefFromMetadata(await readPaseoWorktreeMetadata(worktreeRoot));
}

async function getStoredBaseRefForCwd(
  cwd: string,
  context?: CheckoutContext,
): Promise<string | null> {
  if (context?.facts?.isGit) {
    return context.facts.storedBaseRef;
  }
  const ownership = await getPaseoWorktreeForCwd(cwd, { context });
  return ownership.isPaseoOwnedWorktree ? readPaseoWorktreeBaseRef(ownership.worktreeRoot) : null;
}

export async function setCheckoutBaseBranch(input: {
  cwd: string;
  baseRef: string;
  context?: CheckoutContext;
}): Promise<string> {
  await requireGitRepo(input.cwd);
  const ownership = await getPaseoWorktreeForCwd(input.cwd, { context: input.context });
  if (!ownership.isPaseoOwnedWorktree) throw new Error("Workspace is not a Paseo worktree");
  const candidate = await resolveBaseRefInput(input.cwd, input.baseRef);
  const worktreeRoot = await getWorktreeRoot(input.cwd);
  if (!worktreeRoot) throw new NotGitRepoError(input.cwd);
  await setPaseoWorktreeBaseRef({ worktreeRoot, baseRef: candidate });
  return candidate;
}

async function getResolvedBaseRefForCwd(
  cwd: string,
  context?: CheckoutContext,
): Promise<string | null> {
  if (context?.facts?.isGit) {
    return context.facts.resolvedBaseRef;
  }
  const { resolvedBaseRef } = await resolveBaseRefForCwd(cwd, context);
  return resolvedBaseRef;
}

interface BaseRefResolution {
  storedBaseRef: string | null;
  /** The base's name: the stored base, or the default branch's name when none is stored. */
  resolvedBaseRef: string | null;
  /** The exact ref the default branch name stands for, when no base is stored. */
  defaultBaseRef: string | null;
}

async function resolveBaseRefForCwd(
  cwd: string,
  context?: CheckoutContext,
): Promise<BaseRefResolution> {
  if (context?.facts?.isGit) {
    return {
      storedBaseRef: context.facts.storedBaseRef,
      resolvedBaseRef: context.facts.resolvedBaseRef,
      defaultBaseRef: context.facts.defaultBaseRef,
    };
  }
  const storedBaseRef = await getStoredBaseRefForCwd(cwd, context);
  if (storedBaseRef) {
    return { storedBaseRef, resolvedBaseRef: storedBaseRef, defaultBaseRef: null };
  }
  const runGit = getRunGitCommand(context);
  const { refsSnapshot, remotes } = await readCheckoutRefs({ cwd, runGit, context });
  const { defaultBaseRef, baseRef } = await resolveCheckoutBase(
    cwd,
    { storedBaseRef: null, currentBranch: null, refsSnapshot, remotes },
    runGit,
  );
  return { storedBaseRef: null, resolvedBaseRef: baseRef, defaultBaseRef };
}

// With no stored base, the base is the default ref the checkout selected, and callers echo it by
// its display name. Resolving that name again can pick another remote, so comparisons and
// updates use the selected ref. Merging into the base and opening a PR target the branch name.
function exactComparisonBaseRef(resolution: BaseRefResolution, baseRef: string): string {
  return selectComparisonBaseRefInput(resolution, baseRef);
}

// The worktree stores the exact ref it was cut from ("refs/remotes/upstream/main") while
// callers still send its display name ("main"). A different qualified ref retains its own
// identity even when it has the same branch name.
function isSameBaseRef(stored: string, requested: string): boolean {
  return stored === requested || branchNameFromRef(stored) === requested;
}

// Names both refs rather than labelling either one correct: a caller's ref can be stale, but the
// stored ref can equally be wrong, so the message states the two facts and leaves the diagnosis open.
function baseRefMismatchError(refs: { stored: string; requested: string }): Error {
  return new Error(`Base ref mismatch: stored ${refs.stored}, requested ${refs.requested}`);
}

function resolveOperationBaseRef(input: {
  storedBaseRef: string | null;
  resolvedBaseRef: string | null;
  requestedBaseRef?: string;
}): string | null {
  if (
    input.storedBaseRef &&
    input.requestedBaseRef &&
    !isSameBaseRef(input.storedBaseRef, input.requestedBaseRef)
  ) {
    throw baseRefMismatchError({
      stored: input.storedBaseRef,
      requested: input.requestedBaseRef,
    });
  }
  return input.storedBaseRef ?? input.requestedBaseRef ?? input.resolvedBaseRef;
}

// Updating from origin's default keeps merging whichever of local and origin's branch is further
// ahead. A default on another remote is the branch the comparison measures, so it merges that.
function updateBaseRef(resolution: BaseRefResolution, baseRef: string): string {
  const exact = exactComparisonBaseRef(resolution, baseRef);
  return exact === `refs/remotes/origin/${branchNameFromRef(exact)}` ? baseRef : exact;
}

// Untracked files count whatever `status.showUntrackedFiles` says: archive warns from this before
// it removes a worktree, and a file nobody added yet is still work to lose.
async function isWorkingTreeDirty(cwd: string, context?: CheckoutContext): Promise<boolean> {
  const { stdout } = await getRunGitCommand(context)(
    ["status", "--porcelain", "--untracked-files=normal"],
    {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger: context?.logger,
    },
  );
  return stdout.trim().length > 0;
}

export async function getOriginRemoteUrl(
  cwd: string,
  context?: CheckoutContext,
): Promise<string | null> {
  return getGitConfigValue(cwd, "remote.origin.url", context);
}

export async function hasOriginRemote(cwd: string): Promise<boolean> {
  const url = await getOriginRemoteUrl(cwd);
  return url !== null;
}

async function getGitConfigValue(
  cwd: string,
  key: string,
  context?: CheckoutContext,
): Promise<string | null> {
  if (context?.gitConfigSnapshot) {
    return context.gitConfigSnapshot.get(key);
  }
  const reads = context?.gitConfigReads;
  if (!reads) {
    return readGitConfigValue(cwd, key, context);
  }
  let read = reads.get(key);
  if (!read) {
    read = readGitConfigValue(cwd, key, context);
    reads.set(key, read);
  }
  return read;
}

async function readGitConfigValue(
  cwd: string,
  key: string,
  context?: CheckoutContext,
): Promise<string | null> {
  try {
    const { stdout } = await getRunGitCommand(context)(["config", "--get", key], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger: context?.logger,
    });
    const value = stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

async function resolveGitRemoteUrl({
  cwd,
  remote,
  context,
}: {
  cwd: string;
  remote: string;
  context?: CheckoutContext;
}): Promise<string | null> {
  const configuredUrl = await getGitConfigValue(cwd, `remote.${remote}.url`, context);
  if (configuredUrl) {
    return configuredUrl;
  }
  // Branch remote settings accept repository URLs as well as configured remote names.
  return parseGitRemoteLocation(remote) ? remote : null;
}

async function getGitRemotePushUrl(
  cwd: string,
  remoteName: string,
  context?: CheckoutContext,
): Promise<string | null> {
  try {
    const { stdout } = await getRunGitCommand(context)(
      ["remote", "get-url", "--push", remoteName],
      {
        cwd,
        envOverlay: READ_ONLY_GIT_ENV,
        logger: context?.logger,
      },
    );
    const value = stdout.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function parseBranchMergeHeadRef(mergeRef: string | null): string | null {
  const prefix = "refs/heads/";
  if (!mergeRef?.startsWith(prefix)) {
    return null;
  }
  const headRef = mergeRef.slice(prefix.length).trim();
  return headRef.length > 0 ? headRef : null;
}

async function resolvePullRequestStatusLookupTarget(
  cwd: string,
  currentBranch: string,
  context?: CheckoutContext,
): Promise<PullRequestStatusLookupTarget> {
  if (context?.facts?.isGit && context.facts.pullRequestLookupTarget) {
    return context.facts.pullRequestLookupTarget;
  }
  const branchRemoteName = await getGitConfigValue(cwd, `branch.${currentBranch}.remote`, context);
  let branchMergeRef: string | null = null;
  if (branchRemoteName) {
    branchMergeRef = await getGitConfigValue(cwd, `branch.${currentBranch}.merge`, context);
  }

  const localBranchTarget = buildPullRequestLookupTargetFromBranchConfig({
    currentBranch,
    branchRemoteName,
    branchMergeRef,
    branchRemoteUrl: null,
    originRemoteUrl: null,
    resolvedBaseRef: null,
  });
  if (localBranchTarget.headRef === currentBranch) {
    const pushTarget = await resolvePullRequestLookupTargetFromPushConfig(
      cwd,
      currentBranch,
      null,
      null,
      context,
    );
    return pushTarget ?? localBranchTarget;
  }

  const [branchRemoteUrl, originRemoteUrl, resolvedBaseRef] = await Promise.all([
    branchRemoteName ? resolveGitRemoteUrl({ cwd, remote: branchRemoteName, context }) : null,
    getGitConfigValue(cwd, "remote.origin.url", context),
    getResolvedBaseRefForCwd(cwd, context),
  ]);
  const branchTarget = buildPullRequestLookupTargetFromBranchConfig({
    currentBranch,
    branchRemoteName,
    branchMergeRef,
    branchRemoteUrl,
    originRemoteUrl,
    resolvedBaseRef,
  });
  if (branchTarget.headRef !== currentBranch || branchTarget.headRepositoryOwner) {
    return branchTarget;
  }
  const pushTarget = await resolvePullRequestLookupTargetFromPushConfig(
    cwd,
    currentBranch,
    originRemoteUrl,
    resolvedBaseRef,
    context,
  );
  return pushTarget ?? branchTarget;
}

export async function resolveAbsoluteGitDir(
  cwd: string,
  context?: CheckoutContext,
): Promise<string | null> {
  try {
    const { stdout } = await getRunGitCommand(context)(["rev-parse", "--absolute-git-dir"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    const gitDir = stdout.trim();
    return gitDir.length > 0 ? gitDir : null;
  } catch {
    return null;
  }
}

async function readPullOperation(gitDir: string): Promise<"merge" | "rebase" | "git am" | null> {
  // Replaying a merge during a rebase can leave both markers. Abort the enclosing rebase.
  for (const marker of ["rebase-merge", "rebase-apply/applying", "rebase-apply", "MERGE_HEAD"]) {
    try {
      await access(resolve(gitDir, marker));
      if (marker === "rebase-apply/applying") return "git am";
      return marker === "MERGE_HEAD" ? "merge" : "rebase";
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
  }
  return null;
}

// Tags and commits stand for no branch. Legacy metadata and callers name a branch bare.
async function resolveBaseBranch(cwd: string, baseRef: string): Promise<BaseBranch | null> {
  if (isExactCommitBaseRef(baseRef)) return null;
  if (isQualifiedBranchRef(baseRef)) return resolveBaseRefBranch(cwd, baseRef);
  return { remote: null, branch: branchNameFromRef(baseRef) };
}

async function resolveMergeTargetBranch(cwd: string, baseRef: string): Promise<string> {
  const target = await resolveBaseBranch(cwd, baseRef);
  if (!target || (target.remote !== null && target.remote !== "origin")) {
    throw new Error(`No local merge target is recorded for base ref ${baseRef}`);
  }
  return target.branch;
}

async function doesGitRefExist(
  cwd: string,
  fullRef: string,
  context?: CheckoutContext,
): Promise<boolean> {
  const result = await getRunGitCommand(context)(["show-ref", "--verify", "--quiet", fullRef], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    acceptExitCodes: [0, 1],
    logger: context?.logger,
  });
  return result.exitCode === 0;
}

function isQualifiedBranchRef(ref: string): boolean {
  return ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/");
}

function isExactCommitBaseRef(ref: string): boolean {
  return ref.startsWith("refs/tags/") || /^[0-9a-f]{40,64}$/i.test(ref);
}

async function resolveCommitComparisonRef(
  cwd: string,
  name: string,
  context?: CheckoutContext,
): Promise<string> {
  await getRunGitCommand(context)(["rev-parse", "--verify", `${name}^{commit}`], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    logger: context?.logger,
  });
  const result = await getRunGitCommand(context)(["rev-parse", "--symbolic-full-name", name], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    logger: context?.logger,
  });
  return result.stdout.trim() || name;
}

async function resolveBestComparisonBaseRef(
  cwd: string,
  baseRef: string,
  context?: CheckoutContext,
): Promise<string> {
  if (isExactCommitBaseRef(baseRef)) {
    return resolveCommitComparisonRef(cwd, baseRef, context);
  }
  const resolved = await resolveBranchComparisonBaseRef(cwd, baseRef, getRunGitCommand(context));
  if (resolved.comparisonBaseRef !== null) {
    return resolved.comparisonBaseRef;
  }
  if (resolved.needsCommitBaseVerification) {
    return resolveUnmatchedBareBaseRef(cwd, baseRef, context);
  }
  throw new Error(`Base ref not found: ${baseRef}`);
}

// A bare name stands for the remote branch its local branch tracks, as it does when a worktree
// is created, so a fork's `main` tracking `upstream/main` compares against and updates from
// upstream rather than origin. A short `origin/main` names its remote and keeps it.
async function resolveBareBaseTrackedRef(
  cwd: string,
  baseRef: string,
  context?: CheckoutContext,
): Promise<string | null> {
  const branch = branchNameFromRef(baseRef);
  if (branch !== baseRef.trim()) return null;
  const tracked = await resolveTrackedBaseRef(cwd, branch, getRunGitCommand(context));
  return tracked && (await doesGitRefExist(cwd, tracked, context)) ? tracked : null;
}

// A bare name with no local or origin branch resolves the way a new worktree base does, so a
// checkout whose only remote is not origin compares against that remote's branch.
async function resolveUnmatchedBareBaseRef(
  cwd: string,
  baseRef: string,
  context?: CheckoutContext,
): Promise<string> {
  return resolveCommitComparisonRef(
    cwd,
    await resolveBaseRefInput(cwd, baseRef, getRunGitCommand(context)),
    context,
  );
}

async function resolveQualifiedComparisonBaseRef(
  cwd: string,
  baseRef: string,
  context: CheckoutContext,
): Promise<string> {
  const comparison = context.facts?.isGit ? context.facts.comparisonBaseRef : null;
  if (comparison) {
    // Facts collected via `for-each-ref` or commit verification already carry a verified
    // qualified ref; only unqualified caller-supplied refs still need `rev-parse`.
    if (isQualifiedBranchRef(comparison) || isExactCommitBaseRef(comparison)) {
      return comparison;
    }
    return resolveCommitComparisonRef(cwd, comparison, context);
  }
  const ref = await resolveBestComparisonBaseRef(cwd, baseRef, context);
  if (isQualifiedBranchRef(ref) || isExactCommitBaseRef(ref)) {
    return ref;
  }
  return resolveCommitComparisonRef(cwd, ref, context);
}

interface SelectedBaseRef {
  ref: string;
  name: string;
}

async function resolveMostAheadBaseRef(cwd: string, baseRef: string): Promise<SelectedBaseRef> {
  if (isExactCommitBaseRef(baseRef)) {
    const ref = await resolveCommitComparisonRef(cwd, baseRef);
    return { ref, name: ref };
  }
  if (isQualifiedBranchRef(baseRef)) {
    if (await doesGitRefExist(cwd, baseRef)) {
      return { ref: baseRef, name: baseRef };
    }
    throw new Error(`Base ref not found: ${baseRef}`);
  }
  // Keep short names for display only. Git resolves a same-named tag before either branch.
  const name = branchNameFromRef(baseRef);
  const local = { ref: `refs/heads/${name}`, name };
  const origin = { ref: `refs/remotes/origin/${name}`, name: `origin/${name}` };
  const [tracked, hasLocal, hasOrigin] = await Promise.all([
    resolveBareBaseTrackedRef(cwd, baseRef),
    doesGitRefExist(cwd, local.ref),
    doesGitRefExist(cwd, origin.ref),
  ]);
  // Origin keeps the local-vs-origin choice below; another remote is the base the user tracks.
  if (tracked && tracked !== origin.ref) {
    return { ref: tracked, name: tracked };
  }

  if (!hasLocal && !hasOrigin) {
    const ref = await resolveUnmatchedBareBaseRef(cwd, baseRef);
    return { ref, name: ref };
  }
  if (!hasOrigin) return local;
  if (!hasLocal) return origin;

  const { stdout } = await runGitCommand(
    ["rev-list", "--left-right", "--count", `${local.ref}...${origin.ref}`],
    { cwd, envOverlay: READ_ONLY_GIT_ENV },
  );
  const [localOnlyRaw, originOnlyRaw] = stdout.trim().split(/\s+/);
  const localOnly = Number.parseInt(localOnlyRaw ?? "0", 10);
  const originOnly = Number.parseInt(originOnlyRaw ?? "0", 10);
  return originOnly > localOnly ? origin : local;
}

function normalizeObjectId(value: string | null | undefined): string | null {
  return value ? parseObjectId(value) : null;
}

function isSameObjectId(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  const normalizedLeft = normalizeObjectId(left);
  const normalizedRight = normalizeObjectId(right);
  return normalizedLeft !== null && normalizedLeft === normalizedRight;
}

function getValidatedGitDirsFromFacts(
  facts: CheckoutSnapshotFacts | null | undefined,
): ValidatedGitDirs | null {
  if (!facts?.isGit || !facts.absoluteGitDir || !facts.gitCommonDir) {
    return null;
  }
  return {
    worktreeRoot: facts.worktreeRoot,
    gitDir: facts.absoluteGitDir,
    commonDir: facts.gitCommonDir,
  };
}

async function readFreshRefOidFromFacts(
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }> | null | undefined,
  ref: string | null | undefined,
): Promise<string | null> {
  const dirs = getValidatedGitDirsFromFacts(facts);
  if (!dirs || !ref?.startsWith("refs/")) {
    return null;
  }
  const result = await readValidatedRefOid(dirs, ref);
  return result.kind === "oid" ? normalizeObjectId(result.oid) : null;
}

function getBranchHeadOidFromFacts(
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }> | null | undefined,
): string | null {
  if (!facts?.isGit) {
    return null;
  }
  return normalizeObjectId(
    facts.currentBranchHeadOid !== undefined ? facts.currentBranchHeadOid : facts.headSha,
  );
}

async function getAheadBehind(
  cwd: string,
  baseRef: string,
  currentBranch: string,
  context?: CheckoutContext,
): Promise<AheadBehind | null> {
  const normalizedBaseRef = branchNameFromRef(baseRef);
  if (
    !normalizedBaseRef ||
    !currentBranch ||
    (!isQualifiedBranchRef(baseRef) && normalizedBaseRef === currentBranch)
  ) {
    return null;
  }
  const comparisonBaseRef =
    context?.facts?.isGit && context.facts.resolvedBaseRef === baseRef
      ? context.facts.comparisonBaseRef
      : await resolveBestComparisonBaseRef(cwd, baseRef, context);
  if (!comparisonBaseRef) {
    return null;
  }
  if (
    context?.facts?.isGit &&
    context.facts.resolvedBaseRef === baseRef &&
    context.facts.comparisonBaseRef === comparisonBaseRef &&
    isSameObjectId(getBranchHeadOidFromFacts(context.facts), context.facts.comparisonBaseOid)
  ) {
    return { ahead: 0, behind: 0 };
  }
  return getAheadBehindForComparisonRef(cwd, comparisonBaseRef, currentBranch, context);
}

// How the current branch relates to its upstream. "none" means no upstream is configured: the
// branch was never pushed. "gone" is git's `[gone]`: an upstream is configured but its
// remote-tracking ref no longer exists, as after the remote branch is deleted and pruned.
// "unknown" means git cannot say: the read failed, or an upstream is configured that this clone
// keeps no remote-tracking ref for, as in a `--single-branch` or `--depth` clone.
export type UpstreamStatus =
  | { state: "tracked"; ref: string; aheadBehind: AheadBehind }
  | { state: "gone"; ref: string }
  | { state: "none" }
  | { state: "unknown" };

export type UpstreamState = UpstreamStatus["state"];

export interface CheckoutUpstreamFields {
  upstreamRef: string | null;
  aheadOfOrigin: number | null;
  behindOfOrigin: number | null;
  upstreamState: UpstreamState;
}

// The status fields that describe the upstream. upstreamRef and the counts stay null unless the
// upstream is tracked, as they were before upstreamState existed.
export function projectUpstreamStatus(status: UpstreamStatus): CheckoutUpstreamFields {
  if (status.state === "tracked") {
    return {
      upstreamRef: status.ref,
      aheadOfOrigin: status.aheadBehind.ahead,
      behindOfOrigin: status.aheadBehind.behind,
      upstreamState: "tracked",
    };
  }
  return {
    upstreamRef: null,
    aheadOfOrigin: null,
    behindOfOrigin: null,
    upstreamState: status.state,
  };
}

// The configured upstream ref, whether or not its remote-tracking ref still exists.
export function configuredUpstreamRef(status: UpstreamStatus): string | null {
  return status.state === "tracked" || status.state === "gone" ? status.ref : null;
}

async function getAheadBehindForComparisonRef(
  cwd: string,
  comparisonRef: string,
  storedBranchName: string,
  context?: CheckoutContext,
): Promise<AheadBehind | null> {
  const { stdout } = await getRunGitCommand(context)(
    ["rev-list", "--left-right", "--count", `${comparisonRef}...refs/heads/${storedBranchName}`],
    { cwd, envOverlay: READ_ONLY_GIT_ENV, logger: context?.logger },
  );
  const [behindRaw, aheadRaw] = stdout.trim().split(/\s+/);
  const behind = Number.parseInt(behindRaw ?? "0", 10);
  const ahead = Number.parseInt(aheadRaw ?? "0", 10);
  if (Number.isNaN(behind) || Number.isNaN(ahead)) {
    return null;
  }
  return { ahead, behind };
}

// The name git stores a branch's settings and ref under. getCurrentBranch returns git's short
// spelling of the branch, which gains a "heads/" prefix when another ref, such as a tag, shares
// the name. That spelling is right for a revision or a refspec and wrong for these lookups.
async function readAttachedBranch(cwd: string, context?: CheckoutContext): Promise<string | null> {
  const { stdout } = await getRunGitCommand(context)(["symbolic-ref", "--quiet", "HEAD"], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    acceptExitCodes: [0, 1],
  });
  const ref = stdout.trim();
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

async function readStoredBranchName(
  cwd: string,
  currentBranch: string,
  context?: CheckoutContext,
): Promise<string> {
  const branchRefPrefix = "refs/heads/";
  if (!currentBranch.startsWith("heads/") && !currentBranch.startsWith(branchRefPrefix)) {
    return currentBranch;
  }
  try {
    return (await readAttachedBranch(cwd, context)) ?? currentBranch;
  } catch {
    return currentBranch;
  }
}

// What git reports for a branch's upstream: its remote-tracking ref and how the branch tracks it.
// Both are blank when git resolves no upstream.
interface UpstreamTracking {
  ref: string;
  track: string;
}

function resolveUpstreamStatus(
  tracking: UpstreamTracking | null,
  hasConfiguredUpstream: boolean,
): UpstreamStatus {
  if (!tracking) {
    return { state: "unknown" };
  }
  if (!tracking.ref) {
    return hasConfiguredUpstream ? { state: "unknown" } : { state: "none" };
  }
  if (tracking.track === "gone") {
    return { state: "gone", ref: tracking.ref };
  }
  const ahead = Number.parseInt(tracking.track.match(/ahead (\d+)/)?.[1] ?? "0", 10);
  const behind = Number.parseInt(tracking.track.match(/behind (\d+)/)?.[1] ?? "0", 10);
  return { state: "tracked", ref: tracking.ref, aheadBehind: { ahead, behind } };
}

// The remote git pushes a branch to: branch.<name>.pushRemote, then remote.pushDefault, then the
// branch's own remote, then origin.
async function readGitPushRemote(input: {
  cwd: string;
  storedBranchName: string;
  branchRemoteName: string | null;
  context?: CheckoutContext;
}): Promise<string> {
  const { cwd, storedBranchName, context } = input;
  const [branchPushRemote, pushDefault] = await Promise.all([
    getGitConfigValue(cwd, `branch.${storedBranchName}.pushRemote`, context),
    getGitConfigValue(cwd, "remote.pushDefault", context),
  ]);
  return branchPushRemote ?? pushDefault ?? input.branchRemoteName ?? "origin";
}

function resolveUpstreamFullRef(input: {
  upstreamName: string;
  forEachRefUpstream: UpstreamTracking | null;
  branchRemoteName: string | null;
  branchMergeRef: string | null;
}): string {
  if (input.forEachRefUpstream && input.forEachRefUpstream.ref.length > 0) {
    return input.forEachRefUpstream.ref;
  }
  if (input.branchRemoteName === "." && input.branchMergeRef) {
    return input.branchMergeRef;
  }
  return `refs/remotes/${input.upstreamName}`;
}

function resolveUpstreamStatusFromStatusAndRefs(input: {
  status: GitStatusPorcelainV2 | null;
  forEachRefUpstream: UpstreamTracking | null;
  storedBranchName: string | null;
  hasConfiguredUpstream: boolean;
  branchRemoteName: string | null;
  branchMergeRef: string | null;
}): UpstreamStatus {
  const {
    status,
    forEachRefUpstream,
    storedBranchName,
    hasConfiguredUpstream,
    branchRemoteName,
    branchMergeRef,
  } = input;
  if (!storedBranchName) {
    return { state: "none" };
  }
  if (status && !status.isDetached && !status.isUnborn) {
    if (!status.upstreamName) {
      return hasConfiguredUpstream ? { state: "unknown" } : { state: "none" };
    }
    const fullRef = resolveUpstreamFullRef({
      upstreamName: status.upstreamName,
      forEachRefUpstream,
      branchRemoteName,
      branchMergeRef,
    });
    if (status.upstreamGone) {
      return { state: "gone", ref: fullRef };
    }
    if (status.upstreamAheadBehind) {
      return { state: "tracked", ref: fullRef, aheadBehind: status.upstreamAheadBehind };
    }
    if (forEachRefUpstream) {
      return resolveUpstreamStatus(forEachRefUpstream, hasConfiguredUpstream);
    }
    return { state: "unknown" };
  }
  return resolveUpstreamStatus(forEachRefUpstream, hasConfiguredUpstream);
}

interface HeadStateWithoutStatus {
  branchName: string | null;
  isDetached: boolean;
  headOid: string | null;
}

async function readHeadStateWithoutStatus(
  cwd: string,
  runGit: RunGitCommand,
  topology: ValidatedGitDirs,
  context: CheckoutContext,
): Promise<HeadStateWithoutStatus> {
  const resolved = await getMetadataReader(context).readHead(cwd, topology, { runGit });
  if (resolved === null) {
    return { branchName: null, isDetached: true, headOid: null };
  }
  if (resolved.kind === "branch") {
    return {
      branchName: resolved.branch,
      isDetached: false,
      headOid: resolved.headOid,
    };
  }
  if (resolved.kind === "unborn") {
    return { branchName: null, isDetached: false, headOid: null };
  }
  return {
    branchName: resolved.rebaseBranch,
    isDetached: true,
    headOid: resolved.headOid,
  };
}

async function statStampEntry(filePath: string): Promise<string> {
  try {
    const info = await statFile(filePath);
    return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.size}`;
  } catch {
    return "missing";
  }
}

async function readWatchedRefsStatEntries(
  gitCommonDir: string,
  watchedRefs: ReadonlyArray<string | null | undefined> | undefined,
): Promise<string[]> {
  const paths: string[] = [];
  const seenRefs = new Set<string>();
  for (const ref of watchedRefs ?? []) {
    if (ref && (ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/"))) {
      if (!seenRefs.has(ref)) {
        seenRefs.add(ref);
        paths.push(resolve(gitCommonDir, ref));
      }
    }
  }
  return Promise.all(paths.map((filePath) => statStampEntry(filePath)));
}

export async function readGitMetadataStatStamp(input: {
  absoluteGitDir: string | null;
  gitCommonDir: string | null;
  watchedRefs?: ReadonlyArray<string | null | undefined>;
}): Promise<string> {
  const { absoluteGitDir, gitCommonDir, watchedRefs } = input;
  if (!gitCommonDir) {
    return "";
  }
  const basePaths = [
    resolve(gitCommonDir, "config"),
    ...(absoluteGitDir ? [resolve(absoluteGitDir, "config.worktree")] : []),
    resolve(gitCommonDir, "packed-refs"),
    resolve(gitCommonDir, "refs", "heads"),
    resolve(gitCommonDir, "refs", "remotes"),
    resolve(gitCommonDir, "refs", "remotes", "origin", "HEAD"),
  ];
  const [baseEntries, refEntries] = await Promise.all([
    Promise.all(basePaths.map((filePath) => statStampEntry(filePath))),
    readWatchedRefsStatEntries(gitCommonDir, watchedRefs),
  ]);
  return [...baseEntries, ...refEntries].join("|");
}

export type CheckoutCoverageState = GitStatusPorcelainV2;

/**
 * Single-spawn probe (`git status --porcelain=v2 --branch --untracked-files=normal`) used to
 * check whether HEAD, branch, upstream, or working-tree dirty state changed between the initial
 * snapshot and watcher subscription setup.
 */
export async function readCheckoutCoverageState(
  cwd: string,
  context?: CheckoutContext,
): Promise<CheckoutCoverageState | null> {
  return readGitStatusPorcelainV2(cwd, getRunGitCommand(context), context?.logger);
}

interface CheckoutInspectionContext {
  worktreeRoot: string;
  currentBranch: string | null;
  remoteUrl: string | null;
  absoluteGitDir: string | null;
  gitCommonDir: string | null;
  paseoWorktree: PaseoWorktreeForCwd;
  topology?: ValidatedGitDirs;
  configSnapshot?: GitConfigSnapshot | null;
}

async function readBranchFromValidatedTopology(
  cwd: string,
  topology: ValidatedGitDirs,
  context: CheckoutContext | undefined,
): Promise<string | null> {
  try {
    const head = await getMetadataReader(context).readHead(cwd, topology, {
      runGit: getRunGitCommand(context),
    });
    return branchNameFromResolvedHead(head);
  } catch {
    return null;
  }
}

function loadInspectionConfigSnapshot(input: {
  readonly cwd: string;
  readonly topology: ValidatedGitDirs;
  readonly runGit: RunGitCommand;
  readonly context: CheckoutContext | undefined;
}): Promise<GitConfigSnapshot | null | undefined> {
  if (input.context?.gitConfigSnapshot !== undefined) {
    return Promise.resolve(input.context.gitConfigSnapshot);
  }
  if (input.context?.metadataReader) {
    return input.context.metadataReader.readConfig(input.cwd, input.topology, {
      runGit: input.runGit,
    });
  }
  return Promise.resolve(undefined);
}

async function inspectCheckoutContext(
  cwd: string,
  context: CheckoutContext | undefined,
  options: { includeAbsoluteGitDir: boolean },
): Promise<CheckoutInspectionContext | null> {
  const topology = await readCheckoutTopology(cwd, context);
  if (!topology) {
    return null;
  }
  const managedScope = await resolveManagedWorkspaceScopeAsync(cwd, context?.paseoHome);
  if (
    managedScope &&
    !(await isRealpathInsideRootAsync(managedScope.managedRoot, topology.worktreeRoot))
  ) {
    return null;
  }

  const runGit = getRunGitCommand(context);
  const [currentBranch, resolvedConfigSnapshot, paseoWorktree] = await Promise.all([
    readBranchFromValidatedTopology(cwd, topology, context),
    loadInspectionConfigSnapshot({ cwd, topology, runGit, context }),
    getPaseoWorktreeForCwd(cwd, {
      context,
      knownWorktreeRoot: topology.worktreeRoot,
      knownGitCommonDir: topology.commonDir,
    }),
  ]);

  const remoteUrl = resolvedConfigSnapshot
    ? resolvedConfigSnapshot.get("remote.origin.url")
    : await getOriginRemoteUrl(cwd, context);

  return {
    worktreeRoot: topology.worktreeRoot,
    currentBranch,
    remoteUrl,
    absoluteGitDir: options.includeAbsoluteGitDir ? topology.gitDir : null,
    gitCommonDir: topology.commonDir,
    paseoWorktree,
    topology,
    ...(resolvedConfigSnapshot !== undefined ? { configSnapshot: resolvedConfigSnapshot } : {}),
  };
}

function buildPullRequestLookupTargetFromBranchConfig(
  input: PullRequestLookupTargetBranchConfig,
): PullRequestStatusLookupTarget {
  const trackedHeadRef = parseBranchMergeHeadRef(input.branchMergeRef);
  if (!input.branchRemoteName || !trackedHeadRef) {
    return { headRef: input.currentBranch };
  }

  const remoteRepo = parseRepositoryIdentityFromRemote(input.branchRemoteUrl);
  const originRepo = parseRepositoryIdentityFromRemote(input.originRemoteUrl);
  const isSameRepo = areSameGitHubRepository(remoteRepo, originRepo);
  const headRepositoryOwner = remoteRepo && !isSameRepo ? remoteRepo.split("/")[0] : null;
  const normalizedBaseRef = input.resolvedBaseRef ? branchNameFromRef(input.resolvedBaseRef) : null;
  if (
    trackedHeadRef === normalizedBaseRef &&
    !doesLocalBranchNameIdentifyTrackedHead(
      input.currentBranch,
      trackedHeadRef,
      headRepositoryOwner,
    )
  ) {
    return { headRef: input.currentBranch };
  }

  if (isSameRepo) {
    return { headRef: trackedHeadRef };
  }

  return {
    headRef: trackedHeadRef,
    ...(headRepositoryOwner ? { headRepositoryOwner } : {}),
  };
}

function parseRepositoryIdentityFromRemote(remoteUrl: string | null): string | null {
  if (!remoteUrl) {
    return null;
  }
  const location = parseGitRemoteLocation(remoteUrl);
  return location ? (parseGitHubRemoteIdentity(location.path)?.repo ?? null) : null;
}

function areSameGitHubRepository(left: string | null, right: string | null): boolean {
  return Boolean(left && right && left.toLowerCase() === right.toLowerCase());
}

function doesLocalBranchNameIdentifyTrackedHead(
  currentBranch: string,
  trackedHeadRef: string,
  headRepositoryOwner: string | null,
): boolean {
  if (currentBranch === trackedHeadRef) {
    return true;
  }
  if (!headRepositoryOwner) {
    return false;
  }
  return [headRepositoryOwner, headRepositoryOwner.toLowerCase()].some(
    (owner) => currentBranch === `${owner}/${trackedHeadRef}`,
  );
}

function buildPullRequestLookupTargetFromPushConfig(
  input: PullRequestLookupTargetPushConfig,
): PullRequestStatusLookupTarget | null {
  const pushedHeadRef = parseHeadPushRefspec(input.pushRefspec);
  if (!input.pushRemoteName || !pushedHeadRef || pushedHeadRef === input.currentBranch) {
    return null;
  }

  const remoteRepo = input.pushRemoteUrl ? parseGitHubRepoFromRemote(input.pushRemoteUrl) : null;
  const originRepo = input.originRemoteUrl
    ? parseGitHubRepoFromRemote(input.originRemoteUrl)
    : null;
  const isSameRepo = areSameGitHubRepository(remoteRepo, originRepo);
  const headRepositoryOwner = remoteRepo && !isSameRepo ? remoteRepo.split("/")[0] : null;
  const normalizedBaseRef = input.resolvedBaseRef ? branchNameFromRef(input.resolvedBaseRef) : null;
  if (pushedHeadRef === normalizedBaseRef && !headRepositoryOwner) {
    return null;
  }

  return {
    headRef: pushedHeadRef,
    ...(headRepositoryOwner ? { headRepositoryOwner } : {}),
  };
}

function buildInitialPullRequestLookupTarget(input: {
  currentBranch: string | null;
  branchRemoteName: string | null;
  branchMergeRef: string | null;
  branchRemoteUrl: string | null;
  originRemoteUrl: string | null;
  resolvedBaseRef: string | null;
}): PullRequestStatusLookupTarget | null {
  if (!input.currentBranch) {
    return null;
  }

  const hasConfiguredBranchTarget = Boolean(
    input.branchRemoteName && parseBranchMergeHeadRef(input.branchMergeRef),
  );
  if (hasConfiguredBranchTarget) {
    return buildPullRequestLookupTargetFromBranchConfig({
      currentBranch: input.currentBranch,
      branchRemoteName: input.branchRemoteName,
      branchMergeRef: input.branchMergeRef,
      branchRemoteUrl: input.branchRemoteUrl,
      originRemoteUrl: input.originRemoteUrl,
      resolvedBaseRef: input.resolvedBaseRef,
    });
  }

  return buildPullRequestLookupTargetFromBranchConfig({
    currentBranch: input.currentBranch,
    branchRemoteName: input.branchRemoteName,
    branchMergeRef: input.branchMergeRef,
    branchRemoteUrl: input.branchRemoteUrl,
    originRemoteUrl: input.originRemoteUrl,
    resolvedBaseRef: input.resolvedBaseRef,
  });
}

async function resolvePullRequestLookupTargetFromPushConfig(
  cwd: string,
  currentBranch: string,
  knownOriginRemoteUrl: string | null,
  knownResolvedBaseRef: string | null,
  context?: CheckoutContext,
): Promise<PullRequestStatusLookupTarget | null> {
  const pushRemoteName = await getGitConfigValue(
    cwd,
    `branch.${currentBranch}.pushRemote`,
    context,
  );
  if (!pushRemoteName) {
    return null;
  }

  const [pushRefspec, pushRemoteUrl, originRemoteUrl, resolvedBaseRef] = await Promise.all([
    getGitConfigValue(cwd, `remote.${pushRemoteName}.push`, context),
    resolveGitRemoteUrl({ cwd, remote: pushRemoteName, context }),
    knownOriginRemoteUrl === null ? getGitConfigValue(cwd, "remote.origin.url", context) : null,
    knownResolvedBaseRef === null ? getResolvedBaseRefForCwd(cwd, context) : null,
  ]);
  return buildPullRequestLookupTargetFromPushConfig({
    currentBranch,
    pushRemoteName,
    pushRefspec,
    pushRemoteUrl,
    originRemoteUrl: knownOriginRemoteUrl ?? originRemoteUrl,
    resolvedBaseRef: knownResolvedBaseRef ?? resolvedBaseRef,
  });
}

async function resolveFactsPullRequestLookupTarget(input: {
  cwd: string;
  inspected: CheckoutInspectionContext;
  metadata: PaseoWorktreeMetadata | null;
  branchRemoteName: string | null;
  branchMergeRef: string | null;
  branchRemoteUrl: string | null;
  resolvedBaseRef: string | null;
  context?: CheckoutContext;
}): Promise<PullRequestStatusLookupTarget | null> {
  const { cwd, inspected, metadata, context } = input;
  const hint = inspected.currentBranch
    ? getPaseoWorktreeChangeRequestHintForBranch(metadata, inspected.currentBranch)
    : null;

  let target = buildInitialPullRequestLookupTarget({
    currentBranch: inspected.currentBranch,
    branchRemoteName: input.branchRemoteName,
    branchMergeRef: input.branchMergeRef,
    branchRemoteUrl: input.branchRemoteUrl,
    originRemoteUrl: inspected.remoteUrl,
    resolvedBaseRef: input.resolvedBaseRef,
  });
  if (hint) {
    // A branch-only hint can predate the first push. Use the configured upstream owner
    // only when it describes this head and the hint does not identify a particular PR.
    const owner =
      hint.headRepositoryOwner ??
      (hint.changeRequestNumber === undefined && target?.headRef === hint.headRef
        ? target.headRepositoryOwner
        : undefined);
    return { headRef: hint.headRef, ...(owner ? { headRepositoryOwner: owner } : {}) };
  }
  if (
    inspected.currentBranch &&
    target?.headRef === inspected.currentBranch &&
    !target.headRepositoryOwner
  ) {
    target =
      (await resolvePullRequestLookupTargetFromPushConfig(
        cwd,
        inspected.currentBranch,
        inspected.remoteUrl,
        input.resolvedBaseRef,
        context,
      )) ?? target;
  }
  return target;
}

export async function getCheckoutSnapshotFacts(
  cwd: string,
  context?: CheckoutContext,
): Promise<CheckoutSnapshotFacts> {
  if (context?.facts) {
    return context.facts;
  }
  return collectCheckoutSnapshotFacts(cwd, { ...context, gitConfigReads: new Map() });
}

interface CollectedBranchHead {
  attachedBranch: string | null;
  currentBranch: string | null;
  headSha: string | null;
  worktreeStatus: GitWorktreeDirtyState | null;
}

async function resolveCollectedBranchHead(input: {
  cwd: string;
  absoluteGitDir: string | null;
  statusV2: GitStatusPorcelainV2 | null;
  headOnlyState: HeadStateWithoutStatus | null;
  configContext: CheckoutContext;
}): Promise<CollectedBranchHead> {
  const { cwd, absoluteGitDir, statusV2, headOnlyState, configContext } = input;
  if (statusV2) {
    const worktreeStatus: GitWorktreeDirtyState = {
      isDirty: statusV2.isDirty,
      hasUntracked: statusV2.hasUntracked,
      conflictedCount: statusV2.conflictedCount,
      headOid: statusV2.headOid,
    };
    if (statusV2.isUnborn) {
      return { attachedBranch: null, currentBranch: null, headSha: null, worktreeStatus };
    }
    if (statusV2.isDetached) {
      const rebaseBranch = await getRebaseHeadBranch(cwd, configContext, absoluteGitDir);
      return {
        attachedBranch: null,
        currentBranch: rebaseBranch,
        headSha: statusV2.headOid,
        worktreeStatus,
      };
    }
    return {
      attachedBranch: statusV2.branchHead,
      currentBranch: statusV2.branchHead,
      headSha: statusV2.headOid,
      worktreeStatus,
    };
  }
  if (headOnlyState) {
    return {
      attachedBranch: headOnlyState.isDetached ? null : headOnlyState.branchName,
      currentBranch: headOnlyState.branchName,
      headSha: headOnlyState.headOid,
      worktreeStatus: null,
    };
  }
  const attachedBranch = await readAttachedBranch(cwd, configContext).catch(() => null);
  return {
    attachedBranch,
    currentBranch: attachedBranch ?? (await getCurrentBranch(cwd, configContext, absoluteGitDir)),
    headSha: null,
    worktreeStatus: null,
  };
}

async function appendWatchedRefStatStamp(
  baseMetadataStampPromise: Promise<string>,
  gitCommonDir: string | null,
  watchedRefs: ReadonlyArray<string | null | undefined>,
): Promise<string> {
  const [baseMetadataStamp, watchedRefEntries] = await Promise.all([
    baseMetadataStampPromise,
    gitCommonDir ? readWatchedRefsStatEntries(gitCommonDir, watchedRefs) : [],
  ]);
  return watchedRefEntries.length > 0
    ? `${baseMetadataStamp}|${watchedRefEntries.join("|")}`
    : baseMetadataStamp;
}

async function readBranchTrackingConfig(input: {
  cwd: string;
  storedBranchName: string | null;
  remoteUrl: string | null;
  configContext: CheckoutContext;
}): Promise<{
  branchRemoteName: string | null;
  branchMergeRef: string | null;
  branchRemoteUrl: string | null;
}> {
  const { cwd, storedBranchName, remoteUrl, configContext } = input;
  if (!storedBranchName) {
    return { branchRemoteName: null, branchMergeRef: null, branchRemoteUrl: null };
  }
  const branchRemoteName = await getGitConfigValue(
    cwd,
    `branch.${storedBranchName}.remote`,
    configContext,
  );
  if (!branchRemoteName) {
    return { branchRemoteName: null, branchMergeRef: null, branchRemoteUrl: null };
  }
  const [branchMergeRef, branchRemoteUrl] = await Promise.all([
    getGitConfigValue(cwd, `branch.${storedBranchName}.merge`, configContext),
    branchRemoteName === "origin"
      ? remoteUrl
      : resolveGitRemoteUrl({ cwd, remote: branchRemoteName, context: configContext }),
  ]);
  return { branchRemoteName, branchMergeRef, branchRemoteUrl };
}

async function readCheckoutRefs(input: {
  readonly cwd: string;
  readonly runGit: RunGitCommand;
  readonly context?: CheckoutContext;
  readonly topology?: ValidatedGitDirs;
  readonly configSnapshot?: GitConfigSnapshot | null;
  readonly gitCommonDir?: string | null;
  readonly hasLegacyRemotes?: boolean;
}): Promise<{
  readonly refsSnapshot: RepoRefsSnapshot | undefined;
  readonly remotes: readonly string[] | undefined;
}> {
  const { cwd, runGit, context } = input;
  const configSnapshot =
    input.configSnapshot !== undefined ? input.configSnapshot : context?.gitConfigSnapshot;
  let refsSnapshot: RepoRefsSnapshot | null = null;
  if (context?.metadataReader) {
    const topology = input.topology ?? (await readCheckoutTopology(cwd, context));
    if (topology) {
      refsSnapshot = await context.metadataReader.readRefsSnapshot(cwd, topology, {
        runGit,
        config: configSnapshot,
      });
    }
  }
  if (refsSnapshot !== null) {
    return { refsSnapshot, remotes: undefined };
  }
  if (!configSnapshot || hasGitConfigFileEnvOverride(process.env)) {
    return { refsSnapshot: undefined, remotes: undefined };
  }
  const commonDir = input.gitCommonDir ?? input.topology?.commonDir;
  let hasLegacyRemotes = input.hasLegacyRemotes;
  if (hasLegacyRemotes === undefined) {
    hasLegacyRemotes = commonDir ? await hasLegacyGitRemotesDir(commonDir) : true;
  }
  return {
    refsSnapshot: undefined,
    remotes: hasLegacyRemotes ? undefined : configSnapshot.getRemotes(),
  };
}

function resolveFetchRemotes(input: {
  branchRemoteName: string | null;
  branchMergeRef: string | null;
  configuredRemotes: readonly string[];
  baseRemotes: readonly string[];
}): string[] {
  const { branchRemoteName, branchMergeRef, configuredRemotes, baseRemotes } = input;
  const remotes = new Set(baseRemotes);
  // A local-branch upstream is "." and a URL upstream has no tracking refs; neither is configured.
  if (branchRemoteName && branchMergeRef && configuredRemotes.includes(branchRemoteName)) {
    remotes.add(branchRemoteName);
  }
  return [...remotes];
}

async function collectCheckoutSnapshotFacts(
  cwd: string,
  context: CheckoutContext,
): Promise<CheckoutSnapshotFacts> {
  const runGit = getRunGitCommand(context);
  const topology = await readCheckoutTopology(cwd, context);
  if (!topology) {
    return { isGit: false };
  }
  const managedScope = await resolveManagedWorkspaceScopeAsync(cwd, context.paseoHome);
  if (
    managedScope &&
    !(await isRealpathInsideRootAsync(managedScope.managedRoot, topology.worktreeRoot))
  ) {
    return { isGit: false };
  }

  const includeWorktreeStatus = context.preservedWorktreeDirty === undefined;
  const baseMetadataStampPromise = readGitMetadataStatStamp({
    absoluteGitDir: topology.gitDir,
    gitCommonDir: topology.commonDir,
  });
  const [configSnapshot, statusV2, headOnlyState, paseoWorktree, mainRepoRoot, hasLegacyRemotes] =
    await Promise.all([
      context.metadataReader
        ? context.metadataReader.readConfig(cwd, topology, { runGit })
        : readGitConfigSnapshot(cwd, runGit, context.logger),
      includeWorktreeStatus ? readGitStatusPorcelainV2(cwd, runGit, context.logger) : null,
      !includeWorktreeStatus ? readHeadStateWithoutStatus(cwd, runGit, topology, context) : null,
      getPaseoWorktreeForCwd(cwd, {
        context,
        knownWorktreeRoot: topology.worktreeRoot,
        knownGitCommonDir: topology.commonDir,
      }),
      getMainRepoRootFromCommonDir({
        cwd,
        commonDir: topology.commonDir,
        worktreeRoot: topology.worktreeRoot,
        context,
      }).catch(() => null),
      hasLegacyGitRemotesDir(topology.commonDir),
    ]);

  const configContext: CheckoutContext = {
    ...context,
    gitConfigSnapshot: configSnapshot,
  };

  const collectedHead = await resolveCollectedBranchHead({
    cwd,
    absoluteGitDir: topology.gitDir,
    statusV2,
    headOnlyState,
    configContext,
  });
  const { currentBranch } = collectedHead;
  let { headSha } = collectedHead;

  const remoteUrl = configSnapshot
    ? configSnapshot.get("remote.origin.url")
    : await getOriginRemoteUrl(cwd, configContext);

  const paseoWorktreeMetadata = paseoWorktree.isPaseoOwnedWorktree
    ? await readPaseoWorktreeMetadata(paseoWorktree.worktreeRoot)
    : null;
  const storedBaseRef = storedBaseRefFromMetadata(paseoWorktreeMetadata);

  const checkoutRefs = await readCheckoutRefs({
    cwd,
    runGit,
    context,
    topology,
    configSnapshot,
    hasLegacyRemotes,
  });
  const baseResolution = await resolveCheckoutBase(
    cwd,
    {
      storedBaseRef,
      currentBranch,
      refsSnapshot: checkoutRefs.refsSnapshot,
      remotes: checkoutRefs.remotes,
    },
    runGit,
  );

  if (headSha === null && baseResolution.currentBranchHeadOid !== null) {
    headSha = baseResolution.currentBranchHeadOid;
  }

  const { defaultBaseRef, baseRef: resolvedBaseRef, baseRefBranch } = baseResolution;
  const { configuredRemotes, baseRemotes } = baseResolution;

  let comparisonBaseRef = baseResolution.comparisonBaseRef;
  let comparisonBaseOid = baseResolution.comparisonBaseOid;
  if (comparisonBaseRef === null && baseResolution.needsCommitBaseVerification && resolvedBaseRef) {
    comparisonBaseRef = await resolveBestComparisonBaseRef(
      cwd,
      exactComparisonBaseRef({ storedBaseRef, resolvedBaseRef, defaultBaseRef }, resolvedBaseRef),
      configContext,
    ).catch(() => null);
    comparisonBaseOid = null;
  }

  const storedBranchName = currentBranch;
  const { branchRemoteName, branchMergeRef, branchRemoteUrl } = await readBranchTrackingConfig({
    cwd,
    storedBranchName,
    remoteUrl,
    configContext,
  });

  const inspected: CheckoutInspectionContext = {
    worktreeRoot: topology.worktreeRoot,
    currentBranch,
    remoteUrl,
    absoluteGitDir: topology.gitDir,
    gitCommonDir: topology.commonDir,
    paseoWorktree,
  };

  // During a rebase the branch name is useful for display, but HEAD is temporary.
  const { attachedBranch } = collectedHead;
  const pushTargetPromise = attachedBranch
    ? resolvePushTarget({
        cwd,
        storedBranchName: attachedBranch,
        paseoWorktree,
        context: configContext,
      })
    : null;
  let pullRequestLookupTarget = await resolveFactsPullRequestLookupTarget({
    cwd,
    inspected,
    metadata: paseoWorktreeMetadata,
    branchRemoteName,
    branchMergeRef,
    branchRemoteUrl,
    resolvedBaseRef,
    context: configContext,
  });
  pullRequestLookupTarget = await addHeadShaToPullRequestLookupTarget(
    cwd,
    pullRequestLookupTarget,
    configContext,
    headSha,
  );
  const upstreamStatus = resolveUpstreamStatusFromStatusAndRefs({
    status: statusV2,
    forEachRefUpstream: baseResolution.currentBranchUpstream,
    storedBranchName,
    hasConfiguredUpstream: branchRemoteName !== null && branchMergeRef !== null,
    branchRemoteName,
    branchMergeRef,
  });

  const metadataStatStamp = await appendWatchedRefStatStamp(
    baseMetadataStampPromise,
    topology.commonDir,
    [comparisonBaseRef, defaultBaseRef],
  );

  return {
    isGit: true,
    worktreeRoot: topology.worktreeRoot,
    currentBranch,
    headSha,
    currentBranchHeadOid: baseResolution.currentBranchHeadOid,
    remoteUrl,
    absoluteGitDir: topology.gitDir,
    gitCommonDir: topology.commonDir,
    paseoWorktree,
    storedBaseRef,
    resolvedBaseRef,
    defaultBaseRef,
    baseRefBranch,
    mainRepoRoot,
    comparisonBaseRef,
    comparisonBaseOid,
    hasOriginForCurrentBranch: baseResolution.hasOriginForCurrentBranch,
    worktreeStatus: collectedHead.worktreeStatus,
    metadataStatStamp,
    branchRemoteName,
    branchMergeRef,
    fetchRemotes: resolveFetchRemotes({
      branchRemoteName,
      branchMergeRef,
      configuredRemotes,
      baseRemotes,
    }),
    upstreamStatus,
    pushTarget: pushTargetOrNull(await pushTargetPromise),
    pullRequestLookupTarget,
  };
}

export const PER_FILE_DIFF_MAX_BYTES = 1024 * 1024; // 1MB
export const TOTAL_DIFF_MAX_BYTES = 2 * 1024 * 1024; // 2MB
const CHECKOUT_DIFF_FRAME_HEADROOM_BYTES = 1024 * 1024;
// Temporary until diffs load lazily per file. The Paseo relay's 32 MiB frame limit is
// binding: string frames are encrypted and base64-encoded. Reserve 1 MiB plaintext for
// the surrounding WebSocket JSON envelope after inverting that exact wire expansion.
export const CHECKOUT_DIFF_MAX_STRUCTURED_BYTES =
  maxSecuredPlaintextByteLength(MAX_RELAY_WEBSOCKET_MESSAGE_BYTES) -
  CHECKOUT_DIFF_FRAME_HEADROOM_BYTES;

interface StructuredDiffAccumulator {
  files: ParsedDiffFile[];
  serializedBytes: number;
}

function createStructuredDiffAccumulator(): StructuredDiffAccumulator {
  return { files: [], serializedBytes: Buffer.byteLength("[]", "utf8") };
}

function appendStructuredFile(
  structured: StructuredDiffAccumulator,
  file: ParsedDiffFile,
): boolean {
  const separatorBytes = structured.files.length > 0 ? 1 : 0;
  const fileBytes = Buffer.byteLength(JSON.stringify(file), "utf8");
  const nextBytes = structured.serializedBytes + separatorBytes + fileBytes;
  if (nextBytes > CHECKOUT_DIFF_MAX_STRUCTURED_BYTES) {
    return false;
  }
  structured.files.push(file);
  structured.serializedBytes = nextBytes;
  return true;
}
const UNTRACKED_BINARY_SNIFF_BYTES = 16 * 1024;

async function isLikelyBinaryFile(absolutePath: string): Promise<boolean> {
  const handle = await openFile(absolutePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(UNTRACKED_BINARY_SNIFF_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === 0) {
      return false;
    }

    let suspicious = 0;
    for (let i = 0; i < bytesRead; i += 1) {
      const byte = buffer[i];
      if (byte === 0) {
        return true;
      }
      // Treat control bytes as suspicious while allowing common whitespace.
      if (byte < 7 || (byte > 14 && byte < 32) || byte === 127) {
        suspicious += 1;
      }
    }

    return suspicious / bytesRead > 0.3;
  } finally {
    await handle.close();
  }
}

export async function inspectUntrackedFile(
  cwd: string,
  relativePath: string,
): Promise<{ stat: FileStat; truncated: boolean }> {
  const absolutePath = resolve(cwd, relativePath);
  const metadata = await statFile(absolutePath);

  if (!metadata.isFile()) {
    return { stat: null, truncated: false };
  }

  if (await isLikelyBinaryFile(absolutePath)) {
    return {
      stat: { additions: 0, deletions: 0, isBinary: true },
      truncated: false,
    };
  }

  if (metadata.size > PER_FILE_DIFF_MAX_BYTES) {
    return {
      stat: { additions: 0, deletions: 0, isBinary: false },
      truncated: true,
    };
  }

  return {
    stat: { additions: 0, deletions: 0, isBinary: false },
    truncated: false,
  };
}

function buildPlaceholderParsedDiffFile(
  change: CheckoutFileChange,
  options: { status: "too_large" | "binary"; stat?: FileStat },
): ParsedDiffFile {
  return {
    path: change.path,
    ...(change.oldPath ? { oldPath: change.oldPath } : {}),
    isNew: change.isNew,
    isDeleted: change.isDeleted,
    additions: options.stat?.additions ?? 0,
    deletions: options.stat?.deletions ?? 0,
    hunks: [],
    status: options.status,
  };
}

async function getUntrackedDiffText(
  cwd: string,
  change: CheckoutFileChange,
  ignoreWhitespace = false,
): Promise<{ text: string; truncated: boolean; stat: FileStat }> {
  try {
    const inspected = await inspectUntrackedFile(cwd, change.path);
    if (inspected.stat?.isBinary || inspected.truncated) {
      return { text: "", truncated: inspected.truncated, stat: inspected.stat };
    }
  } catch {
    // Fall through to git diff path if metadata probing fails.
  }

  const result = await runGitCommand(
    buildGitDiffArgs({
      ignoreWhitespace,
      extra: ["--no-index", "/dev/null", "--", change.path],
    }),
    {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      maxOutputBytes: PER_FILE_DIFF_MAX_BYTES,
      acceptExitCodes: [0, 1],
    },
  );
  return {
    text: result.stdout,
    truncated: result.truncated,
    stat: { additions: 0, deletions: 0, isBinary: false },
  };
}

export type CheckoutIdentity =
  | { isGit: false }
  | {
      isGit: true;
      gitCommonDir: string | null;
      repoRoot: string;
      mainRepoRoot: string | null;
      currentBranch: string | null;
      remoteUrl: string | null;
      isPaseoOwnedWorktree: boolean;
    };

/**
 * Computes the POSIX-normalized relative path from `worktreeRoot` to `cwd`, resolving symlinks
 * and Windows case variations asynchronously via `getRealpathAwareRelativePathAsync`. Returns
 * `""` at the root, `"packages/foo"` inside a subdirectory, or `null` when `cwd` is outside
 * `worktreeRoot`.
 */
export async function resolveWorktreeRelativeCwd({
  worktreeRoot,
  cwd,
}: {
  worktreeRoot: string;
  cwd: string;
}): Promise<string | null> {
  const relative = await getRealpathAwareRelativePathAsync({
    root: worktreeRoot,
    candidate: cwd,
  });
  return relative === null ? null : relative.replace(/\\/g, "/");
}

/**
 * What a checkout is, without the state of its files. Reports the same identity fields as
 * `getCheckoutStatus` but never scans the working tree (`status`), compares against a base, or
 * counts commits, so reading many checkouts in the background stays cheap.
 */
export async function getCheckoutIdentity(
  cwd: string,
  context?: CheckoutContext,
): Promise<CheckoutIdentity> {
  const inspected = await inspectCheckoutContext(cwd, context, { includeAbsoluteGitDir: false });
  if (!inspected) {
    return { isGit: false };
  }
  const { worktreeRoot, currentBranch, remoteUrl, paseoWorktree } = inspected;
  const mainRepoRoot = await getMainRepoRootFromCommonDir({
    cwd,
    commonDir: inspected.gitCommonDir,
    worktreeRoot,
    context,
  }).catch(() => null);
  // `getCheckoutStatus` reports a worktree as Paseo-owned only when it also resolves a base.
  let hasResolvedBase = false;
  if (paseoWorktree.isPaseoOwnedWorktree) {
    const storedBaseRef = storedBaseRefFromMetadata(await readPaseoWorktreeMetadata(worktreeRoot));
    if (storedBaseRef !== null) {
      hasResolvedBase = true;
    } else {
      const runGit = getRunGitCommand(context);
      const { refsSnapshot, remotes } = await readCheckoutRefs({
        cwd,
        runGit,
        context,
        topology: inspected.topology,
        configSnapshot: inspected.configSnapshot,
        gitCommonDir: inspected.gitCommonDir,
      });
      hasResolvedBase = Boolean(
        await resolveRepositoryDefaultBranch(cwd, runGit, {
          refsSnapshot,
          remotes,
          currentBranch,
        }),
      );
    }
  }
  const isPaseoOwnedWorktree = paseoWorktree.isPaseoOwnedWorktree && hasResolvedBase;
  const isLinkedCheckout = mainRepoRoot !== null && !areEquivalentPaths(mainRepoRoot, worktreeRoot);
  let reportedMainRepoRoot: string | null = null;
  if (isPaseoOwnedWorktree) {
    reportedMainRepoRoot = mainRepoRoot ?? worktreeRoot;
  } else if (isLinkedCheckout) {
    reportedMainRepoRoot = mainRepoRoot;
  }
  return {
    isGit: true,
    repoRoot: worktreeRoot,
    gitCommonDir: inspected.gitCommonDir,
    mainRepoRoot: reportedMainRepoRoot,
    currentBranch,
    remoteUrl,
    isPaseoOwnedWorktree,
  };
}

async function resolveCheckoutStatusDirty(
  cwd: string,
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
  context?: CheckoutContext,
): Promise<boolean> {
  if (facts.worktreeStatus !== undefined && facts.worktreeStatus !== null) {
    return facts.worktreeStatus.isDirty;
  }
  if (context?.preservedWorktreeDirty !== undefined) {
    return context.preservedWorktreeDirty;
  }
  return isWorkingTreeDirty(cwd, context);
}

export async function getCheckoutStatus(
  cwd: string,
  context?: CheckoutContext,
): Promise<CheckoutStatusResult> {
  const facts = await getCheckoutSnapshotFacts(cwd, context);
  if (!facts.isGit) {
    return { isGit: false };
  }

  const worktreeRoot = facts.worktreeRoot;
  const currentBranch = facts.currentBranch;
  const remoteUrl = facts.remoteUrl;
  const paseoWorktree = facts.paseoWorktree;
  const isDirty = await resolveCheckoutStatusDirty(cwd, facts, context);
  const conflictedCount = facts.worktreeStatus?.conflictedCount;
  const hasRemote = remoteUrl !== null;
  const baseRef = facts.resolvedBaseRef;
  const mainRepoRoot = facts.mainRepoRoot;
  const factsContext = { ...context, facts };
  // Ref-derived counts skip the current base branch; the diff consumer still needs its ref.
  const comparisonBaseRef = baseRef
    ? await resolveQualifiedComparisonBaseRef(cwd, baseRef, factsContext).catch(() => null)
    : null;
  const aheadBehind =
    baseRef && currentBranch
      ? await getAheadBehind(cwd, baseRef, currentBranch, factsContext)
      : null;
  // The wire carries the display name: clients label the base with it and send it back to
  // request diffs and merges. The exact ref stays in worktree.json and in facts, where the
  // comparisons and actions read it.
  const displayBaseRef = baseRef ? branchNameFromRef(baseRef) : null;
  const upstream = projectUpstreamStatus(facts.upstreamStatus);
  const pushRemote = facts.pushTarget?.remoteName ?? null;
  const remotes = {
    hasRemote,
    pullRemote: resolvePullRemote(facts.branchRemoteName, facts.branchMergeRef),
    pushRemote,
    // COMPAT(checkoutFirstPushRemote): added in v0.17.5, remove after 2027-05-24 once the app
    // floor reads pushRemote. v0.17.4 apps offer a regular checkout's first push only when this
    // is set, and the daemon they shipped with set it when the push went to origin.
    firstPushRemote: pushRemote === PUBLISH_REMOTE ? pushRemote : null,
  };

  const worktreeRelativeCwd = await resolveWorktreeRelativeCwd({ worktreeRoot, cwd });

  if (paseoWorktree.isPaseoOwnedWorktree && baseRef) {
    return {
      isGit: true,
      repoRoot: worktreeRoot,
      mainRepoRoot: mainRepoRoot ?? worktreeRoot,
      worktreeRelativeCwd,
      currentBranch,
      isDirty,
      conflictedCount,
      baseRef: displayBaseRef ?? baseRef,
      baseRefExact: baseRef,
      comparisonBaseRef,
      defaultBaseRef: facts.defaultBaseRef,
      baseRefBranch: facts.baseRefBranch,
      aheadBehind,
      ...upstream,
      ...remotes,
      remoteUrl,
      isPaseoOwnedWorktree: true,
    };
  }

  return {
    isGit: true,
    repoRoot: worktreeRoot,
    mainRepoRoot:
      mainRepoRoot && resolve(mainRepoRoot) !== resolve(worktreeRoot) ? mainRepoRoot : null,
    worktreeRelativeCwd,
    currentBranch,
    isDirty,
    conflictedCount,
    baseRef: displayBaseRef,
    baseRefExact: baseRef,
    comparisonBaseRef,
    defaultBaseRef: facts.defaultBaseRef,
    baseRefBranch: facts.baseRefBranch,
    aheadBehind,
    ...upstream,
    ...remotes,
    remoteUrl,
    isPaseoOwnedWorktree: false,
  };
}

// Workspace history stays complete; base history is bounded context until the
// commits list supports paging older base commits.
const CHECKOUT_BASE_COMMIT_LIMIT = 10;
// Bytes git emits between fields/records. We split parsed output on these.
const COMMIT_FIELD_SEPARATOR = "\x00";
const COMMIT_RECORD_SEPARATOR = "\x1e";
// Record-separated, NUL-field-separated so arbitrary subject text stays parseable.
// `%x1e`/`%x00` are git placeholders (literal text in the arg, real bytes in the
// output) — passing actual NUL bytes as a process arg is rejected by Node.
const COMMIT_LOG_FORMAT = "%x1e%H%x00%h%x00%an%x00%aI%x00%s";

type CheckoutCommitFileStatus = NonNullable<CheckoutCommitFile["status"]>;

interface ParsedCheckoutCommit {
  sha: string;
  shortSha: string;
  authorName: string;
  authorDate: string;
  subject: string;
  files: CheckoutCommitFile[];
}

interface CheckoutCommitLogInput {
  cwd: string;
  revision: string;
  maxCount?: number;
}

function mapNameStatusLetter(letter: string): CheckoutCommitFileStatus | undefined {
  switch (letter) {
    case "A":
      return "added";
    case "C":
      return "added";
    case "M":
      return "modified";
    case "T":
      return "modified";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    default:
      return undefined;
  }
}

// Git writes the commit header, raw status records, then numstat records.
// Consume path fields with their record so their contents cannot be mistaken
// for a new commit header or Git's human-readable rename notation.
function parseCheckoutCommitRecords(stdout: string): ParsedCheckoutCommit[] {
  const fields = stdout.split(COMMIT_FIELD_SEPARATOR).values();
  const commits: ParsedCheckoutCommit[] = [];
  const statuses = new Map<string, CheckoutCommitFileStatus>();
  let commit: ParsedCheckoutCommit | undefined;
  for (const field of fields) {
    if (field.startsWith(COMMIT_RECORD_SEPARATOR)) {
      commit = {
        sha: field.slice(1),
        shortSha: fields.next().value ?? "",
        authorName: fields.next().value ?? "",
        authorDate: fields.next().value ?? "",
        subject: fields.next().value ?? "",
        files: [],
      };
      commits.push(commit);
      statuses.clear();
      continue;
    }
    if (!commit || !field) continue;
    // Git separates the header from the first raw record with a newline.
    if (field.startsWith(":") || field.startsWith("\n:")) {
      const letter = field[field.lastIndexOf(" ") + 1];
      if (letter === "R" || letter === "C") fields.next();
      const path = fields.next().value;
      const status = mapNameStatusLetter(letter);
      if (path && status) statuses.set(path, status);
      continue;
    }
    const entry = readNumstatEntry(field, fields);
    if (entry?.stat) {
      const { path, stat } = entry;
      const status = statuses.get(path);
      commit.files.push({
        path,
        additions: stat.additions,
        deletions: stat.deletions,
        ...(status ? { status } : {}),
      });
    }
  }
  return commits;
}

// Returns commits reachable from HEAD that are not reachable from any remote ref.
async function getUnpushedCommitShas(cwd: string, context?: CheckoutContext): Promise<Set<string>> {
  const { stdout } = await runGitCommand(["rev-list", "HEAD", "--not", "--remotes"], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
    logger: context?.logger,
  });
  return new Set(
    stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean),
  );
}

async function getCheckoutCommitRecords({
  cwd,
  revision,
  maxCount,
}: CheckoutCommitLogInput): Promise<ParsedCheckoutCommit[]> {
  const args = [
    "log",
    revision,
    "--root",
    "--diff-merges=first-parent",
    // Signature diagnostics would prefix the NUL-delimited commit header.
    "--no-show-signature",
    "--no-relative",
    "-z",
    `--format=${COMMIT_LOG_FORMAT}`,
    "--raw",
    "--numstat",
    "-M",
  ];
  if (maxCount !== undefined) {
    args.splice(2, 0, `--max-count=${maxCount}`);
  }

  const result = await runGitCommand(args, { cwd, envOverlay: READ_ONLY_GIT_ENV });
  if (result.truncated) {
    throw new Error("Commit history exceeded the git output limit");
  }
  return parseCheckoutCommitRecords(result.stdout);
}

export interface CheckoutCommitsResult {
  baseRef: string | null;
  commits: CheckoutCommit[];
}

async function tryResolveCheckoutCommitsBaseRef(
  cwd: string,
  baseRef: string | null,
  currentBranch: string,
): Promise<SelectedBaseRef | null> {
  if (!baseRef) {
    return null;
  }
  const normalizedBaseRef = branchNameFromRef(baseRef);
  if (
    !normalizedBaseRef ||
    (!isQualifiedBranchRef(baseRef) && normalizedBaseRef === currentBranch)
  ) {
    return null;
  }
  try {
    return await resolveMostAheadBaseRef(cwd, baseRef);
  } catch (error) {
    if (isQualifiedBranchRef(baseRef)) {
      throw error;
    }
    return null;
  }
}

export async function listCheckoutCommits({
  cwd,
  context,
}: {
  cwd: string;
  context?: CheckoutContext;
}): Promise<CheckoutCommitsResult> {
  const currentBranch = await getCurrentBranch(cwd);
  if (!currentBranch) {
    return { baseRef: null, commits: [] };
  }

  const { resolvedBaseRef } = await resolveBaseRefForCwd(cwd, context);
  const normalizedBaseRef = resolvedBaseRef ? branchNameFromRef(resolvedBaseRef) : null;
  let comparisonBaseRef = await tryResolveCheckoutCommitsBaseRef(
    cwd,
    resolvedBaseRef,
    currentBranch,
  );
  if (!comparisonBaseRef && normalizedBaseRef && normalizedBaseRef !== currentBranch) {
    // Saved worktree metadata can outlive a renamed or deleted base branch.
    const runGit = getRunGitCommand(context);
    const { refsSnapshot, remotes } = await readCheckoutRefs({ cwd, runGit, context });
    comparisonBaseRef = await tryResolveCheckoutCommitsBaseRef(
      cwd,
      await resolveRepositoryDefaultBranch(cwd, runGit, {
        refsSnapshot,
        remotes,
      }),
      currentBranch,
    );
  }

  let workspaceRecords: ParsedCheckoutCommit[] = [];
  let baseRevision = "HEAD";
  if (comparisonBaseRef) {
    const [records, mergeBase] = await Promise.all([
      getCheckoutCommitRecords({ cwd, revision: `${comparisonBaseRef.ref}..HEAD` }),
      tryResolveMergeBase(cwd, comparisonBaseRef.ref),
    ]);
    workspaceRecords = records;
    baseRevision = mergeBase ?? "";
  }

  const baseRecords = baseRevision
    ? await getCheckoutCommitRecords({
        cwd,
        revision: baseRevision,
        maxCount: CHECKOUT_BASE_COMMIT_LIMIT,
      })
    : [];
  const records = [...workspaceRecords, ...baseRecords];
  if (records.length === 0) {
    return { baseRef: comparisonBaseRef?.name ?? null, commits: [] };
  }

  const unpushedShas = await getUnpushedCommitShas(cwd);
  const workspaceShas = new Set(workspaceRecords.map((record) => record.sha));

  const commits = records.map((record) => ({
    sha: record.sha,
    shortSha: record.shortSha,
    subject: record.subject,
    authorName: record.authorName,
    authorDate: record.authorDate,
    isOnRemote: !unpushedShas.has(record.sha),
    isOnBase: !workspaceShas.has(record.sha),
    files: record.files,
  }));

  return { baseRef: comparisonBaseRef?.name ?? null, commits };
}

const commitRenamesCache = new TTLCache<string, Promise<ReadonlyMap<string, string>>>({
  max: 100,
  ttl: 60_000,
  checkAgeOnGet: true,
});

function getCommitRenames(cwd: string, sha: string): Promise<ReadonlyMap<string, string>> {
  // Symbolic refs and abbreviated IDs can resolve to a different commit later.
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
    return readCommitRenames(cwd, sha);
  }
  const key = JSON.stringify([cwd, sha]);
  const cached = commitRenamesCache.get(key);
  if (cached) {
    return cached;
  }
  const lookup = readCommitRenames(cwd, sha).catch((error: unknown) => {
    if (commitRenamesCache.get(key) === lookup) {
      commitRenamesCache.delete(key);
    }
    throw error;
  });
  // Store the pending lookup too, so concurrent file requests share the scan.
  commitRenamesCache.set(key, lookup);
  return lookup;
}

// Discover renames across the commit before narrowing the patch to a file.
// --follow also detects copies, which would disagree with history's -M-only list.
async function readCommitRenames(cwd: string, sha: string): Promise<ReadonlyMap<string, string>> {
  const result = await runGitCommand(
    [
      "show",
      sha,
      "--format=",
      "--diff-merges=first-parent",
      "--name-status",
      "-z",
      "-M",
      "--diff-filter=R",
    ],
    { cwd, envOverlay: READ_ONLY_GIT_ENV },
  );
  if (result.truncated) {
    throw new Error("Commit renames exceeded the git output limit");
  }
  const renames = new Map<string, string>();
  const fields = result.stdout.split("\0");
  for (let index = 0; index + 2 < fields.length; index += 3) {
    renames.set(fields[index + 2]!, fields[index + 1]!);
  }
  return renames;
}

/**
 * Fetches the unified diff of a single file as introduced by one commit and
 * parses it into the same {@link ParsedDiffFile} shape the diff subscription
 * emits (so the client can reuse its existing renderer).
 *
 * Compares merge commits to their first parent, matching the linear history shown
 * in the explorer. The text is parsed and highlighted by
 * {@link parseAndHighlightDiff} — the exact parser the diff subscription uses.
 * Returns `null` when the file is absent from the commit or the change is
 * binary-only (no textual hunks). Throws on git failure (e.g. an unknown sha),
 * which the caller maps to a typed checkout error.
 */
// COMPAT(diffSubscription): added in v0.15.0, remove after 2027-05-06.
export async function getCommitFileDiff({
  cwd,
  sha,
  path,
  signal,
}: {
  cwd: string;
  sha: string;
  path: string;
  signal?: AbortSignal;
}): Promise<ParsedDiffFile | null> {
  const worktreeRoot = await requireGitWorktreeRoot(cwd);
  const renames = await getCommitRenames(worktreeRoot, sha);
  const oldPath = renames.get(path);
  const paths = oldPath === undefined ? [path] : [oldPath, path];
  const { stdout } = await runGitWithLiteralPaths(
    buildGitPatchArgs("show", [sha, "--format=", "--diff-merges=first-parent", "-M"]),
    paths,
    {
      cwd: worktreeRoot,
      envOverlay: READ_ONLY_GIT_ENV,
    },
  );

  if (stdout.trim().length === 0) {
    return null;
  }

  const parsedFiles = await parseAndHighlightDiff(stdout, worktreeRoot, {
    signal,
    getOldFileContent: (file) => readGitFileContentAtRef(worktreeRoot, `${sha}^`, file.path),
    getNewFileContent: (file) => readGitFileContentAtRef(worktreeRoot, sha, file.path),
  });

  // Including the rename source lets Git pair it with the destination. Select
  // the requested entry if another change also matches the source path.
  const file = parsedFiles.find((candidate) => candidate.path === path) ?? null;
  if (!file) {
    return null;
  }

  // Binary changes carry a "Binary files ... differ" marker and no hunks; there
  // is nothing textual to render, so report them as absent.
  if (file.hunks.length === 0 && /^Binary files .* differ$/m.test(stdout)) {
    return null;
  }

  return file;
}

export interface CheckoutShortstat {
  additions: number;
  deletions: number;
}

function parseCheckoutShortstat(text: string): CheckoutShortstat | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }

  let additions = 0;
  let deletions = 0;
  const addMatch = trimmed.match(/(\d+)\s+insertion/);
  if (addMatch) {
    additions = Number.parseInt(addMatch[1], 10);
  }
  const delMatch = trimmed.match(/(\d+)\s+deletion/);
  if (delMatch) {
    deletions = Number.parseInt(delMatch[1], 10);
  }

  if (additions === 0 && deletions === 0) {
    return null;
  }

  return { additions, deletions };
}

const UNTRACKED_SHORTSTAT_MAX_FILES = 500;

async function countUntrackedAdditions(
  cwd: string,
  context?: CheckoutContext,
  throwOnGitError = false,
): Promise<{ additions: number; complete: boolean }> {
  try {
    const { stdout } = await getRunGitCommand(context)(
      ["ls-files", "-z", "--others", "--exclude-standard"],
      {
        cwd,
        envOverlay: READ_ONLY_GIT_ENV,
      },
    );
    const files = stdout.split("\0").filter(Boolean);

    let additions = 0;
    for (const file of files.slice(0, UNTRACKED_SHORTSTAT_MAX_FILES)) {
      const absolutePath = resolve(cwd, file);
      try {
        const metadata = await statFile(absolutePath);
        if (metadata.size > PER_FILE_DIFF_MAX_BYTES) continue;
        if (await isLikelyBinaryFile(absolutePath)) continue;
        const content = await readFile(absolutePath, "utf-8");
        if (content.length === 0) continue;
        const normalized = content.replace(/\r\n/g, "\n");
        const lineCount = normalized.split("\n").length;
        additions += normalized.endsWith("\n") ? lineCount - 1 : lineCount;
      } catch {
        // Skip unreadable files.
      }
    }
    return { additions, complete: true };
  } catch (error) {
    if (throwOnGitError) {
      throw error;
    }
    return { additions: 0, complete: false };
  }
}

function handleShortstatGitError(error: unknown, throwOnGitError = false): null {
  if (throwOnGitError) {
    throw error;
  }
  return null;
}

async function resolveShortstatComparisonOid(
  facts: CheckoutSnapshotFacts | null | undefined,
  comparisonRef: string,
): Promise<string | null> {
  if (!facts?.isGit) {
    return null;
  }
  if (facts.comparisonBaseRef === comparisonRef) {
    return normalizeObjectId(facts.comparisonBaseOid);
  }
  return readFreshRefOidFromFacts(facts, comparisonRef);
}

async function resolveCheckoutMergeBase(input: {
  cwd: string;
  comparisonRef: string;
  facts?: CheckoutSnapshotFacts | null;
  context?: CheckoutContext;
  throwOnGitError?: boolean;
}): Promise<KnownMergeBase | null> {
  const { cwd, comparisonRef, facts, context, throwOnGitError } = input;
  const headOid = facts?.isGit ? normalizeObjectId(facts.headSha) : null;
  const comparisonBaseOid = await resolveShortstatComparisonOid(facts, comparisonRef);

  if (headOid && comparisonBaseOid) {
    if (headOid === comparisonBaseOid) {
      return { mergeBaseOid: headOid, headOid, comparisonRef, comparisonBaseOid };
    }
    const dirs = context?.metadataReader ? getValidatedGitDirsFromFacts(facts) : null;
    if (dirs && context?.metadataReader) {
      try {
        const mergeBaseOid = await context.metadataReader.readMergeBase({
          cwd,
          dirs,
          headOid,
          baseOid: comparisonBaseOid,
          runGit: getRunGitCommand(context),
        });
        return mergeBaseOid ? { mergeBaseOid, headOid, comparisonRef, comparisonBaseOid } : null;
      } catch (error) {
        return handleShortstatGitError(error, throwOnGitError);
      }
    }
  }

  try {
    const result = await getRunGitCommand(context)(["merge-base", "HEAD", comparisonRef], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      acceptExitCodes: [0, 1],
    });
    if (result.exitCode !== 0) {
      return null;
    }
    const mergeBaseOid = normalizeObjectId(result.stdout.trim());
    return mergeBaseOid ? { mergeBaseOid, headOid, comparisonRef, comparisonBaseOid } : null;
  } catch (error) {
    return handleShortstatGitError(error, throwOnGitError);
  }
}

async function resolveShortstatComparisonRefForCwd(
  cwd: string,
  context?: CheckoutContext,
): Promise<string | null> {
  if (context?.facts?.isGit === false) {
    return null;
  }
  if (!context?.facts?.isGit) {
    try {
      await requireGitRepo(cwd, context);
    } catch {
      return null;
    }
  }

  const facts = context?.facts;
  const localBaseRef = facts?.isGit
    ? facts.resolvedBaseRef
    : await getResolvedBaseRefForCwd(cwd, context);
  const currentBranch = facts?.isGit ? facts.currentBranch : await getCurrentBranch(cwd, context);
  return resolveShortstatComparisonRef({
    cwd,
    currentBranch,
    localBaseRef,
    facts,
    context,
  });
}

async function computeCheckoutShortstatAgainstMergeBase(input: {
  cwd: string;
  mergeBase: string;
  context?: CheckoutContext;
  hasUntracked?: boolean | Promise<boolean | undefined>;
  throwOnGitError?: boolean;
}): Promise<{ shortstat: CheckoutShortstat | null; complete: boolean }> {
  const { cwd, mergeBase, context, hasUntracked, throwOnGitError } = input;
  try {
    const untrackedPromise = (async (): Promise<{ additions: number; complete: boolean }> => {
      const resolvedHasUntracked = hasUntracked !== undefined ? await hasUntracked : undefined;
      if (resolvedHasUntracked === false) {
        return { additions: 0, complete: true };
      }
      return countUntrackedAdditions(cwd, context, throwOnGitError);
    })();

    const [{ stdout }, untracked] = await Promise.all([
      getRunGitCommand(context)(["diff", "--shortstat", mergeBase], {
        cwd,
        envOverlay: READ_ONLY_GIT_ENV,
      }),
      untrackedPromise,
    ]);

    const tracked = parseCheckoutShortstat(stdout);
    let shortstat: CheckoutShortstat | null = null;
    if (tracked) {
      shortstat = {
        additions: tracked.additions + untracked.additions,
        deletions: tracked.deletions,
      };
    } else if (untracked.additions > 0) {
      shortstat = { additions: untracked.additions, deletions: 0 };
    }
    return { shortstat, complete: untracked.complete };
  } catch (error) {
    return { shortstat: handleShortstatGitError(error, throwOnGitError), complete: false };
  }
}

async function isCleanAtMergeBase(
  facts: CheckoutSnapshotFacts | null | undefined,
  mergeBase: string,
  isDirty: boolean | Promise<boolean | undefined> | undefined,
): Promise<boolean> {
  if (isDirty === undefined || !facts?.isGit) {
    return false;
  }
  if (!isSameObjectId(facts.headSha, mergeBase)) {
    return false;
  }
  return (await isDirty) === false;
}

async function getCheckoutShortstatUncached(
  cwd: string,
  context?: CheckoutContext,
  options?: {
    throwOnGitError?: boolean;
    hasUntracked?: boolean | Promise<boolean | undefined>;
    isDirty?: boolean | Promise<boolean | undefined>;
  },
): Promise<CachedShortstatEntry> {
  const comparisonRef = await resolveShortstatComparisonRefForCwd(cwd, context);
  if (!comparisonRef) {
    return { shortstat: null, mergeBase: null };
  }

  const mergeBase = await resolveCheckoutMergeBase({
    cwd,
    comparisonRef,
    facts: context?.facts,
    context,
    throwOnGitError: options?.throwOnGitError,
  });
  if (
    !mergeBase ||
    (await isCleanAtMergeBase(context?.facts, mergeBase.mergeBaseOid, options?.isDirty))
  ) {
    return { shortstat: null, mergeBase };
  }

  const { shortstat, complete } = await computeCheckoutShortstatAgainstMergeBase({
    cwd,
    mergeBase: mergeBase.mergeBaseOid,
    context,
    hasUntracked: options?.hasUntracked,
    throwOnGitError: options?.throwOnGitError,
  });
  return { shortstat, mergeBase: complete ? mergeBase : null };
}

async function resolveShortstatComparisonRef(input: {
  cwd: string;
  currentBranch: string | null;
  localBaseRef: string | null;
  facts?: CheckoutSnapshotFacts | null;
  context?: CheckoutContext;
}): Promise<string | null> {
  const { cwd, currentBranch, localBaseRef, facts, context } = input;
  if (!currentBranch) {
    return null;
  }

  if (localBaseRef && currentBranch !== localBaseRef) {
    try {
      return facts?.isGit && facts.resolvedBaseRef === localBaseRef && facts.comparisonBaseRef
        ? facts.comparisonBaseRef
        : await resolveBestComparisonBaseRef(cwd, localBaseRef, context);
    } catch {
      return null;
    }
  }

  // On the base branch, count against the remote branch Changes compares with.
  const selected = facts?.isGit ? facts.comparisonBaseRef : null;
  if (
    selected &&
    branchNameFromRef(selected) === currentBranch &&
    (selected.startsWith("refs/remotes/") || selected.startsWith("origin/"))
  ) {
    return selected;
  }
  if (facts?.isGit && facts.hasOriginForCurrentBranch !== undefined) {
    return facts.hasOriginForCurrentBranch ? `refs/remotes/origin/${currentBranch}` : null;
  }
  const hasOrigin = await doesGitRefExist(cwd, `refs/remotes/origin/${currentBranch}`, context);
  return hasOrigin ? `origin/${currentBranch}` : null;
}

function getOrLoadCheckoutShortstat(
  cwd: string,
  context?: CheckoutContext,
  options?: CheckoutReadCacheOptions,
): Promise<CheckoutShortstat | null> {
  const cacheKey = getShortstatCacheKey(cwd);
  const onMergeBaseResolved = context?.onMergeBaseResolved;
  if (!options?.force) {
    const cached = shortstatCache.get(cacheKey);
    if (cached !== undefined) {
      onMergeBaseResolved?.(cached.mergeBase);
      return Promise.resolve(cached.shortstat);
    }

    const existing = shortstatInFlight.get(cacheKey);
    if (existing) {
      return existing.then((entry) => {
        onMergeBaseResolved?.(entry.mergeBase);
        return entry.shortstat;
      });
    }
  }

  const load = getCheckoutShortstatUncached(cwd, context, {
    hasUntracked: options?.hasUntracked,
    isDirty: options?.isDirty,
  })
    .then((entry) => {
      shortstatCache.set(cacheKey, entry);
      return entry;
    })
    .finally(() => {
      shortstatInFlight.delete(cacheKey);
    });

  shortstatInFlight.set(cacheKey, load);
  return load.then((entry) => {
    onMergeBaseResolved?.(entry.mergeBase);
    return entry.shortstat;
  });
}

export async function getCheckoutShortstat(
  cwd: string,
  context?: CheckoutContext,
  options?: CheckoutReadCacheOptions,
): Promise<CheckoutShortstat | null> {
  return getOrLoadCheckoutShortstat(cwd, context, options);
}

export interface CheckoutRefDerivedState {
  aheadBehind: AheadBehind | null;
  diffStat: CheckoutShortstat | null;
  upstreamStatus: UpstreamStatus;
}

function normalizeRemoteTrackingRef(ref: string): string {
  return ref.startsWith("refs/remotes/") ? ref.slice("refs/remotes/".length) : ref;
}

function checkoutFactsConfiguredRemoteRef(
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
): string | null {
  const trackedBranch = facts.branchMergeRef?.startsWith("refs/heads/")
    ? facts.branchMergeRef.slice("refs/heads/".length)
    : null;
  return facts.branchRemoteName && facts.branchRemoteName !== "." && trackedBranch
    ? `${facts.branchRemoteName}/${trackedBranch}`
    : null;
}

function getCheckoutRefMovement(
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
  movedRemoteRefs: ReadonlySet<string>,
): {
  baseMoved: boolean;
  comparisonRef: string | null;
  currentBranch: string | null;
  normalizedResolvedBase: string | null;
  upstreamMoved: boolean;
  upstreamRef: string | null;
} {
  const currentBranch = facts.currentBranch;
  const comparisonRef = facts.comparisonBaseRef;
  const normalizedMoves = new Set([...movedRemoteRefs].map(normalizeRemoteTrackingRef));
  const normalizedResolvedBase = facts.resolvedBaseRef
    ? branchNameFromRef(facts.resolvedBaseRef)
    : null;
  const shortstatRemoteRef =
    currentBranch && (!normalizedResolvedBase || normalizedResolvedBase === currentBranch)
      ? `origin/${currentBranch}`
      : null;
  const baseMoved = [facts.storedBaseRef, facts.resolvedBaseRef, comparisonRef, shortstatRemoteRef]
    .filter((ref): ref is string => Boolean(ref))
    .map(normalizeRemoteTrackingRef)
    .some((ref) => normalizedMoves.has(ref));
  const upstreamRef =
    configuredUpstreamRef(facts.upstreamStatus) ?? checkoutFactsConfiguredRemoteRef(facts);
  const upstreamMoved = upstreamRef
    ? normalizedMoves.has(normalizeRemoteTrackingRef(upstreamRef))
    : false;
  return {
    baseMoved,
    comparisonRef,
    currentBranch,
    normalizedResolvedBase,
    upstreamMoved,
    upstreamRef,
  };
}

async function refreshDerivedDiffStat(input: {
  cwd: string;
  currentBranch: string | null;
  freshFacts: Extract<CheckoutSnapshotFacts, { isGit: true }>;
  freshContext: CheckoutContext;
  currentDiffStat: CheckoutShortstat | null;
  previousKnownMergeBase?: KnownMergeBase | null;
}): Promise<{ diffStat: CheckoutShortstat | null; mergeBase: KnownMergeBase | null }> {
  const { cwd, currentBranch, freshFacts, freshContext, currentDiffStat, previousKnownMergeBase } =
    input;
  const shortstatComparisonRef = await resolveShortstatComparisonRef({
    cwd,
    currentBranch,
    localBaseRef: freshFacts.resolvedBaseRef,
    facts: freshFacts,
    context: freshContext,
  });
  if (!shortstatComparisonRef) {
    return { diffStat: null, mergeBase: null };
  }
  const nextMergeBase = await resolveCheckoutMergeBase({
    cwd,
    comparisonRef: shortstatComparisonRef,
    facts: freshFacts,
    context: freshContext,
    throwOnGitError: true,
  });
  if (!nextMergeBase) {
    return { diffStat: null, mergeBase: null };
  }
  const sameComparisonRef =
    previousKnownMergeBase !== null &&
    previousKnownMergeBase !== undefined &&
    previousKnownMergeBase.comparisonRef === shortstatComparisonRef;
  const sameHeadOid =
    sameComparisonRef && isSameObjectId(previousKnownMergeBase.headOid, nextMergeBase.headOid);
  const sameMergeBaseOid =
    sameHeadOid && isSameObjectId(nextMergeBase.mergeBaseOid, previousKnownMergeBase.mergeBaseOid);
  if (sameMergeBaseOid) {
    // Merge-base did not change (e.g. origin/main fast-forward), and neither HEAD nor
    // the working tree moved — preserve existing diffStat without running diff/ls-files.
    return { diffStat: currentDiffStat, mergeBase: nextMergeBase };
  }
  const { shortstat, complete } = await computeCheckoutShortstatAgainstMergeBase({
    cwd,
    mergeBase: nextMergeBase.mergeBaseOid,
    context: freshContext,
    throwOnGitError: true,
  });
  return { diffStat: shortstat, mergeBase: complete ? nextMergeBase : null };
}

async function resolveDerivedUpstreamStatus(input: {
  cwd: string;
  currentBranch: string;
  upstreamRef: string;
  comparisonRef: string | null;
  baseMoved: boolean;
  aheadBehind: AheadBehind | null;
  freshFacts: Extract<CheckoutSnapshotFacts, { isGit: true }>;
  context?: CheckoutContext;
}): Promise<UpstreamStatus> {
  const {
    cwd,
    currentBranch,
    upstreamRef,
    comparisonRef,
    baseMoved,
    aheadBehind,
    freshFacts,
    context,
  } = input;
  const normalizedUpstream = normalizeRemoteTrackingRef(upstreamRef);
  const normalizedComparison = comparisonRef ? normalizeRemoteTrackingRef(comparisonRef) : null;
  // The base count is null on the base branch itself, so it can only stand in for the
  // upstream count when the refresh produced one.
  let upstreamAheadBehind: AheadBehind | null;
  if (baseMoved && aheadBehind && normalizedComparison === normalizedUpstream) {
    upstreamAheadBehind = aheadBehind;
  } else {
    const freshUpstreamOid = await readFreshRefOidFromFacts(freshFacts, upstreamRef);
    upstreamAheadBehind = isSameObjectId(getBranchHeadOidFromFacts(freshFacts), freshUpstreamOid)
      ? { ahead: 0, behind: 0 }
      : await getAheadBehindForComparisonRef(cwd, upstreamRef, currentBranch, context);
  }
  if (!upstreamAheadBehind) {
    return { state: "unknown" };
  }
  return {
    state: "tracked",
    ref: configuredUpstreamRef(freshFacts.upstreamStatus) ?? `refs/remotes/${normalizedUpstream}`,
    aheadBehind: upstreamAheadBehind,
  };
}

async function refreshFactsComparisonBaseOid(
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
  baseMoved: boolean,
): Promise<Extract<CheckoutSnapshotFacts, { isGit: true }>> {
  if (!baseMoved) {
    return facts;
  }
  const comparisonBaseOid = await readFreshRefOidFromFacts(facts, facts.comparisonBaseRef);
  return { ...facts, comparisonBaseOid };
}

export async function getCheckoutRefDerivedState(
  cwd: string,
  facts: Extract<CheckoutSnapshotFacts, { isGit: true }>,
  current: Pick<CheckoutRefDerivedState, "aheadBehind" | "diffStat">,
  movedRemoteRefs: ReadonlySet<string>,
  context?: CheckoutContext,
): Promise<CheckoutRefDerivedState> {
  const {
    baseMoved,
    comparisonRef,
    currentBranch,
    normalizedResolvedBase,
    upstreamMoved,
    upstreamRef,
  } = getCheckoutRefMovement(facts, movedRemoteRefs);

  const freshFacts = await refreshFactsComparisonBaseOid(facts, baseMoved);
  const freshContext: CheckoutContext = { ...context, facts: freshFacts };

  const aheadBehind =
    baseMoved && currentBranch && freshFacts.resolvedBaseRef
      ? await getAheadBehind(cwd, freshFacts.resolvedBaseRef, currentBranch, freshContext)
      : current.aheadBehind;

  let diffStat = current.diffStat;
  let resolvedMergeBase: KnownMergeBase | null = context?.knownMergeBase ?? null;
  const shouldRefreshDiff =
    baseMoved || (upstreamMoved && currentBranch === normalizedResolvedBase);
  if (shouldRefreshDiff) {
    const refreshedDiff = await refreshDerivedDiffStat({
      cwd,
      currentBranch,
      freshFacts,
      freshContext,
      currentDiffStat: current.diffStat,
      previousKnownMergeBase: context?.knownMergeBase,
    });
    diffStat = refreshedDiff.diffStat;
    resolvedMergeBase = refreshedDiff.mergeBase;
  }

  const upstreamStatus =
    upstreamMoved && currentBranch && upstreamRef
      ? await resolveDerivedUpstreamStatus({
          cwd,
          currentBranch,
          upstreamRef,
          comparisonRef,
          baseMoved,
          aheadBehind,
          freshFacts,
          context,
        })
      : freshFacts.upstreamStatus;

  if (baseMoved) {
    context?.onComparisonBaseOidResolved?.(freshFacts.comparisonBaseOid ?? null);
  }
  context?.onMergeBaseResolved?.(resolvedMergeBase);

  return { aheadBehind, diffStat, upstreamStatus };
}

export interface CheckoutWorktreeState {
  isDirty: boolean;
  conflictedCount: number;
  diffStat: CheckoutShortstat | null;
}

export async function getCheckoutWorktreeState(
  cwd: string,
  context: CheckoutContext,
): Promise<CheckoutWorktreeState> {
  const statusPromise = readGitWorktreeDirtyState(cwd, getRunGitCommand(context), context.logger);
  // Handle rejections on the derived branch passed into getCheckoutShortstat so a failing
  // status command cannot trigger an unhandled rejection while Promise.all awaits both.
  const settledStatusPromise = statusPromise.then(
    (value) => value,
    () => null,
  );
  const expectedHeadSha = context.facts?.isGit ? context.facts.headSha : null;
  const [status, diffStat] = await Promise.all([
    statusPromise,
    getCheckoutShortstat(cwd, context, {
      force: true,
      hasUntracked: settledStatusPromise.then((value) => (value ? value.hasUntracked : undefined)),
      isDirty: settledStatusPromise.then((value) => {
        if (!value) {
          return undefined;
        }
        // If HEAD moved since facts were captured (or status lacked a valid OID), fail closed
        // so the clean-at-base shortcut never skips diffing against stale facts.
        if (!isSameObjectId(value.headOid, expectedHeadSha)) {
          return undefined;
        }
        return value.isDirty;
      }),
    }),
  ]);
  return { isDirty: status.isDirty, conflictedCount: status.conflictedCount, diffStat };
}

export function getCachedCheckoutShortstat(cwd: string): CheckoutShortstat | null | undefined {
  return shortstatCache.get(getShortstatCacheKey(cwd))?.shortstat;
}

export function warmCheckoutShortstatInBackground(
  cwd: string,
  context?: CheckoutContext,
  onComplete?: () => void,
): void {
  const cacheKey = getShortstatCacheKey(cwd);
  if (shortstatCache.get(cacheKey) !== undefined || shortstatInFlight.has(cacheKey)) {
    return;
  }

  void getOrLoadCheckoutShortstat(cwd, context)
    .then(() => {
      onComplete?.();
      return;
    })
    .catch(() => {
      // Non-critical: keep listing path resilient even if git commands fail.
    });
}

interface AppendStructuredTrackedDiffsInput {
  signal?: AbortSignal;
  cwd: string;
  trackedChanges: CheckoutFileChange[];
  trackedNumstatByPath: Map<string, FileStat>;
  trackedPlaceholderByPath: Map<string, { status: "binary" | "too_large"; stat: FileStat }>;
  trackedDiffText: string;
  refsForDiff: CheckoutDiffRefs;
  ignoreWhitespace: boolean;
  structured: StructuredDiffAccumulator;
  appendTrackedPlaceholderComment: (
    change: CheckoutFileChange,
    status: "binary" | "too_large",
  ) => void;
}

async function buildHighlightedTrackedDiffFile(input: {
  signal?: AbortSignal;
  cwd: string;
  change: CheckoutFileChange;
  parsedFile: ParsedDiffFile;
  refsForDiff: CheckoutDiffRefs;
  contents?: Map<string, string | null>;
}): Promise<ParsedDiffFile> {
  const { cwd, change, parsedFile, refsForDiff } = input;
  const refPath = change.oldPath ?? change.path;
  const [oldFileContent, newFileContent] = input.contents
    ? [
        change.isNew ? null : input.contents.get(`${refsForDiff.baseRef}:${refPath}`),
        refsForDiff.targetRef
          ? input.contents.get(`${refsForDiff.targetRef}:${change.path}`)
          : null,
      ]
    : await Promise.all([
        change.isNew ? null : readGitFileContentAtRef(cwd, refsForDiff.baseRef, refPath),
        refsForDiff.targetRef
          ? readGitFileContentAtRef(cwd, refsForDiff.targetRef, change.path)
          : null,
      ]);
  const highlightedFile = await highlightDiffWithFileContent(parsedFile, cwd, {
    signal: input.signal,
    oldFileContent,
    newFileContent,
  });
  return {
    ...highlightedFile,
    path: change.path,
    ...(change.oldPath ? { oldPath: change.oldPath } : {}),
    isNew: change.isNew,
    isDeleted: change.isDeleted,
    status: "ok",
  };
}

function isWhitespaceOnlyTrackedChange(input: {
  change: CheckoutFileChange;
  stat: FileStat;
  ignoreWhitespace: boolean;
}): boolean {
  const { change, stat, ignoreWhitespace } = input;
  return (
    ignoreWhitespace &&
    change.status.startsWith("M") &&
    (!stat || (!stat.isBinary && stat.additions === 0 && stat.deletions === 0))
  );
}

function readTrackedDiffContents(
  cwd: string,
  changes: CheckoutFileChange[],
  refs: CheckoutDiffRefs,
): Promise<Map<string, string | null> | null> {
  const specs: string[] = [];
  for (const change of changes) {
    if (!change.isNew) specs.push(`${refs.baseRef}:${change.oldPath ?? change.path}`);
    if (refs.targetRef) specs.push(`${refs.targetRef}:${change.path}`);
  }
  return readGitFileContents(cwd, specs);
}

async function appendStructuredTrackedDiffs(
  input: AppendStructuredTrackedDiffsInput,
): Promise<boolean> {
  const {
    cwd,
    trackedChanges,
    trackedNumstatByPath,
    trackedPlaceholderByPath,
    trackedDiffText,
    refsForDiff,
    ignoreWhitespace,
    structured,
    appendTrackedPlaceholderComment,
  } = input;

  const parsedTrackedFiles = trackedDiffText.length > 0 ? parseDiff(trackedDiffText) : [];
  const parsedTrackedByPath = new Map(parsedTrackedFiles.map((file) => [file.path, file]));

  for (let start = 0; start < trackedChanges.length; start += TRACKED_DIFF_BATCH_SIZE) {
    const changes = trackedChanges.slice(start, start + TRACKED_DIFF_BATCH_SIZE);
    const contents = await readTrackedDiffContents(
      cwd,
      changes.filter(
        (change) =>
          !trackedPlaceholderByPath.has(change.path) && parsedTrackedByPath.has(change.path),
      ),
      refsForDiff,
    );
    for (const change of changes) {
      const placeholder = trackedPlaceholderByPath.get(change.path);
      if (placeholder) {
        const file = buildPlaceholderParsedDiffFile(change, {
          status: placeholder.status,
          stat: placeholder.stat,
        });
        if (!appendStructuredFile(structured, file)) {
          return false;
        }
        appendTrackedPlaceholderComment(change, placeholder.status);
        continue;
      }

      const stat = trackedNumstatByPath.get(change.path) ?? null;
      const parsedFile = parsedTrackedByPath.get(change.path);
      if (parsedFile) {
        const file = await buildHighlightedTrackedDiffFile({
          signal: input.signal,
          cwd,
          change,
          parsedFile,
          refsForDiff,
          contents: contents ?? undefined,
        });
        if (!appendStructuredFile(structured, file)) {
          return false;
        }
        // Batched blobs remove the per-file I/O pause; keep serving other daemon work.
        await setImmediate();
        continue;
      }

      // `git diff -w --name-status` can still report a modified path even when the
      // whitespace-filtered patch and numstat are both empty. Skip emitting a
      // structured placeholder in that case so whitespace-only edits truly disappear.
      if (isWhitespaceOnlyTrackedChange({ change, stat, ignoreWhitespace })) {
        continue;
      }

      const file = {
        path: change.path,
        ...(change.oldPath ? { oldPath: change.oldPath } : {}),
        isNew: change.isNew,
        isDeleted: change.isDeleted,
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        hunks: [],
        status: "ok",
      } satisfies ParsedDiffFile;
      if (!appendStructuredFile(structured, file)) {
        return false;
      }
    }
  }

  return true;
}

interface ProcessUntrackedChangeInput {
  signal?: AbortSignal;
  cwd: string;
  change: CheckoutFileChange;
  ignoreWhitespace: boolean;
  includeStructured: boolean;
  structured: StructuredDiffAccumulator;
  appendDiff: (text: string) => void;
}

async function processUntrackedChange(input: ProcessUntrackedChangeInput): Promise<boolean> {
  const { cwd, change, ignoreWhitespace, includeStructured, structured, appendDiff } = input;
  const { text, truncated, stat } = await getUntrackedDiffText(cwd, change, ignoreWhitespace);

  if (!includeStructured) {
    if (stat?.isBinary) {
      appendDiff(`# ${change.path}: binary diff omitted\n`);
    } else if (truncated) {
      appendDiff(`# ${change.path}: diff too large omitted\n`);
    } else {
      appendDiff(text);
    }
    return true;
  }

  if (stat?.isBinary) {
    if (
      !appendStructuredFile(
        structured,
        buildPlaceholderParsedDiffFile(change, { status: "binary", stat }),
      )
    ) {
      return false;
    }
    appendDiff(`# ${change.path}: binary diff omitted\n`);
    return true;
  }

  if (truncated) {
    if (
      !appendStructuredFile(
        structured,
        buildPlaceholderParsedDiffFile(change, { status: "too_large", stat }),
      )
    ) {
      return false;
    }
    appendDiff(`# ${change.path}: diff too large omitted\n`);
    return true;
  }

  appendDiff(text);
  const parsed = await parseAndHighlightDiff(text, cwd, { signal: input.signal });
  const parsedFile =
    parsed[0] ??
    ({
      path: change.path,
      isNew: change.isNew,
      isDeleted: change.isDeleted,
      additions: stat?.additions ?? 0,
      deletions: stat?.deletions ?? 0,
      hunks: [],
    } satisfies ParsedDiffFile);

  const file = {
    ...parsedFile,
    path: change.path,
    isNew: change.isNew,
    isDeleted: change.isDeleted,
    status: "ok",
  } satisfies ParsedDiffFile;
  return appendStructuredFile(structured, file);
}

interface ProcessTrackedChangesInput {
  cwd: string;
  refsForDiff: CheckoutDiffRefs;
  trackedChanges: CheckoutFileChange[];
  ignoreWhitespace: boolean;
  appendDiff: (text: string) => void;
}

interface ProcessTrackedChangesResult {
  trackedNumstatByPath: Map<string, FileStat>;
  trackedPlaceholderByPath: Map<string, { status: "binary" | "too_large"; stat: FileStat }>;
  trackedDiffText: string;
}

async function processTrackedChanges(
  input: ProcessTrackedChangesInput,
): Promise<ProcessTrackedChangesResult> {
  const { cwd, refsForDiff, trackedChanges, ignoreWhitespace, appendDiff } = input;
  const trackedNumstatByPath =
    trackedChanges.length > 0
      ? await getTrackedNumstatByPath(cwd, refsForDiff, ignoreWhitespace)
      : new Map<string, FileStat>();
  const trackedDiffPaths: string[] = [];
  const trackedPlaceholderByPath = new Map<
    string,
    { status: "binary" | "too_large"; stat: FileStat }
  >();

  for (const change of trackedChanges) {
    const stat = trackedNumstatByPath.get(change.path) ?? null;
    if (stat?.isBinary) {
      trackedPlaceholderByPath.set(change.path, { status: "binary", stat });
      continue;
    }
    trackedDiffPaths.push(change.path);
  }

  let trackedDiffText = "";
  let trackedDiffBytes = 0;
  const oldPathByPath = new Map(
    trackedChanges
      .filter((change) => change.oldPath)
      .map((change) => [change.path, change.oldPath]),
  );
  for (let start = 0; start < trackedDiffPaths.length; start += TRACKED_DIFF_BATCH_SIZE) {
    const paths = trackedDiffPaths.slice(start, start + TRACKED_DIFF_BATCH_SIZE);
    // Rename/copy detection needs both paths.
    const ordinary = await getTrackedDiffTexts({
      cwd,
      refsForDiff,
      paths: paths.filter((path) => !oldPathByPath.has(path)),
      ignoreWhitespace,
    });
    const renamed = await Promise.all(
      paths
        .filter((path) => oldPathByPath.has(path))
        .map((path) =>
          getTrackedDiffTextForPath({
            cwd,
            refsForDiff,
            path,
            oldPath: oldPathByPath.get(path),
            ignoreWhitespace,
          }),
        ),
    );
    const byPath = new Map([...ordinary, ...renamed].map((file) => [file.path, file]));
    const trackedDiffs = paths.map((path) => byPath.get(path)!);

    for (const fileDiff of trackedDiffs) {
      if (fileDiff.truncated) {
        trackedPlaceholderByPath.set(fileDiff.path, {
          status: "too_large",
          stat: trackedNumstatByPath.get(fileDiff.path) ?? null,
        });
        continue;
      }
      const diffBytes = Buffer.byteLength(fileDiff.text, "utf8");
      if (trackedDiffBytes + diffBytes > TOTAL_DIFF_MAX_BYTES) {
        trackedPlaceholderByPath.set(fileDiff.path, {
          status: "too_large",
          stat: trackedNumstatByPath.get(fileDiff.path) ?? null,
        });
        continue;
      }
      trackedDiffBytes += diffBytes;
      trackedDiffText += fileDiff.text;
    }
  }
  appendDiff(trackedDiffText);

  return {
    trackedNumstatByPath,
    trackedPlaceholderByPath,
    trackedDiffText,
  };
}

async function resolveCheckoutDiffRefs(
  cwd: string,
  compare: CheckoutDiffCompare,
  context: CheckoutContext | undefined,
): Promise<CheckoutDiffRefs | null> {
  if (compare.mode === "uncommitted") {
    return { baseRef: "HEAD", includeUntracked: true };
  }
  const bestBaseRef = await resolveCheckoutDiffBase(cwd, compare, context);
  if (!bestBaseRef) return null;
  return {
    baseRef: (await tryResolveMergeBase(cwd, bestBaseRef)) ?? bestBaseRef,
    targetRef: compare.mode === "base" ? "HEAD" : undefined,
    includeUntracked: compare.mode === "all",
  };
}

export async function resolveCheckoutDiffBase(
  cwd: string,
  compare: CheckoutDiffCompare,
  context?: CheckoutContext,
): Promise<string | null> {
  if (compare.mode === "uncommitted") return "HEAD";
  const resolution = await resolveBaseRefForCwd(cwd, context);
  const baseRef = resolveOperationBaseRef({
    storedBaseRef: resolution.storedBaseRef,
    resolvedBaseRef: resolution.resolvedBaseRef,
    requestedBaseRef: compare.baseRef,
  });
  if (!baseRef) {
    return null;
  }
  return resolveBestComparisonBaseRef(cwd, exactComparisonBaseRef(resolution, baseRef));
}

// Git's working-tree diff ignores files absent from the index, even when they
// exist in the comparison tree. Restore those entries only in a private index.
export async function prepareAllChangesIndex(cwd: string, baseRef: string) {
  const untracked = await runGitCommand(["ls-files", "-z", "--others", "--exclude-standard"], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
  });
  const paths = untracked.stdout.split("\0").filter(Boolean);
  if (paths.length === 0) return null;
  let entries = "";
  for (let start = 0; start < paths.length; start += TRACKED_DIFF_BATCH_SIZE) {
    const result = await runGitWithLiteralPaths(
      ["ls-tree", "-r", "-z", baseRef],
      paths.slice(start, start + TRACKED_DIFF_BATCH_SIZE),
      { cwd, envOverlay: READ_ONLY_GIT_ENV },
    );
    entries += result.stdout;
  }
  if (!entries) return null;
  const snapshot = await snapshotComparisonIndex(cwd);
  try {
    await runGitCommand(["update-index", "-z", "--index-info"], {
      cwd,
      input: entries,
      envOverlay: { ...READ_ONLY_GIT_ENV, GIT_INDEX_FILE: snapshot.indexFile },
    });
    return snapshot;
  } catch (error) {
    await snapshot.cleanup();
    throw error;
  }
}

// write-tree rewrites its index. A private snapshot prevents an index read from
// invalidating the observation that requested it.
//
// Git re-reads a file whose stat matches its index entry only when the entry is
// not older than the index file ("racy git"). A fresh copy would be newer than
// every entry, so a same-size edit made in the tick the index was written would
// read as unchanged. The copy takes the source's mtime, read before copying and
// rounded down to the second, so it is never later than the source.
export async function snapshotComparisonIndex(cwd: string) {
  const directory = await mkdtemp(resolve(tmpdir(), "paseo-comparison-index-"));
  const indexFile = resolve(directory, "index");
  try {
    const index = await runGitCommand(["rev-parse", "--git-path", "index"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    const source = resolveGitRevParsePath(cwd, index.stdout);
    if (!source) throw new Error("Git did not return an index path");
    try {
      const { atime, mtimeMs } = await statFile(source);
      await copyFile(source, indexFile);
      await utimes(indexFile, atime, Math.floor(mtimeMs / 1000));
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
      await runGitCommand(["read-tree", "--empty"], {
        cwd,
        envOverlay: { ...READ_ONLY_GIT_ENV, GIT_INDEX_FILE: indexFile },
      });
    }
    return { indexFile, cleanup: () => rm(directory, { recursive: true, force: true }) };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export async function getCheckoutDiff(
  cwd: string,
  compare: CheckoutDiffCompare,
  context?: CheckoutContext,
  signal?: AbortSignal,
): Promise<CheckoutDiffResult> {
  cwd = await requireGitWorktreeRoot(cwd);

  const refsForDiff = await resolveCheckoutDiffRefs(cwd, compare, context);
  if (!refsForDiff) {
    return { diff: "" };
  }

  const index =
    compare.mode === "all" ? await prepareAllChangesIndex(cwd, refsForDiff.baseRef) : null;
  try {
    return await readCheckoutDiff(
      cwd,
      compare,
      {
        ...refsForDiff,
        indexEnv: index ? { GIT_INDEX_FILE: index.indexFile } : undefined,
      },
      signal,
    );
  } finally {
    await index?.cleanup();
  }
}

async function readCheckoutDiff(
  cwd: string,
  compare: CheckoutDiffCompare,
  refsForDiff: CheckoutDiffRefs,
  signal?: AbortSignal,
): Promise<CheckoutDiffResult> {
  const ignoreWhitespace = compare.ignoreWhitespace === true;
  let effectiveRefsForDiff = refsForDiff;
  let changes: CheckoutFileChange[];
  try {
    changes = await listCheckoutFileChanges(cwd, effectiveRefsForDiff, ignoreWhitespace);
  } catch (error) {
    if (!isUnbornHeadDiffError(error)) {
      throw error;
    }
    effectiveRefsForDiff = { ...refsForDiff, baseRef: EMPTY_TREE_OBJECT_ID };
    changes = await listCheckoutFileChanges(cwd, effectiveRefsForDiff, ignoreWhitespace);
  }
  changes.sort((a, b) => {
    if (a.path === b.path) return 0;
    return a.path < b.path ? -1 : 1;
  });

  const structured = createStructuredDiffAccumulator();
  let diffText = "";
  let diffBytes = 0;
  const appendDiff = (text: string) => {
    if (!text) return;
    if (diffBytes >= TOTAL_DIFF_MAX_BYTES) return;
    const buf = Buffer.from(text, "utf8");
    if (diffBytes + buf.length <= TOTAL_DIFF_MAX_BYTES) {
      diffText += text;
      diffBytes += buf.length;
      return;
    }
    const remaining = TOTAL_DIFF_MAX_BYTES - diffBytes;
    if (remaining > 0) {
      diffText += buf.subarray(0, remaining).toString("utf8");
      diffBytes = TOTAL_DIFF_MAX_BYTES;
    }
  };

  const trackedChanges = changes.filter((change) => !change.isUntracked);
  const untrackedChanges = changes.filter((change) => change.isUntracked === true);
  const trackedDiff = await processTrackedChanges({
    cwd,
    refsForDiff: effectiveRefsForDiff,
    trackedChanges,
    ignoreWhitespace,
    appendDiff,
  });

  const appendTrackedPlaceholderComment = (
    change: CheckoutFileChange,
    status: "binary" | "too_large",
  ) => {
    if (status === "binary") {
      appendDiff(`# ${change.path}: binary diff omitted\n`);
      return;
    }
    appendDiff(`# ${change.path}: diff too large omitted\n`);
  };

  if (compare.includeStructured) {
    const didAppendTrackedDiffs = await appendStructuredTrackedDiffs({
      signal,
      cwd,
      trackedChanges,
      trackedNumstatByPath: trackedDiff.trackedNumstatByPath,
      trackedPlaceholderByPath: trackedDiff.trackedPlaceholderByPath,
      trackedDiffText: trackedDiff.trackedDiffText,
      refsForDiff: effectiveRefsForDiff,
      ignoreWhitespace,
      structured,
      appendTrackedPlaceholderComment,
    });
    if (!didAppendTrackedDiffs) {
      return { diff: "", structured: [], diffTooLarge: true };
    }
  } else {
    for (const change of trackedChanges) {
      const placeholder = trackedDiff.trackedPlaceholderByPath.get(change.path);
      if (placeholder) {
        appendTrackedPlaceholderComment(change, placeholder.status);
      }
    }
  }

  for (const change of untrackedChanges) {
    if (diffBytes >= TOTAL_DIFF_MAX_BYTES) {
      break;
    }
    const didAppendUntrackedDiff = await processUntrackedChange({
      signal,
      cwd,
      change,
      ignoreWhitespace,
      includeStructured: compare.includeStructured === true,
      structured,
      appendDiff,
    });
    if (!didAppendUntrackedDiff) {
      return { diff: "", structured: [], diffTooLarge: true };
    }
  }

  if (compare.includeStructured) {
    return { diff: diffText, structured: structured.files };
  }
  return { diff: diffText };
}

/** What Git printed while doing what the user asked, without ANSI escapes. */
export interface GitOperationResult {
  output?: string;
}

export function commitChanges(
  cwd: string,
  options: { message: string; addAll?: boolean },
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  return runUserOperation(cwd, (deadline) =>
    commitChangesUnqueued(cwd, options, deadline, context),
  );
}

async function commitChangesUnqueued(
  cwd: string,
  options: { message: string; addAll?: boolean },
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  await requireGitRepo(cwd, context);
  const runGit = getRunGitCommand(context);
  // Staging a conflicted file marks it resolved, conflict markers included.
  if (await hasUnresolvedConflicts(cwd, context)) {
    throw new CheckoutConflictError("Resolve merge conflicts before committing.");
  }
  if (options.addAll ?? true) {
    await runGit(["add", "-A"], { cwd, ...deadline.nextCommand() });
  }
  const committed = await runGit(["commit", "-m", options.message], {
    cwd,
    ...deadline.nextCommand(),
  });
  return { output: formatGitOutput(committed) };
}

async function hasUnresolvedConflicts(cwd: string, context?: CheckoutContext): Promise<boolean> {
  // The whole checkout counts, wherever `cwd` is in it and whatever diff.relative says.
  const { exitCode } = await getRunGitCommand(context)(
    ["diff", "--cached", "--quiet", "--no-relative", "--diff-filter=U", "--"],
    { cwd, envOverlay: READ_ONLY_GIT_ENV, acceptExitCodes: [0, 1] },
  );
  return exitCode === 1;
}

export function createAndSwitchBranch(
  cwd: string,
  options: { newBranchName: string; baseBranch: string },
  context?: CheckoutContext,
): Promise<void> {
  // --no-track: a branch we create is not a continuation of its base, so it gets no
  // upstream. Without it git hands the new branch `origin/<base>` whenever the base is a
  // remote-tracking ref or branch.autoSetupMerge asks for inheritance, and every later
  // push then reads that upstream and lands the work on the default branch. The worktree
  // path makes the same promise with `git worktree add -b <branch> --no-track <base>`.
  const args = ["checkout", "-b", options.newBranchName, "--no-track", options.baseBranch];
  return runGitRepositoryOperation(cwd, async () => {
    await getRunGitCommand(context)(args, { cwd, timeout: 120_000 });
  });
}

export function pushStash(cwd: string, message: string, context?: CheckoutContext): Promise<void> {
  const args = ["stash", "push", "--include-untracked", "-m", message];
  return runGitRepositoryOperation(cwd, async () => {
    await getRunGitCommand(context)(args, { cwd, timeout: 120_000 });
  });
}

export function popStash(cwd: string, index: number, context?: CheckoutContext): Promise<void> {
  return runGitRepositoryOperation(cwd, async () => {
    await getRunGitCommand(context)(["stash", "pop", `stash@{${index}}`], {
      cwd,
      timeout: 120_000,
    });
  });
}

export async function commitAll(cwd: string, message: string): Promise<void> {
  await commitChanges(cwd, { message, addAll: true });
}

// Git checkout can remove a whole directory to restore a file, or remove a file
// to recreate a parent directory. Refuse before reset changes the index.
async function checkDiscardDeletions(
  runGit: RunGitCommand,
  cwd: string,
  pathspecs: string[],
): Promise<void> {
  const { stdout, truncated } = await runGit(
    [
      "--literal-pathspecs",
      "status",
      "--porcelain=v1",
      "-z",
      "--no-renames",
      "--untracked-files=no",
      "--",
      ...pathspecs,
    ],
    { cwd, timeout: DISCARD_CHANGES_TIMEOUT_MS, envOverlay: READ_ONLY_GIT_ENV },
  );
  if (truncated) throw new Error("Too many changes to check for conflicting paths.");
  for (const entry of stdout.split("\0")) {
    if (!entry.slice(0, 2).includes("D")) continue;
    const file = entry.slice(3);
    const parts = file.split("/");
    let path = cwd;
    for (const [index, part] of parts.entries()) {
      path = resolve(path, part);
      try {
        const stats = await lstat(path);
        const isParent = index < parts.length - 1;
        if (!isParent && stats.isDirectory()) {
          throw new Error(`Move the folder at "${file}" before restoring the file.`);
        }
        if (isParent && !stats.isDirectory()) {
          throw new Error(
            `Move "${parts.slice(0, index + 1).join("/")}" before restoring "${file}".`,
          );
        }
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") break;
        throw error;
      }
    }
  }
}

export function discardChanges(
  cwd: string,
  pathspecs: string[],
  context?: CheckoutContext,
): Promise<void> {
  return runGitRepositoryOperation(cwd, () => discardChangesUnqueued(cwd, pathspecs, context));
}

async function discardChangesUnqueued(
  cwd: string,
  pathspecs: string[],
  context?: CheckoutContext,
): Promise<void> {
  const worktreeRoot = await requireGitWorktreeRoot(cwd, context);
  if (pathspecs.length === 0) {
    return;
  }
  const runGit = getRunGitCommand(context);
  await checkDiscardDeletions(runGit, worktreeRoot, pathspecs);
  try {
    await runGit(["--literal-pathspecs", "reset", "-q", "HEAD", "--", ...pathspecs], {
      cwd: worktreeRoot,
      timeout: DISCARD_CHANGES_TIMEOUT_MS,
    });
  } catch {
    // Why: unborn HEAD has no commit for reset, so remove the paths directly from the index.
    await runGit(
      ["--literal-pathspecs", "rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...pathspecs],
      {
        cwd: worktreeRoot,
        timeout: DISCARD_CHANGES_TIMEOUT_MS,
      },
    );
  }
  // With everything unstaged, the remaining state is only worktree
  // modifications/deletions (restore from the index) and untracked files
  // (clean). Classify from porcelain so each path gets the command that
  // actually applies to it.
  const status = await runGit(
    [
      "--literal-pathspecs",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=normal",
      "--",
      ...pathspecs,
    ],
    {
      cwd: worktreeRoot,
      timeout: DISCARD_CHANGES_TIMEOUT_MS,
    },
  );
  const tracked: string[] = [];
  const untracked: string[] = [];
  const tokens = status.stdout.split("\0");
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.length < 4) {
      continue;
    }
    const state = token.slice(0, 2);
    const filePath = token.slice(3);
    if (state.startsWith("R") || state.startsWith("C")) {
      // Rename/copy entries carry the source path as the next NUL token.
      index += 1;
    }
    if (state === "??") {
      untracked.push(filePath);
      continue;
    }
    tracked.push(filePath);
  }
  if (tracked.length > 0) {
    await runGit(["--literal-pathspecs", "checkout", "-q", "--", ...tracked], {
      cwd: worktreeRoot,
      timeout: DISCARD_CHANGES_TIMEOUT_MS,
    });
  }
  if (untracked.length > 0) {
    await runGit(["--literal-pathspecs", "clean", "-fd", "-q", "--", ...untracked], {
      cwd: worktreeRoot,
      timeout: DISCARD_CHANGES_TIMEOUT_MS,
    });
  }
}

interface DetectMergeToBaseConflictInput {
  operationCwd: string;
  error: unknown;
  baseRef: string;
  currentBranch: string;
}

async function detectAndThrowMergeToBaseConflict(
  input: DetectMergeToBaseConflictInput,
): Promise<void> {
  const { operationCwd, error, baseRef, currentBranch } = input;
  const errorDetails =
    error instanceof Error
      ? `${error.message}\n${getErrorStderr(error)}\n${getErrorStdout(error)}`
      : String(error);
  try {
    const [unmergedOutput, lsFilesOutput, statusOutput] = await Promise.all([
      runGitCommand(["diff", "--name-only", "--diff-filter=U"], { cwd: operationCwd }),
      runGitCommand(["ls-files", "-u"], { cwd: operationCwd }),
      runGitCommand(["status", "--porcelain"], { cwd: operationCwd }),
    ]);
    const statusConflicts = statusOutput.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => /^(UU|AA|DD|AU|UA|UD|DU)\s/.test(line))
      .map((line) => line.slice(3).trim());
    const conflicts = [
      ...unmergedOutput.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      ...lsFilesOutput.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.split("\t").at(-1) ?? ""),
      ...statusConflicts,
    ].filter(Boolean);
    const conflictDetected =
      conflicts.length > 0 || /CONFLICT|Automatic merge failed/i.test(errorDetails);
    if (conflictDetected) {
      try {
        await runGitCommand(["merge", "--abort"], { cwd: operationCwd, timeout: 120_000 });
      } catch {
        // ignore
      }
      throw new MergeConflictError({
        baseRef,
        currentBranch,
        conflictFiles: conflicts.length > 0 ? conflicts : [],
        cause: error,
      });
    }
  } catch (innerError) {
    if (innerError instanceof MergeConflictError) {
      throw innerError;
    }
    // ignore detection failures
  }
}

export function mergeToBase(
  cwd: string,
  options: MergeToBaseOptions = {},
  context?: CheckoutContext,
): Promise<string> {
  return runUserOperation(cwd, (deadline) => mergeToBaseUnqueued(cwd, options, deadline, context));
}

async function mergeToBaseUnqueued(
  cwd: string,
  options: MergeToBaseOptions,
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<string> {
  await requireGitRepo(cwd);
  const currentBranch = await getCurrentBranch(cwd);
  const { storedBaseRef, resolvedBaseRef } = await resolveBaseRefForCwd(cwd, context);
  const baseRef = resolveOperationBaseRef({
    storedBaseRef,
    resolvedBaseRef,
    requestedBaseRef: options.baseRef,
  });
  if (!baseRef) {
    throw new Error("Unable to determine base branch for merge");
  }
  if (!currentBranch) {
    throw new Error("Unable to determine current branch for merge");
  }
  const normalizedBaseRef = await resolveMergeTargetBranch(cwd, baseRef);
  const currentWorktreeRoot = (await getWorktreeRoot(cwd, context)) ?? cwd;
  if (normalizedBaseRef === currentBranch) {
    throw new Error("Cannot merge a branch into itself");
  }

  const baseWorktree = await getWorktreePathForBranch(cwd, normalizedBaseRef);
  const operationCwd = baseWorktree ?? currentWorktreeRoot;
  const isSameCheckout = resolve(operationCwd) === resolve(currentWorktreeRoot);
  const originalBranch = await getCurrentBranch(operationCwd);
  const sourceRef = `refs/heads/${currentBranch}`;
  const mode = options.mode ?? "merge";
  try {
    await runGitCommand(["checkout", normalizedBaseRef], {
      cwd: operationCwd,
      ...deadline.nextCommand(),
    });
    if (mode === "squash") {
      await runGitCommand(["merge", "--squash", sourceRef], {
        cwd: operationCwd,
        ...deadline.nextCommand(),
      });
      const message =
        options.commitMessage ?? `Squash merge ${currentBranch} into ${normalizedBaseRef}`;
      await runGitCommand(["commit", "-m", message], {
        cwd: operationCwd,
        ...deadline.nextCommand(),
      });
    } else {
      await runGitCommand(["merge", sourceRef], { cwd: operationCwd, ...deadline.nextCommand() });
    }
  } catch (error) {
    await detectAndThrowMergeToBaseConflict({
      operationCwd,
      error,
      baseRef: normalizedBaseRef,
      currentBranch,
    });
    throw error;
  } finally {
    if (isSameCheckout && originalBranch && originalBranch !== normalizedBaseRef) {
      try {
        await runGitCommand(["checkout", originalBranch], {
          cwd: operationCwd,
          timeout: 120_000,
        });
      } catch {
        // ignore
      }
    }
  }
  return operationCwd;
}

export function mergeFromBase(
  cwd: string,
  options: MergeFromBaseOptions = {},
  context?: CheckoutContext,
): Promise<void> {
  return runUserOperation(cwd, (deadline) =>
    mergeFromBaseUnqueued(cwd, options, deadline, context),
  );
}

async function mergeFromBaseUnqueued(
  cwd: string,
  options: MergeFromBaseOptions,
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<void> {
  await requireGitRepo(cwd);
  const currentBranch = await getCurrentBranch(cwd);
  if (!currentBranch || currentBranch === "HEAD") {
    throw new Error("Unable to determine current branch for merge");
  }

  const resolution = await resolveBaseRefForCwd(cwd, context);
  const baseRef = resolveOperationBaseRef({
    storedBaseRef: resolution.storedBaseRef,
    resolvedBaseRef: resolution.resolvedBaseRef,
    requestedBaseRef: options.baseRef,
  });
  if (!baseRef) {
    throw new Error("Unable to determine base branch for merge");
  }

  const requireCleanTarget = options.requireCleanTarget ?? true;
  if (requireCleanTarget) {
    const { stdout } = await runGitCommand(["status", "--porcelain"], {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
    });
    if (stdout.trim().length > 0) {
      throw new Error("Working directory has uncommitted changes.");
    }
  }

  const bestBaseRef = await resolveMostAheadBaseRef(cwd, updateBaseRef(resolution, baseRef));
  if (bestBaseRef.ref === localBranchRef(currentBranch)) {
    return;
  }

  try {
    await runGitCommand(["merge", bestBaseRef.ref], { cwd, ...deadline.nextCommand() });
  } catch (error) {
    await detectAndThrowMergeFromBaseConflict({
      cwd,
      error,
      baseRef: bestBaseRef.name,
      currentBranch,
    });
    throw error;
  }
}

interface DetectMergeFromBaseConflictInput {
  cwd: string;
  error: unknown;
  baseRef: string;
  currentBranch: string;
}

async function detectAndThrowMergeFromBaseConflict(
  input: DetectMergeFromBaseConflictInput,
): Promise<void> {
  const { cwd, error, baseRef, currentBranch } = input;
  const errorDetails =
    error instanceof Error
      ? `${error.message}\n${getErrorStderr(error)}\n${getErrorStdout(error)}`
      : String(error);
  try {
    const [unmergedOutput, lsFilesOutput, statusOutput] = await Promise.all([
      runGitCommand(["diff", "--name-only", "--diff-filter=U"], { cwd }),
      runGitCommand(["ls-files", "-u"], { cwd }),
      runGitCommand(["status", "--porcelain"], { cwd }),
    ]);
    const statusConflicts = statusOutput.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .filter((line) => /^(UU|AA|DD|AU|UA|UD|DU)\s/.test(line))
      .map((line) => line.slice(3).trim());
    const conflicts = [
      ...unmergedOutput.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
      ...lsFilesOutput.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => line.split("\t").at(-1) ?? ""),
      ...statusConflicts,
    ].filter(Boolean);
    const conflictDetected =
      conflicts.length > 0 || /CONFLICT|Automatic merge failed/i.test(errorDetails);
    if (conflictDetected) {
      try {
        await runGitCommand(["merge", "--abort"], { cwd, timeout: 120_000 });
      } catch {
        // ignore
      }
      throw new MergeFromBaseConflictError({
        baseRef,
        currentBranch,
        conflictFiles: conflicts.length > 0 ? conflicts : [],
        cause: error,
      });
    }
  } catch (innerError) {
    if (innerError instanceof MergeFromBaseConflictError) {
      throw innerError;
    }
    // ignore detection failures
  }
}

export interface PullOptions {
  /** Rebase local commits onto the upstream. Otherwise Git's own pull configuration decides. */
  rebase?: boolean;
}

export function pullCurrentBranch(
  cwd: string,
  options: PullOptions = {},
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  return runUserOperation(cwd, (deadline) =>
    pullCurrentBranchUnqueued(cwd, options, deadline, context),
  );
}

async function pullCurrentBranchUnqueued(
  cwd: string,
  options: PullOptions & { expectedBranch?: string },
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  const gitDir = await resolveAbsoluteGitDir(cwd, context);
  if (!gitDir) throw new NotGitRepoError(cwd);
  // Pull failure cleanup must never abort a merge or rebase the user started.
  const pending = await readPullOperation(gitDir);
  if (pending) {
    throw new Error(`Finish or abort the current ${pending} before pulling.`);
  }
  const currentBranch = await getCurrentBranch(cwd, context, gitDir);
  if (!currentBranch || currentBranch === "HEAD") {
    throw new Error("Unable to determine current branch for pull");
  }
  if (options.expectedBranch !== undefined) {
    // Git pulls into whatever is checked out and cannot be told which branch that has to be.
    const storedBranchName = await readStoredBranchName(cwd, currentBranch, context);
    assertStillOnBranch(storedBranchName, options.expectedBranch);
  }
  // Git decides whether there is something to pull from. It does not need origin, and it can
  // pull some branches that have no upstream, as in a single-branch clone.
  const args = options.rebase ? ["pull", "--rebase"] : ["pull"];
  try {
    const pulled = await getRunGitCommand(context)(args, { cwd, ...deadline.nextCommand() });
    return { output: formatGitOutput(pulled) };
  } catch (error) {
    const operation = await readPullOperation(gitDir).catch(() => null);
    if (operation === "merge" || operation === "rebase") {
      const conflicted = await hasUnresolvedConflicts(cwd, context).catch(() => false);
      await getRunGitCommand(context)([operation, "--abort"], { cwd, timeout: 120_000 }).catch(
        () => undefined,
      );
      if (conflicted) {
        throw new CheckoutConflictError(
          "Pull stopped: remote changes conflict with local commits.",
          { cause: error },
        );
      }
    }
    throw error;
  }
}

// The remote `git pull` fetches a branch from when the branch has a configured upstream, which
// git names "." when the upstream is a local branch. Checkout status reports it so that clients
// offer Pull for any upstream, not only one on origin.
function resolvePullRemote(
  branchRemoteName: string | null,
  branchMergeRef: string | null,
): string | null {
  return branchMergeRef === null ? null : branchRemoteName;
}

export interface PushOptions {
  /** Replace the remote branch, but only when this branch has held everything in it. */
  forceWithLease?: boolean;
}

export function pushCurrentBranch(
  cwd: string,
  options: PushOptions = {},
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  return runUserOperation(cwd, (deadline) =>
    pushCurrentBranchUnqueued(cwd, options, deadline, context),
  );
}

async function pushCurrentBranchUnqueued(
  cwd: string,
  options: PushOptions,
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  await requireGitRepo(cwd, context);
  const storedBranchName = await readAttachedBranch(cwd, context);
  if (!storedBranchName) {
    throw new Error("Cannot push a detached HEAD. Finish the rebase or check out a branch first.");
  }
  // The status a client acted on can be older than the git configuration, so the destination is
  // resolved again before anything is sent.
  const target = await resolvePushTarget({ cwd, storedBranchName, context });
  if (target.kind === "refused") {
    throw new Error(target.reason);
  }
  const replaceableOid = options.forceWithLease
    ? await resolveReplaceableRemoteOid(
        cwd,
        storedBranchName,
        resolvePushDestination(target, storedBranchName),
        context,
      )
    : undefined;
  const branchOid = await readBranchOid(cwd, storedBranchName, context);
  return pushBranch(
    cwd,
    { storedBranchName, target, branchOid, expectedRemoteOid: replaceableOid },
    deadline,
    context,
  );
}

interface BranchPush {
  storedBranchName: string;
  target: PushTarget;
  /** The commit to send to a branch that has been published. */
  branchOid: string;
  /**
   * Git refuses the push unless the remote branch is at this commit, or absent when it is empty.
   * It also lifts Git's refusal to drop commits, so the caller has to know that none would be lost.
   */
  expectedRemoteOid?: string;
}

// HEAD can move to another commit or branch at any time, because people and tools use the checkout
// too. So this never reads HEAD: it sends the commit the caller decided on, or publishes the named
// branch.
async function pushBranch(
  cwd: string,
  { storedBranchName, target, branchOid, expectedRemoteOid }: BranchPush,
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  const destination = resolvePushDestination(target, storedBranchName);
  const { remoteName, headRef } = destination;
  const remoteRef = `refs/heads/${headRef}`;
  const lease =
    expectedRemoteOid === undefined ? [] : [`--force-with-lease=${remoteRef}:${expectedRemoteOid}`];
  if (target.kind === "publish") {
    // Git sets the upstream only when the source is a branch.
    return runPush(cwd, [...lease, "-u", remoteName, remoteRef], deadline, context);
  }
  const refspec = `${branchOid}:${remoteRef}`;
  const pushed = await runPush(cwd, [...lease, remoteName, refspec], deadline, context);
  if (target.kind === "configured") {
    await refreshTrackedRefAfterPush(cwd, storedBranchName, destination, branchOid, context);
  }
  return pushed;
}

async function readBranchOid(
  cwd: string,
  storedBranchName: string,
  context?: CheckoutContext,
): Promise<string> {
  const { stdout } = await getRunGitCommand(context)(
    ["rev-parse", "--verify", `${localBranchRef(storedBranchName)}^{commit}`],
    { cwd, envOverlay: READ_ONLY_GIT_ENV },
  );
  return stdout.trim();
}

/** The remote branch a push updates. */
interface PushDestination {
  remoteName: string;
  headRef: string;
}

function resolvePushDestination(target: PushTarget, storedBranchName: string): PushDestination {
  return {
    remoteName: target.remoteName,
    headRef: target.kind === "publish" ? storedBranchName : target.headRef,
  };
}

/** The remote-tracking ref of the remote branch and its commit. Null when Git keeps none. */
async function readPushDestinationRef(
  cwd: string,
  storedBranchName: string,
  destination: PushDestination,
  context?: CheckoutContext,
): Promise<{ ref: string; oid: string } | null> {
  // A pull request checkout can push through a remote that keeps no remote-tracking refs while
  // tracking the same branch through another.
  const tracking = await readBranchTracking(cwd, storedBranchName, context);
  const trackingRemote =
    (await findTrackingRemoteOfPushTarget(cwd, tracking, destination, context)) ??
    destination.remoteName;
  const ref = `refs/remotes/${trackingRemote}/${destination.headRef}`;
  const { stdout } = await getRunGitCommand(context)(
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    { cwd, envOverlay: READ_ONLY_GIT_ENV, acceptExitCodes: [0, 1] },
  );
  const oid = stdout.trim();
  return oid ? { ref, oid } : null;
}

/** The push would drop commits from the remote branch, or that branch is not where it was expected. */
class PushRejectedError extends Error {
  override name = "PushRejectedError";

  constructor(options?: ErrorOptions) {
    super("Push rejected: fetch and integrate remote changes before pushing again.", options);
  }
}

/**
 * The commit a force push may replace, which has to be one this branch has held. Empty when the
 * remote branch must not exist, because no remote-tracking ref has it.
 *
 * Background fetch moves the remote-tracking ref, so a bare --force-with-lease would drop commits
 * nobody here has looked at. --force-if-includes does not cover that: it reads the reflog of the
 * local branch named like the remote one, which can be another branch or none.
 */
async function resolveReplaceableRemoteOid(
  cwd: string,
  storedBranchName: string,
  destination: PushDestination,
  context?: CheckoutContext,
): Promise<string> {
  const remote = await readPushDestinationRef(cwd, storedBranchName, destination, context);
  if (remote && !(await hasBranchHeldCommit(cwd, storedBranchName, remote.oid, context))) {
    throw new PushRejectedError();
  }
  return remote?.oid ?? "";
}

// Whether the commit is, or ever was, part of the branch, going by its reflog.
async function hasBranchHeldCommit(
  cwd: string,
  storedBranchName: string,
  oid: string,
  context?: CheckoutContext,
): Promise<boolean> {
  const runGit = getRunGitCommand(context);
  const branchRef = localBranchRef(storedBranchName);
  const { stdout: tips } = await runGit(["reflog", "show", "--format=%H", branchRef, "--"], {
    cwd,
    envOverlay: READ_ONLY_GIT_ENV,
  });
  const held = [branchRef, ...tips.split("\n").filter(Boolean)];
  const { stdout: missing } = await runGit(
    ["rev-list", "--ignore-missing", "--max-count=1", "--stdin"],
    {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      input: [oid, ...held.map((tip) => `^${tip}`), ""].join("\n"),
    },
  );
  return missing.trim() === "";
}

// Git's reasons for refusing to move a remote branch that has commits this push would drop. A
// "[remote rejected]" comes from the server, as from a hook or branch protection, and is not one.
const PUSH_WOULD_DROP_COMMITS = /\[rejected\].*\((?:fetch first|non-fast-forward|stale info)\)/;

async function runPush(
  cwd: string,
  args: readonly string[],
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  try {
    const pushed = await getRunGitCommand(context)(["push", ...args], {
      cwd,
      ...deadline.nextCommand(),
      // Untranslated, so the rejection can be recognized. Hooks keep the host's own locale.
      envOverlay: { LANGUAGE: "en" },
    });
    return { output: formatGitOutput(pushed) };
  } catch (error) {
    if (error instanceof GitCommandError && PUSH_WOULD_DROP_COMMITS.test(error.stderr)) {
      throw new PushRejectedError({ cause: error });
    }
    throw error;
  }
}

/** Which remotes a fetch tried, and why some could not be reached. */
export interface RemoteFetchOutcome {
  attempted: readonly string[];
  failures: readonly { remote: string; error: unknown }[];
}

export interface CheckoutFetchOptions {
  /** Called as soon as the remotes have been tried, before anything acts on the result. */
  onFetched?: (outcome: RemoteFetchOutcome) => void;
}

/** What an operation did, in a few words, with what Git printed along the way. */
export interface GitOperationSummary extends GitOperationResult {
  summary: string;
}

/** Fetches every configured remote, as `git fetch --all --prune` does, in the host's own environment. */
export function fetchCheckoutRemotes(
  cwd: string,
  options: CheckoutFetchOptions = {},
  context?: CheckoutContext,
): Promise<GitOperationSummary> {
  return runUserOperation(cwd, async (deadline) => {
    await requireGitRepo(cwd, context);
    const remotes = await listFetchAllRemotes(cwd, context);
    const fetched = await fetchRemotesUnqueued(cwd, remotes, options, deadline, context);
    assertRemotesFetched(fetched);
    return {
      summary: fetched.output ? "Fetched new changes." : "Already up to date.",
      output: fetched.output,
    };
  });
}

type FetchedRemotes = RemoteFetchOutcome & GitOperationResult;

// One command per remote, so a remote that is gone is told apart from the ones that answered.
async function fetchRemotesUnqueued(
  cwd: string,
  remotes: readonly string[],
  options: CheckoutFetchOptions,
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<FetchedRemotes> {
  const runGit = getRunGitCommand(context);
  const attempted: string[] = [];
  const failures: { remote: string; error: unknown }[] = [];
  const outputs: (string | undefined)[] = [];
  try {
    for (const remote of remotes) {
      const limits = deadline.nextCommand();
      attempted.push(remote);
      try {
        outputs.push(
          formatGitOutput(await runGit(["fetch", "--prune", remote], { cwd, ...limits })),
        );
      } catch (error) {
        failures.push({ remote, error });
      }
    }
  } finally {
    options.onFetched?.({ attempted, failures });
  }
  return { attempted, failures, output: joinGitOutput(outputs) };
}

// `git fetch --all` leaves out the remotes configured with skipFetchAll. `needed` are fetched even so.
async function listFetchAllRemotes(
  cwd: string,
  context?: CheckoutContext,
  needed: readonly string[] = [],
): Promise<string[]> {
  const runGit = getRunGitCommand(context);
  const readOnly = { cwd, envOverlay: READ_ONLY_GIT_ENV };
  const [remotes, skipped] = await Promise.all([
    runGit(["remote"], readOnly),
    runGit(
      ["config", "--type=bool", "--get-regexp", "^remote\\..*\\.skip(fetchall|defaultupdate)$"],
      { ...readOnly, acceptExitCodes: [0, 1] },
    ),
  ]);
  const skippedRemotes = new Set(
    skipped.stdout
      .split("\n")
      .map((line) => /^remote\.(.*)\.skip(?:fetchall|defaultupdate) true$/.exec(line)?.[1]),
  );
  return remotes.stdout
    .split("\n")
    .filter((remote) => remote && (needed.includes(remote) || !skippedRemotes.has(remote)));
}

// Throws for the first remote in `needed` that could not be fetched. Every remote by default.
function assertRemotesFetched(outcome: RemoteFetchOutcome, needed = outcome.attempted): void {
  if (outcome.attempted.length === 0) {
    throw new RemoteFetchError("This repository has no remotes to fetch.");
  }
  const failed = outcome.failures.filter(({ remote }) => needed.includes(remote));
  if (failed.length > 0) {
    const names = failed.map(({ remote }) => `'${remote}'`).join(", ");
    throw new RemoteFetchError(`Could not fetch ${names}.`, { cause: failed[0].error });
  }
}

/**
 * Fetches, pulls when behind, then pushes when ahead or unpublished, as one turn in the
 * repository's queue. It stops before changing the checkout when it is not clean, or when the
 * remote changes are known to conflict. It never force pushes.
 */
export function syncCurrentBranch(
  cwd: string,
  options: CheckoutFetchOptions = {},
  context?: CheckoutContext,
): Promise<GitOperationSummary> {
  return runUserOperation(cwd, (deadline) =>
    syncCurrentBranchUnqueued(cwd, options, deadline, context),
  );
}

async function syncCurrentBranchUnqueued(
  cwd: string,
  options: CheckoutFetchOptions,
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<GitOperationSummary> {
  await requireGitRepo(cwd, context);
  const currentBranch = await getCurrentBranch(cwd, context);
  const branchName = currentBranch && (await readStoredBranchName(cwd, currentBranch, context));
  const branchRemotes = branchName ? await readBranchRemotes(cwd, branchName, context) : [];
  const remotes = await listFetchAllRemotes(cwd, context, branchRemotes);
  const fetched = await fetchRemotesUnqueued(cwd, remotes, options, deadline, context);
  // A remote this branch does not use cannot hold it back.
  assertRemotesFetched(fetched, branchRemotes);
  const before = await readSyncState(cwd, branchName, context);
  if (before.conflictedCount > 0) {
    throw new CheckoutConflictError("Resolve merge conflicts before syncing.");
  }
  if (before.isDirty) {
    throw new Error("Commit or discard local changes before syncing.");
  }
  if (before.upstream.state === "gone") {
    throw new Error(
      `Sync stopped: '${branchNameFromRef(before.upstream.ref)}' no longer exists on the remote.`,
    );
  }

  const outputs = [fetched.output];
  const behind = countCommits(before.upstream, "behind");
  if (behind !== 0) {
    const pulled = await pullForSync(cwd, before, deadline, context);
    outputs.push(pulled.output);
  }
  const after = behind === 0 ? before : await readSyncState(cwd, branchName, context);
  const { ahead, push } = await planSyncPush(cwd, after, context);
  if (ahead !== 0) {
    const pushed = await pushForSync(cwd, push, deadline, context);
    outputs.push(pushed.output);
  }
  return {
    summary: describeSync({ behind, ahead, published: after.upstream.state === "none" }),
    output: joinGitOutput(outputs),
  };
}

interface SyncState {
  storedBranchName: string;
  conflictedCount: number;
  isDirty: boolean;
  upstream: UpstreamStatus;
  pushTarget: PushTarget | PushRefusal;
}

/** The remotes the branch pulls from and pushes to. */
async function readBranchRemotes(
  cwd: string,
  storedBranchName: string,
  context?: CheckoutContext,
): Promise<string[]> {
  const [tracking, pushTarget] = await Promise.all([
    readBranchTracking(cwd, storedBranchName, context),
    resolvePushTarget({ cwd, storedBranchName, context }),
  ]);
  const remotes = [tracking.remoteName, pushTargetOrNull(pushTarget)?.remoteName ?? null];
  return remotes.filter((remote) => remote !== null);
}

// Sync is for the branch that was checked out when it started, so it stops when that changes.
function assertStillOnBranch(storedBranchName: string, startedOn: string | null): void {
  if (storedBranchName !== startedOn) {
    throw new Error(
      `Sync stopped: the checkout switched to '${storedBranchName}' in the meantime.`,
    );
  }
}

async function readSyncState(
  cwd: string,
  branchName: string | null,
  context?: CheckoutContext,
): Promise<SyncState> {
  const status = await readGitStatusPorcelainV2(cwd, getRunGitCommand(context), context?.logger);
  if (!status) {
    throw new Error("Unable to read the checkout before syncing.");
  }
  const storedBranchName = status.branchHead;
  if (!storedBranchName) {
    // Conflicts during a rebase leave HEAD detached, and they are the thing to fix first.
    if (status.conflictedCount > 0) {
      throw new CheckoutConflictError("Resolve merge conflicts before syncing.");
    }
    throw new Error("Check out a branch with at least one commit before syncing.");
  }
  assertStillOnBranch(storedBranchName, branchName);
  const [tracking, pushTarget] = await Promise.all([
    readBranchTracking(cwd, storedBranchName, context),
    resolvePushTarget({ cwd, storedBranchName, context }),
  ]);
  const upstream = resolveUpstreamStatusFromStatusAndRefs({
    status,
    forEachRefUpstream: null,
    storedBranchName,
    hasConfiguredUpstream: tracking.remoteName !== null && tracking.mergeRef !== null,
    branchRemoteName: tracking.remoteName,
    branchMergeRef: tracking.mergeRef,
  });
  return {
    storedBranchName,
    conflictedCount: status.conflictedCount,
    isDirty: status.isDirty,
    upstream,
    pushTarget,
  };
}

interface SyncPush {
  /** How many commits it would send. Null when only trying will tell. */
  ahead: number | null;
  push: BranchPush | PushRefusal;
}

// What a push would send need not be what the branch is ahead of its upstream by: the two can be
// different remote branches.
async function planSyncPush(
  cwd: string,
  { storedBranchName, upstream, pushTarget: target }: SyncState,
  context?: CheckoutContext,
): Promise<SyncPush> {
  if (target.kind === "refused") {
    return { ahead: countCommits(upstream, "ahead"), push: target };
  }
  const branchOid = await readBranchOid(cwd, storedBranchName, context);
  const push: BranchPush = { storedBranchName, target, branchOid };
  if (target.kind === "publish") {
    return { ahead: null, push };
  }
  const destination = resolvePushDestination(target, storedBranchName);
  const remote = await readPushDestinationRef(cwd, storedBranchName, destination, context);
  if (remote === null) {
    return { ahead: null, push };
  }
  // Counted between the exact commits of the push, since a fetch by another tool can have moved the
  // remote-tracking ref after the status was read.
  const { stdout } = await getRunGitCommand(context)(
    ["rev-list", "--left-right", "--count", `${remote.oid}...${branchOid}`],
    { cwd, envOverlay: READ_ONLY_GIT_ENV },
  );
  const [behind, ahead] = stdout.trim().split(/\s+/).map(Number);
  // A fetch can leave the upstream's remote-tracking ref behind, as when the remote's fetch rules
  // exclude that branch. Expecting its commit makes Git refuse to bring back a branch that is gone.
  const isUpstream = upstream.state === "tracked" && upstream.ref === remote.ref;
  if (isUpstream && behind === 0) {
    return { ahead, push: { ...push, expectedRemoteOid: remote.oid } };
  }
  return { ahead, push };
}

async function pushForSync(
  cwd: string,
  push: BranchPush | PushRefusal,
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  if ("reason" in push) {
    throw new Error(push.reason);
  }
  try {
    return await pushBranch(cwd, push, deadline, context);
  } catch (error) {
    if (push.expectedRemoteOid !== undefined && error instanceof PushRejectedError) {
      throw new Error("Sync stopped: the remote branch was changed or deleted.", { cause: error });
    }
    throw error;
  }
}

// Null when Git keeps no remote-tracking ref for the upstream, so only trying will tell.
function countCommits(upstream: UpstreamStatus, side: "ahead" | "behind"): number | null {
  switch (upstream.state) {
    case "tracked":
      return upstream.aheadBehind[side];
    case "none":
      return side === "ahead" ? null : 0;
    case "gone":
    case "unknown":
      return null;
  }
}

async function pullForSync(
  cwd: string,
  { storedBranchName, upstream }: SyncState,
  deadline: UserOperationDeadline,
  context?: CheckoutContext,
): Promise<GitOperationResult> {
  const conflicts =
    upstream.state === "tracked" ? await predictMergeConflicts(cwd, upstream.ref, context) : null;
  const message = "Sync stopped: pulling remote changes would conflict with local commits.";
  if (conflicts) {
    throw new CheckoutConflictError(message, { cause: conflicts });
  }
  try {
    return await pullCurrentBranchUnqueued(
      cwd,
      { expectedBranch: storedBranchName },
      deadline,
      context,
    );
  } catch (error) {
    // Older Git cannot predict conflicts, and a rebase can hit some that a merge would not.
    if (error instanceof CheckoutConflictError) {
      throw new CheckoutConflictError(message, { cause: error });
    }
    throw error;
  }
}

/**
 * Merges in memory, without touching the checkout, and returns Git's report when that conflicts.
 * Null when it is clean or Git cannot say: before 2.38, or for histories it will not merge.
 */
async function predictMergeConflicts(
  cwd: string,
  ref: string,
  context?: CheckoutContext,
): Promise<GitCommandError | null> {
  if (!isGitVersionAtLeast(await readGitVersion(), [2, 38])) {
    return null;
  }
  const merged = await getRunGitCommand(context)(
    ["merge-tree", "--write-tree", "--name-only", "--messages", "HEAD", ref],
    { cwd, envOverlay: READ_ONLY_GIT_ENV, acceptExitCodes: [0, 1, 128] },
  );
  // A conflict report starts with the merged tree. Exit 1 without one is a different failure.
  const [tree, ...report] = merged.stdout.split("\n");
  if (merged.exitCode !== 1 || !parseObjectId(tree)) {
    return null;
  }
  return new GitCommandError("Remote changes conflict with local commits.", {
    stdout: report.join("\n"),
    stderr: merged.stderr,
  });
}

function describeSync(done: {
  behind: number | null;
  ahead: number | null;
  published: boolean;
}): string {
  if (done.published) {
    return "Published the branch.";
  }
  if (done.behind === null || done.ahead === null) {
    return "Synced with the remote.";
  }
  const steps: string[] = [];
  if (done.behind > 0) steps.push(`Pulled ${describeCommitCount(done.behind)}.`);
  if (done.ahead > 0) steps.push(`Pushed ${describeCommitCount(done.ahead)}.`);
  return steps.join(" ") || "Already up to date.";
}

function describeCommitCount(count: number): string {
  return count === 1 ? "1 commit" : `${count} commits`;
}

// A branch with no upstream on a remote is published here.
const PUBLISH_REMOTE = "origin";

// Where Push sends the current branch. In a checkout that has origin, in order: the branch's push
// remote with a HEAD push refspec, then its upstream, then origin under the branch's own name,
// which sets the upstream. Without origin, see resolvePushWithoutOrigin. Checkout status reports
// the remote of this target, so the Push offer and the push cannot disagree.
export type PushTarget =
  | { kind: "configured"; remoteName: string; headRef: string }
  | { kind: "upstream"; remoteName: string; headRef: string }
  | { kind: "publish"; remoteName: typeof PUBLISH_REMOTE };

// Push has nowhere to send the branch. The reason is written for the user.
interface PushRefusal {
  kind: "refused";
  reason: string;
}

function pushTargetOrNull(resolved: PushTarget | PushRefusal | null): PushTarget | null {
  return resolved === null || resolved.kind === "refused" ? null : resolved;
}

interface ResolvePushTargetInput {
  cwd: string;
  storedBranchName: string;
  // Known by the caller. Looked up when absent.
  paseoWorktree?: PaseoWorktreeForCwd;
  context?: CheckoutContext;
}

async function resolvePushTarget(input: ResolvePushTargetInput): Promise<PushTarget | PushRefusal> {
  const { cwd, storedBranchName, context } = input;
  if ((await getOriginRemoteUrl(cwd, context)) === null) {
    return resolvePushWithoutOrigin(input);
  }
  const configured = await getCurrentBranchConfiguredPushTarget(cwd, storedBranchName, context);
  if (configured) {
    return { kind: "configured", ...configured };
  }
  // In a checkout that has origin, Push has always followed the upstream, whatever the upstream
  // branch is called.
  const upstream = await getCurrentBranchUpstreamPushTarget(cwd, storedBranchName, context);
  if (upstream) {
    return { kind: "upstream", ...upstream };
  }
  return resolvePublish(input);
}

// Without origin, Push follows the upstream only when the upstream branch has the branch's own
// name and plain `git push` would update that same branch. A differently named upstream is often
// a shared base branch, as with `feature` tracking `upstream/main`. Git's own push settings
// (branch.<name>.pushRemote, remote.pushDefault, remote.<name>.push, push.default) can send the
// branch elsewhere, and then the push is left to the user.
async function resolvePushWithoutOrigin(
  input: ResolvePushTargetInput,
): Promise<PushTarget | PushRefusal> {
  const { cwd, storedBranchName, context } = input;
  const paseoWorktree = input.paseoWorktree ?? (await getPaseoWorktreeForCwd(cwd, { context }));
  if (paseoWorktree.isPaseoOwnedWorktree) {
    // Paseo writes this configuration for a PR checkout, so its push reaches the PR's branch.
    const configured = await getCurrentBranchConfiguredPushTarget(cwd, storedBranchName, context);
    if (configured) {
      return { kind: "configured", ...configured };
    }
  }
  const upstream = await getCurrentBranchUpstreamPushTarget(cwd, storedBranchName, context);
  if (!upstream) {
    return { kind: "refused", reason: `Remote '${PUBLISH_REMOTE}' is not configured.` };
  }
  const upstreamName = `${upstream.remoteName}/${upstream.headRef}`;
  if (upstream.headRef !== storedBranchName) {
    return {
      kind: "refused",
      reason: `Push did not send '${storedBranchName}' to '${upstreamName}' because the branch names differ. Push it from a terminal instead.`,
    };
  }
  const gitPushUpdatesUpstream = await doesGitPushUpdateUpstream({
    cwd,
    storedBranchName,
    upstreamRemoteName: upstream.remoteName,
    context,
  });
  if (!gitPushUpdatesUpstream) {
    return {
      kind: "refused",
      reason: `Push did not send '${storedBranchName}' to '${upstreamName}' because Git's push settings do not confirm that destination. Push it from a terminal instead.`,
    };
  }
  return { kind: "upstream", ...upstream };
}

// Whether plain `git push` on this branch updates the branch's upstream. Git resolves its push
// destination from its own settings and reports none when it cannot name a single one. The
// remote is compared by name as well, because two remotes can map onto one remote-tracking ref.
// Matching mode is left to the user: Git then sends the branch only when the remote still has
// it, and the checkout's remote-tracking refs can outlive a branch deleted on the remote.
async function doesGitPushUpdateUpstream(input: {
  cwd: string;
  storedBranchName: string;
  upstreamRemoteName: string;
  context?: CheckoutContext;
}): Promise<boolean> {
  if ((await getGitConfigValue(input.cwd, "push.default", input.context)) === "matching") {
    return false;
  }
  try {
    const { stdout } = await getRunGitCommand(input.context)(
      [
        "for-each-ref",
        "--format=%(push:remotename)%00%(push)%00%(upstream)",
        `refs/heads/${input.storedBranchName}`,
      ],
      { cwd: input.cwd, envOverlay: READ_ONLY_GIT_ENV },
    );
    const [pushRemoteName, pushRef, upstreamRef] = stdout.trim().split("\0");
    return (
      pushRemoteName === input.upstreamRemoteName && Boolean(pushRef) && pushRef === upstreamRef
    );
  } catch {
    return false;
  }
}

// Publishing sends the branch to origin. A regular checkout needs git to push the branch there
// too, so that a fork setup is not published to origin. Paseo worktrees always publish to origin.
async function resolvePublish(input: ResolvePushTargetInput): Promise<PushTarget | PushRefusal> {
  const { cwd, storedBranchName, context } = input;
  const publish: PushTarget = { kind: "publish", remoteName: PUBLISH_REMOTE };
  const [branchRemoteName, branchMergeRef] = await Promise.all([
    getGitConfigValue(cwd, `branch.${storedBranchName}.remote`, context),
    getGitConfigValue(cwd, `branch.${storedBranchName}.merge`, context),
  ]);
  // A branch with a configured upstream gets here when that upstream is not a remote branch, as
  // when it tracks a local branch. It goes to origin as before.
  if (branchRemoteName !== null && branchMergeRef !== null) {
    return publish;
  }
  const paseoWorktree = input.paseoWorktree ?? (await getPaseoWorktreeForCwd(cwd, { context }));
  if (paseoWorktree.isPaseoOwnedWorktree) {
    return publish;
  }
  const gitPushRemote = await readGitPushRemote({
    cwd,
    storedBranchName,
    branchRemoteName,
    context,
  });
  if (gitPushRemote !== PUBLISH_REMOTE) {
    return {
      kind: "refused",
      reason: `Git is set to push this branch to '${gitPushRemote}', so Push did not publish it to '${PUBLISH_REMOTE}'. Push it from a terminal instead.`,
    };
  }
  return publish;
}

async function getCurrentBranchConfiguredPushTarget(
  cwd: string,
  currentBranch: string,
  context?: CheckoutContext,
): Promise<{ remoteName: string; headRef: string } | null> {
  const remoteName = await getGitConfigValue(cwd, `branch.${currentBranch}.pushRemote`, context);
  const pushRefspec = remoteName
    ? await getGitConfigValue(cwd, `remote.${remoteName}.push`, context)
    : null;
  const headRef = parseHeadPushRefspec(pushRefspec);
  if (!remoteName || !headRef) {
    return null;
  }
  const remoteUrl = await getGitConfigValue(cwd, `remote.${remoteName}.url`, context);
  return remoteUrl ? { remoteName, headRef } : null;
}

interface BranchTracking {
  remoteName: string | null;
  mergeRef: string | null;
}

async function readBranchTracking(
  cwd: string,
  storedBranchName: string,
  context?: CheckoutContext,
): Promise<BranchTracking> {
  const [remoteName, mergeRef] = await Promise.all([
    getGitConfigValue(cwd, `branch.${storedBranchName}.remote`, context),
    getGitConfigValue(cwd, `branch.${storedBranchName}.merge`, context),
  ]);
  return { remoteName, mergeRef };
}

async function refreshTrackedRefAfterPush(
  cwd: string,
  storedBranchName: string,
  pushed: PushDestination,
  pushedOid: string,
  context?: CheckoutContext,
): Promise<void> {
  const tracking = await readBranchTracking(cwd, storedBranchName, context);
  if (!tracking.remoteName && !tracking.mergeRef) {
    if (!(await updateRemoteTrackingRef(cwd, pushed, pushedOid, context))) {
      return;
    }
    const runGit = getRunGitCommand(context);
    await runGit(["config", `branch.${storedBranchName}.remote`, pushed.remoteName], { cwd });
    await runGit(["config", `branch.${storedBranchName}.merge`, `refs/heads/${pushed.headRef}`], {
      cwd,
    });
    return;
  }
  const trackingRemote = await findTrackingRemoteOfPushTarget(cwd, tracking, pushed, context);
  if (trackingRemote) {
    await updateRemoteTrackingRef(
      cwd,
      { remoteName: trackingRemote, headRef: pushed.headRef },
      pushedOid,
      context,
    );
  }
}

// The remote the branch's upstream is on, when that upstream is the very branch `target` pushes to.
async function findTrackingRemoteOfPushTarget(
  cwd: string,
  tracking: BranchTracking,
  target: PushDestination,
  context?: CheckoutContext,
): Promise<string | null> {
  if (!tracking.remoteName || parseBranchMergeHeadRef(tracking.mergeRef) !== target.headRef) {
    return null;
  }
  const [trackingRemotePushUrl, targetPushUrl] = await Promise.all([
    getGitRemotePushUrl(cwd, tracking.remoteName, context),
    getGitRemotePushUrl(cwd, target.remoteName, context),
  ]);
  return trackingRemotePushUrl && trackingRemotePushUrl === targetPushUrl
    ? tracking.remoteName
    : null;
}

async function updateRemoteTrackingRef(
  cwd: string,
  { remoteName, headRef }: PushDestination,
  oid: string,
  context?: CheckoutContext,
): Promise<boolean> {
  const runGit = getRunGitCommand(context);
  const trackingRef = `refs/remotes/${remoteName}/${headRef}`;
  const checkRef = await runGit(["check-ref-format", trackingRef], {
    cwd,
    acceptExitCodes: [0, 1],
  });
  if (checkRef.exitCode !== 0) {
    return false;
  }
  await runGit(["update-ref", trackingRef, oid], { cwd, timeout: 120_000 });
  return true;
}

async function getCurrentBranchUpstreamPushTarget(
  cwd: string,
  currentBranch: string,
  context?: CheckoutContext,
): Promise<{ remoteName: string; headRef: string } | null> {
  const remoteName = await getGitConfigValue(cwd, `branch.${currentBranch}.remote`, context);
  const mergeRef = remoteName
    ? await getGitConfigValue(cwd, `branch.${currentBranch}.merge`, context)
    : null;
  const headRef = parseBranchMergeHeadRef(mergeRef);
  if (!remoteName || !headRef) {
    return null;
  }
  const remoteUrl = await getGitConfigValue(cwd, `remote.${remoteName}.url`, context);
  return remoteUrl ? { remoteName, headRef } : null;
}

function parseHeadPushRefspec(refspec: string | null): string | null {
  const prefix = "HEAD:refs/heads/";
  const normalized = refspec?.trim().replace(/^\+/, "");
  if (!normalized?.startsWith(prefix)) {
    return null;
  }
  const headRef = normalized.slice(prefix.length).trim();
  return headRef.length > 0 ? headRef : null;
}

export interface CreatePullRequestOptions {
  approvedTarget?: ApprovedPullRequestTarget;
  approvedApiHost?: string;
  approvedRepositoryUrl?: string;
  approvedOriginConfig?: Array<[string, string]>;
  approvedPushUrls?: string[];
  approvedHeadSha?: string;
  title: string;
  body?: string;
  base?: string;
  head?: string;
  draft?: boolean;
}

export interface PullRequestStatus {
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
  checksStatus?: ChecksStatus;
  reviewDecision?: ReviewDecision;
  forgeSpecific?: ForgeSpecificStatusFacts;
}

export interface PullRequestStatusResult {
  status: PullRequestStatus | null;
  /** Why forge features are (un)available — drives the onboarding callout. */
  authState: ForgeAuthState;
  /** Kept in sync with {@link authState} for back-compat; true iff authenticated. */
  githubFeaturesEnabled: boolean;
}

function buildPullRequestStatusResult(
  status: PullRequestStatus | null,
  authState: ForgeAuthState,
): PullRequestStatusResult {
  return { status, authState, githubFeaturesEnabled: authState === "authenticated" };
}

/** True for the CLI-missing / authentication errors of any supported forge. */
export function isForgeAuthError(error: unknown): boolean {
  return error instanceof ForgeCliMissingError || error instanceof ForgeAuthenticationError;
}

/**
 * Map a forge CLI failure to an auth state. A missing-CLI error means the user
 * must install the tool; anything else surfaced as an auth probe failure means
 * they must sign in.
 */
export function forgeAuthStateFromError(error: unknown): ForgeAuthState {
  if (error instanceof ForgeCliMissingError) {
    return "cli_missing";
  }
  return "unauthenticated";
}

export type PullRequestCheck = ForgePullRequestCheck;

export type ChecksStatus = "none" | "pending" | "success" | "failure";

export type ReviewDecision = "approved" | "changes_requested" | "pending" | null;

function approvedPushConfigEnv(config: Array<[string, string]>): Record<string, string> {
  const offset = Number(process.env.GIT_CONFIG_COUNT ?? "0");
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(offset + config.length) };
  for (const [index, [key, value]] of config.entries()) {
    env[`GIT_CONFIG_KEY_${offset + index}`] = key;
    env[`GIT_CONFIG_VALUE_${offset + index}`] = value;
  }
  return env;
}

async function readPrRemoteConfig(cwd: string, remote: string): Promise<Array<[string, string]>> {
  const prefix = `remote.${remote}.`;
  const { stdout } = await runGitCommand(["config", "--null", "--get-regexp", "^remote\\."], {
    cwd,
    acceptExitCodes: [0, 1],
  });
  return stdout
    .split("\0")
    .filter((entry) => entry.startsWith(prefix))
    .map((entry): [string, string] => {
      const separator = entry.indexOf("\n");
      return [
        entry.slice(prefix.length, separator < 0 ? undefined : separator),
        separator < 0 ? "true" : entry.slice(separator + 1),
      ];
    })
    .filter(([key]) => !key.includes("."));
}

interface ApprovedPrePushHook {
  cwd: string;
  path: string;
  config: [string, string];
}

async function submodulePrPushConfig(
  cwd: string,
  head: string,
  scratch: string,
): Promise<{ config: Array<[string, string]>; hooks: ApprovedPrePushHook[] }> {
  const { stdout } = await runGitCommand(
    ["submodule", "foreach", "--quiet", "--recursive", 'printf "%s\\0" "$PWD"'],
    { cwd },
  );
  const config: Array<[string, string]> = [];
  const hooks: ApprovedPrePushHook[] = [];
  const ref = `refs/heads/${head}`;
  const alias = `paseo-submodule-${randomUUID()}`;
  for (const child of stdout.split("\0").filter(Boolean)) {
    const attached = await runGitCommand(["symbolic-ref", "--quiet", "HEAD"], {
      cwd: child,
      acceptExitCodes: [0, 1],
    });
    const remotes = (await runGitCommand(["remote"], { cwd: child })).stdout.trim().split("\n");
    const remote = remotes.includes("origin")
      ? "origin"
      : ((await getGitConfigValue(child, "remote.pushDefault")) ??
        (remotes.length === 1 ? remotes[0] : undefined));

    const gitDir = parseGitRevParsePath(
      (await runGitCommand(["rev-parse", "--absolute-git-dir"], { cwd: child })).stdout,
    );
    if (!gitDir) throw new Error("Unable to locate submodule Git directory");
    const file = resolve(scratch, String(config.length));
    // A private alias avoids appending to an existing push refspec or
    // inheriting mirror mode, while preserving the selected remote's transport.
    const settings: Array<[string, string]> = [
      ["remote.pushDefault", alias],
      [`remote.${alias}.push`, `${ref}:${ref}`],
    ];
    const attachedRef = attached.stdout.trim();
    if (attachedRef.startsWith("refs/heads/")) {
      settings.push([`branch.${branchNameFromRef(attachedRef)}.pushRemote`, alias]);
    }
    if (remote && remotes.includes(remote)) {
      for (const [key, value] of await readPrRemoteConfig(child, remote)) {
        if (key !== "push" && key !== "mirror") settings.push([`remote.${alias}.${key}`, value]);
      }
      hooks.push(await approvedPrePushHookConfig(child, gitDir, scratch, remote));
    }
    for (const [key, value] of settings) {
      await runGitCommand(["config", "--file", file, "--add", key, value], { cwd: child });
    }
    const pattern = gitDir.replace(/[[?*]/g, "\\$&");
    config.push([`includeIf.gitdir:${pattern}.path`, file]);
  }
  return { config, hooks };
}

function approvedPushOperand(destination: string): string {
  // Git interprets a colon before the first slash as a transport, including
  // scp-style addresses and remote helpers. Prefix relative filesystem
  // paths to distinguish them from configured remote names.
  // Git expands home-relative paths itself. A tilde is not valid in a
  // remote name, so these operands do not need the disambiguating prefix.
  if (destination.startsWith("~") || isAbsolute(destination) || /^[^/:]+:/.test(destination))
    return destination;
  if (destination.startsWith("./") || destination.startsWith("../")) return destination;
  return `./${destination}`;
}

async function pushApprovedPullRequest(
  cwd: string,
  destination: string,
  head: string,
  headSha: string,
  originSettings: Map<string, string>,
  deadline: UserOperationDeadline,
): Promise<void> {
  // A literal URL keeps the parent's SHA refspec out of recursive child pushes.
  const target = originSettings.has("vcs")
    ? `${originSettings.get("vcs")}::${destination}`
    : approvedPushOperand(destination);
  const receivePack = originSettings.get("receivepack");
  const push = async (overrides: Array<[string, string]>, hooks: ApprovedPrePushHook[]) => {
    // Keep all hook includes last so a forwarding hook can drop them before
    // looking up and running the actual checkout hook.
    const envOverlay = approvedPushConfigEnv([...overrides, ...hooks.map((hook) => hook.config)]);
    envOverlay.PASEO_APPROVED_HOOK_CONFIG_COUNT = String(
      Number(envOverlay.GIT_CONFIG_COUNT) - hooks.length,
    );
    await assertApprovedPushUrl(cwd, target, envOverlay);
    for (const hook of hooks) {
      await verifyApprovedPrePushHook(hook, envOverlay);
    }
    await runGitCommand(
      [
        "push",
        ...(receivePack !== undefined ? [`--receive-pack=${receivePack}`] : []),
        "--",
        target,
        `${headSha}:refs/heads/${head}`,
      ],
      { cwd, ...deadline.nextCommand(), envOverlay },
    );
  };
  const recurse = await getGitConfigValue(cwd, "push.recurseSubmodules");
  const implicitRecursion =
    recurse === null
      ? await runGitCommand(["config", "--bool", "--get", "submodule.recurse"], {
          cwd,
          acceptExitCodes: [0, 1],
        })
      : null;
  const recursive =
    recurse === "on-demand" || recurse === "only" || implicitRecursion?.stdout.trim() === "true";
  let scratch = await mkdtemp(resolve(tmpdir(), "paseo-approved-push-"));
  try {
    // Git resolves symlinks when reporting the absolute hook path.
    scratch = await realpath(scratch);
    const gitDir = parseGitRevParsePath(
      (await runGitCommand(["rev-parse", "--absolute-git-dir"], { cwd })).stdout,
    );
    if (!gitDir) throw new Error("Unable to locate the approved checkout's Git directory");
    // The approved URL is already expanded. Pin it only in the parent;
    // child pushes must keep their own URL and proxy configuration.
    const transportConfig = resolve(scratch, "parent-transport");
    for (const rewrite of ["insteadOf", "pushInsteadOf"]) {
      await runGitCommand(
        ["config", "--file", transportConfig, "--add", `url.${target}.${rewrite}`, target],
        { cwd },
      );
    }
    for (const key of ["proxy", "proxyauthmethod"]) {
      const value = originSettings.get(key);
      if (value !== undefined) {
        await runGitCommand(
          ["config", "--file", transportConfig, "--add", `http.${destination}.${key}`, value],
          { cwd },
        );
      }
    }
    const pattern = gitDir.replace(/[[?*]/g, "\\$&");
    const transport: [string, string] = [`includeIf.gitdir:${pattern}.path`, transportConfig];
    const hook = await approvedPrePushHookConfig(cwd, gitDir, scratch, "origin", destination);
    // A URL push doesn't propagate the parent SHA refspec into children.
    // Supply their named ref regardless of which branch is checked out.
    if (recursive) {
      const submodules = await submodulePrPushConfig(cwd, head, scratch);
      await push(
        [transport, ["push.default", "nothing"], ...submodules.config],
        [hook, ...submodules.hooks],
      );
    } else {
      await push([transport], [hook]);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function approvedPrePushHookConfig(
  cwd: string,
  gitDir: string,
  scratch: string,
  remote: string,
  destination?: string,
): Promise<ApprovedPrePushHook> {
  // Let Git generate the real pre-push stdin, including the remote's old
  // object IDs. Restore the remote name and, for the parent, the captured
  // destination rather than its disambiguated transport operand.
  // Scope the override to this Git directory, so local receive-pack and
  // other repositories keep their own hooks.
  const hookDir = await mkdtemp(resolve(scratch, "hook-"));
  const path = resolve(hookDir, "pre-push");
  await writeFile(
    path,
    "#!/bin/sh\n" +
      'export GIT_CONFIG_COUNT="${PASEO_APPROVED_HOOK_CONFIG_COUNT:?}"\n' +
      "unset PASEO_APPROVED_HOOK_CONFIG_COUNT\n" +
      'IFS= read -r remote < "${0%/*}/remote" || exit 1\n' +
      "hook=$(git rev-parse --path-format=absolute --git-path hooks/pre-push) || exit $?\n" +
      '[ -f "$hook" ] && [ -x "$hook" ] || exit 0\n' +
      (destination === undefined
        ? 'exec "$hook" "$remote" "$2"\n'
        : 'IFS= read -r destination < "${0%/*}/destination" || exit 1\n' +
          'exec "$hook" "$remote" "$destination"\n'),
    { mode: 0o755 },
  );
  await writeFile(resolve(hookDir, "remote"), `${remote}\n`);
  if (destination !== undefined) {
    await writeFile(resolve(hookDir, "destination"), `${destination}\n`, { mode: 0o600 });
  }
  const config = resolve(hookDir, "config");
  await runGitCommand(["config", "--file", config, "core.hooksPath", hookDir], { cwd });
  const pattern = gitDir.replace(/[[?*]/g, "\\$&");
  return { cwd, path, config: [`includeIf.gitdir:${pattern}.path`, config] };
}

async function verifyApprovedPrePushHook(
  hook: ApprovedPrePushHook,
  envOverlay: Record<string, string>,
): Promise<void> {
  const options = { cwd: hook.cwd, envOverlay };
  const { stdout } = await runGitCommand(
    ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"],
    options,
  );
  const hookPath = parseGitRevParsePath(stdout);
  if (!hookPath || !areEquivalentPaths(hookPath, hook.path)) {
    throw new Error("Unable to preserve the pre-push hook for the approved push");
  }
  // Match Git's executable-access check, including noexec mounts, without
  // depending on the newer standalone "git hook run" command.
  try {
    await access(hookPath, fsConstants.X_OK);
  } catch (error) {
    throw new Error("Unable to execute the approved pre-push forwarding hook", { cause: error });
  }
}

async function assertApprovedPushUrl(
  cwd: string,
  target: string,
  envOverlay: Record<string, string>,
): Promise<void> {
  const { stdout, truncated } = await runGitCommand(
    ["config", "--includes", "--null", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"],
    // GIT_CONFIG would make this read a different file from git push.
    { cwd, envOverlay: { ...envOverlay, GIT_CONFIG: undefined } },
  );
  if (truncated)
    throw new Error("Unable to verify the approved push URL against Git's URL configuration");
  // A URL operand uses both rewrite families, unlike an explicit pushurl.
  // The full-length identity rules beat shorter prefixes, but an existing
  // full-length tie could still redirect the push, depending on config order.
  for (const entry of stdout.split("\0")) {
    const separator = entry.indexOf("\n");
    if (separator < 0 || entry.slice(separator + 1) !== target) continue;
    const key = entry.slice(0, separator);
    const replacement = key.slice("url.".length, key.lastIndexOf("."));
    if (replacement !== target) {
      throw new Error("Approved push URL cannot be preserved by Git's URL configuration");
    }
  }
}

export async function capturePrCheckoutState(
  cwd: string,
  requestedBaseRef?: string,
  context?: CheckoutContext,
) {
  const attachedHead = await runGitCommand(["symbolic-ref", "--quiet", "HEAD"], {
    cwd,
    acceptExitCodes: [0, 1],
  });
  const headRef = attachedHead.stdout.trim();
  if (!headRef.startsWith("refs/heads/"))
    throw new Error("Finish the rebase or attach a branch before preparing a PR");
  const head = headRef.slice("refs/heads/".length);
  const resolution = await resolveBaseRefForCwd(cwd, context);
  const base = resolveOperationBaseRef({ ...resolution, requestedBaseRef });
  if (!head || !base) throw new Error("Unable to determine PR head and base");
  const comparisonBase = await resolveBestComparisonBaseRef(
    cwd,
    exactComparisonBaseRef(resolution, base),
  );
  const git = async (...args: string[]) => (await runGitCommand(args, { cwd })).stdout.trim();
  const originConfig = (await readPrRemoteConfig(cwd, "origin")).filter(
    ([key]) => key !== "url" && key !== "pushurl",
  );
  return {
    head,
    base,
    headSha: await git("rev-parse", "HEAD"),
    baseSha: await git("rev-parse", comparisonBase),
    origin: await git("remote", "get-url", "origin"),
    pushUrls: (await git("remote", "get-url", "--push", "--all", "origin")).split("\n"),
    originConfig,
  };
}

async function trackApprovedPrPush(cwd: string, head: string, headSha: string): Promise<void> {
  // Match push -u without requiring a remote-tracking ref: single-branch
  // clones may deliberately exclude this branch from origin's fetch refspec.
  await runGitCommand(["config", `branch.${head}.remote`, "origin"], { cwd });
  // Replace all entries so a previous multi-upstream pull configuration
  // cannot leave a different first ref or make the tracking write fail.
  await runGitCommand(["config", "--replace-all", `branch.${head}.merge`, `refs/heads/${head}`], {
    cwd,
  });
  // Literal-URL pushes do not update origin's tracking refs. Let Git resolve
  // the configured fetch mapping (which may deliberately exclude this head).
  const upstream = (
    await runGitCommand(["for-each-ref", "--format=%(upstream)", `refs/heads/${head}`], { cwd })
  ).stdout.trim();
  if (!upstream.startsWith("refs/remotes/")) return;
  const symbolic = await runGitCommand(["symbolic-ref", "--quiet", upstream], {
    cwd,
    acceptExitCodes: [0, 1],
  });
  if (symbolic.exitCode === 1) {
    await runGitCommand(["update-ref", "--no-deref", upstream, headSha], { cwd });
  }
}

export async function createPullRequest(
  cwd: string,
  options: CreatePullRequestOptions,
  forgeService: ForgeService = createGitHubService(),
  context?: CheckoutContext,
): Promise<{ url: string; number: number }> {
  await requireGitRepo(cwd);

  const head = options.head ?? (await getCurrentBranch(cwd));
  const { storedBaseRef, resolvedBaseRef } = await resolveBaseRefForCwd(cwd, context);
  const base = resolveOperationBaseRef({
    storedBaseRef,
    resolvedBaseRef,
    requestedBaseRef: options.base,
  });
  if (!head) {
    throw new Error("Unable to determine head branch for PR");
  }
  if (!base) {
    throw new Error("Unable to determine base branch for PR");
  }
  const target = await resolveBaseBranch(cwd, base);
  if (!target) {
    throw new Error(`No target branch is recorded for base ref ${base}`);
  }

  // Approved workflows pin both the transport and API repository before any
  // hook can change origin. Legacy callers still let the adapter resolve it.
  // Push the approved commit rather than a branch tip that may have moved
  // since confirmation. This remains a non-force push.
  const originSettings = new Map(
    options.approvedOriginConfig?.map(([key, value]) => [key.toLowerCase(), value]),
  );
  const { approvedHeadSha, approvedPushUrls } = options;
  if (approvedHeadSha) {
    if (!approvedPushUrls?.length) {
      throw new Error("Approved PR creation requires a captured push URL");
    }
    // A background fetch must not publish tracking refs between the push and our update.
    await runUserOperation(cwd, async (deadline) => {
      for (const destination of approvedPushUrls) {
        await pushApprovedPullRequest(
          cwd,
          destination,
          head,
          approvedHeadSha,
          originSettings,
          deadline,
        );
      }
      await trackApprovedPrPush(cwd, head, approvedHeadSha);
    });
  } else {
    const headRef = localBranchRef(head);
    await runUserOperation(cwd, (deadline) => runPush(cwd, ["-u", "origin", headRef], deadline));
  }

  const result = await forgeService.createPullRequest({
    cwd,
    ...(options.approvedTarget ? { approvedTarget: options.approvedTarget } : {}),
    ...(options.approvedRepositoryUrl ? { repositoryUrl: options.approvedRepositoryUrl } : {}),
    ...(options.approvedApiHost ? { repositoryApiHost: options.approvedApiHost } : {}),
    title: options.title,
    body: options.body,
    draft: options.draft,
    head,
    base: target.branch,
  });
  forgeService.invalidate({ cwd });
  return result;
}

export async function getPullRequestStatus(
  cwd: string,
  forgeService: ForgeService = createGitHubService(),
  options?: CheckoutReadCacheOptions,
  context?: CheckoutContext,
): Promise<PullRequestStatusResult> {
  const [headSha, head] = await Promise.all([
    getCurrentHeadSha(cwd, context),
    context?.facts?.isGit ? context.facts.currentBranch : getCurrentBranch(cwd, context),
  ]);
  const cacheKey = getPullRequestStatusCacheKey(cwd, head, headSha);
  if (!options?.force) {
    const cached = pullRequestStatusCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const existing = pullRequestStatusInFlight.get(cacheKey);
    if (existing) {
      return existing;
    }
  }

  const lookup = getPullRequestStatusUncached(cwd, forgeService, head, options, context, headSha)
    .then((status) => {
      pullRequestStatusCache.set(cacheKey, status);
      rememberPullRequestStatus(cacheKey, status);
      return status;
    })
    .catch((error) => {
      if (!options?.force && error instanceof ForgeCommandError) {
        const stale = lastSuccessfulPullRequestStatus.get(cacheKey);
        if (stale) {
          return stale;
        }
      }
      throw error;
    })
    .finally(() => {
      pullRequestStatusInFlight.delete(cacheKey);
    });

  pullRequestStatusInFlight.set(cacheKey, lookup);
  return lookup;
}

function buildPullRequestForgeReadOptions(
  options: CheckoutReadCacheOptions | undefined,
  context: CheckoutContext | undefined,
): ForgeReadOptions {
  let remoteUrl: string | null | undefined = options?.remoteUrl;
  if (remoteUrl === undefined && context?.facts?.isGit) {
    remoteUrl = context.facts.remoteUrl;
  }
  const remoteField = remoteUrl !== undefined ? { remoteUrl } : {};
  if (options?.force) {
    const reason = options.reason;
    if (!reason) {
      throw new Error("Forced PR status read requires a reason");
    }
    return { force: true, reason, ...remoteField };
  }
  return { reason: options?.reason, ...remoteField };
}

async function getPullRequestStatusUncached(
  cwd: string,
  forgeService: ForgeService,
  head: string | null,
  options?: CheckoutReadCacheOptions,
  context?: CheckoutContext,
  headSha?: string | null,
): Promise<PullRequestStatusResult> {
  const unavailable = getUnavailablePullRequestStatus(context?.facts);
  if (unavailable) return unavailable;
  if (!context?.facts?.isGit) {
    await requireGitRepo(cwd, context);
  }
  if (!head) {
    return buildPullRequestStatusResult(null, "no_remote");
  }
  try {
    const resolvedLookupTarget = await resolvePullRequestStatusLookupTarget(cwd, head, context);
    const lookupTarget = {
      ...resolvedLookupTarget,
      ...(headSha && !resolvedLookupTarget.headSha ? { headSha } : {}),
      ...(head !== resolvedLookupTarget.headRef ? { currentBranch: head } : {}),
    };
    const status = await forgeService.getCurrentPullRequestStatus({
      cwd,
      ...lookupTarget,
      ...buildPullRequestForgeReadOptions(options, context),
    });
    return buildPullRequestStatusResult(status, "authenticated");
  } catch (error) {
    if (isForgeAuthError(error)) {
      return buildPullRequestStatusResult(null, forgeAuthStateFromError(error));
    }
    throw error;
  }
}

function getUnavailablePullRequestStatus(
  facts: CheckoutSnapshotFacts | null | undefined,
): PullRequestStatusResult | null {
  if (facts?.isGit === false) {
    return buildPullRequestStatusResult(null, "no_remote");
  }
  if (
    facts?.isGit === true &&
    facts.paseoWorktree.isPaseoOwnedWorktree &&
    facts.pullRequestLookupTarget === null
  ) {
    return buildPullRequestStatusResult(null, "authenticated");
  }
  return null;
}
