import {
  isSyntheticPrRemote,
  readRepoRefsSnapshot,
  sortGitRemoteNames,
  type RepoRefsSnapshot,
} from "../git-metadata/index.js";
import { buildBackgroundFetchEnvOverlay } from "../server/workspace-git-fetch.js";
import { runGitCommand, type RunGitCommand } from "./run-git-command.js";
import { branchNameFromRef } from "./worktree-metadata.js";

const conventional = ["main", "master", "trunk", "develop"];

export function isConventionalDefaultBranch(branch: string): boolean {
  return conventional.includes(branch);
}

// Longest names first, so `team/company` claims `refs/remotes/team/company/main` before `team`.
async function readRemotes(cwd: string, git: RunGitCommand): Promise<string[]> {
  const { stdout } = await git(["remote"], { cwd });
  return sortGitRemoteNames(stdout.split(/\r?\n/).filter(Boolean));
}

function readRefs(
  cwd: string,
  git: RunGitCommand,
  knownRemotes?: readonly string[],
): Promise<RepoRefsSnapshot> {
  return readRepoRefsSnapshot({ cwd, runGit: git, remotes: knownRemotes });
}
function tracked(s: RepoRefsSnapshot, branch: string): string | undefined {
  const upstream = s.upstreams.get(`refs/heads/${branch}`);
  return upstream?.startsWith("refs/remotes/") && s.refs.has(upstream) ? upstream : undefined;
}

function remoteForBranch(s: RepoRefsSnapshot, branch: string): string | undefined {
  const cached = (remote: string) => {
    const ref = `refs/remotes/${remote}/${branch}`;
    return s.refs.has(ref) ? ref : undefined;
  };
  const origin = cached("origin");
  if (origin) return origin;
  const matches = s.remotes
    .filter((remote) => !isSyntheticPrRemote(remote))
    .map(cached)
    .filter((ref): ref is string => !!ref);
  return matches.length === 1 ? matches[0] : undefined;
}
async function currentBranch(cwd: string, git: RunGitCommand): Promise<string | null> {
  const result = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], {
    cwd,
    acceptExitCodes: [0, 1, 128],
  });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}
async function defaultRef(
  cwd: string,
  s: RepoRefsSnapshot,
  git: RunGitCommand,
  knownCurrentBranch?: string | null,
): Promise<string | null> {
  const origin = s.remoteHeads.get("origin");
  if (origin) return tracked(s, origin.slice("refs/remotes/origin/".length)) ?? origin;
  if (s.remoteHeads.size === 1) return [...s.remoteHeads.values()][0];
  if (s.remoteHeads.size > 1) {
    const current =
      knownCurrentBranch !== undefined ? knownCurrentBranch : await currentBranch(cwd, git);
    const preferred = new Set(
      [...conventional, ...(current ? [current] : [])]
        .map((branch) => tracked(s, branch))
        .map(
          (ref) =>
            [...s.remoteHeads.entries()].find(([remote]) =>
              ref?.startsWith(`refs/remotes/${remote}/`),
            )?.[1],
        )
        .filter((ref): ref is string => !!ref),
    );
    if (preferred.size === 1) return [...preferred][0];
    return (
      s.remoteHeads.get("upstream") ??
      [...s.remoteHeads.entries()].sort(([a], [b]) => a.localeCompare(b))[0][1]
    );
  }
  for (const branch of conventional) {
    const ref = tracked(s, branch) ?? remoteForBranch(s, branch);
    if (ref) return ref;
  }
  const locals = [...s.refs].filter((ref) => ref.startsWith("refs/heads/"));
  const conventionalLocal = conventional.find((branch) => s.refs.has(`refs/heads/${branch}`));
  let selected: string | null = null;
  if (conventionalLocal) selected = `refs/heads/${conventionalLocal}`;
  else if (locals.length === 1) selected = locals[0];
  else {
    const current =
      knownCurrentBranch !== undefined ? knownCurrentBranch : await currentBranch(cwd, git);
    if (current && s.refs.has(`refs/heads/${current}`)) selected = `refs/heads/${current}`;
  }
  return selected ? (tracked(s, selected.slice("refs/heads/".length)) ?? selected) : null;
}
/** `git` runs the reads, so a caller in a background lane keeps them there. */
export async function resolveRepositoryDefaultBaseRef(
  cwd: string,
  git: RunGitCommand = runGitCommand,
): Promise<string | null> {
  return defaultRef(cwd, await readRefs(cwd, git), git);
}
function isInvalidBaseInput(input: string): boolean {
  return (
    input === "HEAD" || input.endsWith("/HEAD") || input.includes("..") || input.includes("@{")
  );
}

function baseNotFound(requested: string): Error {
  return new Error(`Base branch not found: ${requested}`);
}

/**
 * Resolves a requested base to the exact ref a worktree is cut from and compared against. A bare
 * branch name resolves remote-first; `refs/heads/<name>` selects the local branch. Tags and commit
 * IDs are accepted after branch lookup misses. Other ref expressions (`@`, `origin`, `main~1`) are
 * refused, so a base is never frozen to whatever commit an expression happened to name.
 */
export async function resolveBaseRefInput(
  cwd: string,
  input: string,
  git: RunGitCommand = runGitCommand,
): Promise<string> {
  const requested = input.trim();
  if (!requested) throw new Error("Base branch is required");
  if (isInvalidBaseInput(requested)) throw baseNotFound(requested);
  if (requested.startsWith("refs/tags/")) {
    if (await isCommit(cwd, requested, git)) return requested;
    throw baseNotFound(requested);
  }
  const s = await readRefs(cwd, git);
  if (requested.startsWith("refs/heads/") || requested.startsWith("refs/remotes/")) {
    if (s.refs.has(requested)) return requested;
    throw baseNotFound(requested);
  }
  if (requested.startsWith("refs/")) throw baseNotFound(requested);

  for (const remote of s.remotes) {
    const ref = `refs/remotes/${requested}`;
    if (requested.startsWith(`${remote}/`) && s.refs.has(ref)) return ref;
  }
  const ref =
    tracked(s, requested) ??
    remoteForBranch(s, requested) ??
    (s.refs.has(`refs/heads/${requested}`) ? `refs/heads/${requested}` : undefined);
  if (ref) return ref;
  const tag = `refs/tags/${requested}`;
  if (await isCommit(cwd, tag, git)) return tag;
  if (/^[0-9a-f]{4,64}$/i.test(requested)) {
    const commit = await readCommit(cwd, requested, git);
    if (commit) return commit;
  }
  throw baseNotFound(requested);
}

async function readCommit(cwd: string, ref: string, git: RunGitCommand): Promise<string | null> {
  const result = await git(
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`],
    { cwd, acceptExitCodes: [0, 1, 128] },
  );
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

async function isCommit(cwd: string, ref: string, git: RunGitCommand): Promise<boolean> {
  return (await readCommit(cwd, ref, git)) !== null;
}

export interface RemoteBranch {
  remote: string;
  branch: string;
}

/** The branch a base ref stands for. A local branch has no remote; tags and commits have no branch. */
export interface BaseBranch {
  remote: string | null;
  branch: string;
}

// `remotes` is sorted longest first, so `team/company` claims its refs before `team`.
function branchOfQualifiedRef(remotes: readonly string[], baseRef: string): BaseBranch | null {
  if (baseRef.startsWith("refs/heads/")) {
    return { remote: null, branch: baseRef.slice("refs/heads/".length) };
  }
  if (!baseRef.startsWith("refs/remotes/")) return null;
  const remote = remotes.find((name) => baseRef.startsWith(`refs/remotes/${name}/`));
  return remote ? { remote, branch: baseRef.slice(`refs/remotes/${remote}/`.length) } : null;
}

/**
 * Reads the branch a base ref stands for from its conventional spelling: `refs/heads/<branch>`, or
 * `refs/remotes/<remote>/<branch>` for the longest configured remote name. Returns null for tags,
 * commits, and tracking refs of remotes that are no longer configured.
 */
export async function resolveBaseRefBranch(
  cwd: string,
  baseRef: string,
  git: RunGitCommand = runGitCommand,
): Promise<BaseBranch | null> {
  if (!baseRef.startsWith("refs/remotes/")) return branchOfQualifiedRef([], baseRef);
  return branchOfQualifiedRef(await readRemotes(cwd, git), baseRef);
}

// A cached tracking ref whose remote is no longer configured still names its branch after the
// remote's segment.
function defaultBranchName(s: RepoRefsSnapshot, defaultBaseRef: string): string {
  return (
    branchOfQualifiedRef(s.remotes, defaultBaseRef)?.branch ?? branchNameFromRef(defaultBaseRef)
  );
}

/** The name of the branch the repository's default base ref stands for. */
export async function resolveRepositoryDefaultBranch(
  cwd: string,
  git: RunGitCommand = runGitCommand,
  options?: {
    readonly remotes?: readonly string[];
    readonly refsSnapshot?: RepoRefsSnapshot | null;
    readonly currentBranch?: string | null;
  },
): Promise<string | null> {
  const s = options?.refsSnapshot ?? (await readRefs(cwd, git, options?.remotes));
  const ref = await defaultRef(cwd, s, git, options?.currentBranch);
  return ref ? defaultBranchName(s, ref) : null;
}

/** The branch a checkout's base stands for, and whether the checkout is on it. */
export interface CheckoutBaseBranch extends BaseBranch {
  /**
   * The current branch is the base: the local branch the base names, or a branch whose upstream is
   * the remote base. A branch that only shares the remote base's name is not on it.
   */
  isCurrent: boolean;
}

export interface CheckoutBase {
  /** What a worktree created from this repository starts from when no base is named. */
  defaultBaseRef: string | null;
  /**
   * What the checkout compares against: its stored base, else the default branch by name, so a
   * checkout on that branch is on its base whichever remote it tracks.
   */
  baseRef: string | null;
  /** Null for a tag or commit base, and for a tracking ref of a remote that is gone. */
  baseRefBranch: CheckoutBaseBranch | null;
  configuredRemotes: readonly string[];
  /** The configured remotes that the default base and `baseRefBranch` come from. */
  baseRemotes: readonly string[];
  /**
   * Fully qualified branch comparison ref already verified against `refs/heads/` or
   * `refs/remotes/` in the same `for-each-ref` read, or null when absent or non-branch.
   */
  comparisonBaseRef: string | null;
  /** Commit OID of `comparisonBaseRef` from the same `for-each-ref` read, when available. */
  comparisonBaseOid: string | null;
  /**
   * True when the comparison base is a tag, commit SHA, or unmatched non-branch ref that
   * still requires `rev-parse` commit verification.
   */
  needsCommitBaseVerification: boolean;
  /** Commit OID of `refs/heads/<currentBranch>` from the same `for-each-ref` read. */
  currentBranchHeadOid: string | null;
  /** Raw upstream tracking entry for `refs/heads/<currentBranch>` from the same `for-each-ref` read. */
  currentBranchUpstream: { ref: string; track: string } | null;
  /** Whether `refs/remotes/origin/<currentBranch>` existed in the same `for-each-ref` read. */
  hasOriginForCurrentBranch: boolean;
}

function isCommitBaseRef(ref: string): boolean {
  return ref.startsWith("refs/tags/") || /^[0-9a-f]{40,64}$/i.test(ref);
}

export interface SnapshotComparisonBase {
  comparisonBaseRef: string | null;
  comparisonBaseOid: string | null;
  needsCommitBaseVerification: boolean;
}

/**
 * With no stored base, the base is the default ref the checkout selected, and callers echo it by
 * its display name. Resolving that name again can pick another remote, so comparisons and
 * updates use the selected ref. Merging into the base and opening a PR target the branch name.
 */
export function selectComparisonBaseRefInput(
  resolution: {
    storedBaseRef: string | null;
    resolvedBaseRef: string | null;
    defaultBaseRef: string | null;
  },
  baseRef: string,
): string {
  return resolution.storedBaseRef === null &&
    resolution.defaultBaseRef !== null &&
    baseRef === resolution.resolvedBaseRef
    ? resolution.defaultBaseRef
    : baseRef;
}

function resolvedComparisonBase(s: RepoRefsSnapshot, ref: string): SnapshotComparisonBase {
  return {
    comparisonBaseRef: ref,
    comparisonBaseOid: s.refOids.get(ref) ?? null,
    needsCommitBaseVerification: false,
  };
}

function missingComparisonBase(needsCommitBaseVerification: boolean): SnapshotComparisonBase {
  return {
    comparisonBaseRef: null,
    comparisonBaseOid: null,
    needsCommitBaseVerification,
  };
}

function resolveBareComparisonBaseFromSnapshot(
  s: RepoRefsSnapshot,
  exactBase: string,
): SnapshotComparisonBase {
  const trimmed = exactBase.trim();
  const localName = branchNameFromRef(trimmed);
  if (localName === trimmed) {
    const trackedRef = tracked(s, localName);
    if (trackedRef) {
      return resolvedComparisonBase(s, trackedRef);
    }
  }
  const originRef = `refs/remotes/origin/${localName}`;
  if (s.refs.has(originRef)) {
    return resolvedComparisonBase(s, originRef);
  }
  const localRef = `refs/heads/${localName}`;
  if (s.refs.has(localRef)) {
    return resolvedComparisonBase(s, localRef);
  }

  const remoteRef = `refs/remotes/${trimmed}`;
  if (s.refs.has(remoteRef) && s.remotes.some((remote) => trimmed.startsWith(`${remote}/`))) {
    return resolvedComparisonBase(s, remoteRef);
  }
  const singleRemoteRef = remoteForBranch(s, trimmed);
  if (singleRemoteRef) {
    return resolvedComparisonBase(s, singleRemoteRef);
  }

  // Could still be a bare tag name or short commit SHA.
  return missingComparisonBase(true);
}

function resolveComparisonBaseFromSnapshot(
  s: RepoRefsSnapshot,
  exactBase: string | null,
): SnapshotComparisonBase {
  if (!exactBase) {
    return missingComparisonBase(false);
  }
  if (isCommitBaseRef(exactBase)) {
    return missingComparisonBase(true);
  }
  if (exactBase.startsWith("refs/heads/") || exactBase.startsWith("refs/remotes/")) {
    return s.refs.has(exactBase)
      ? resolvedComparisonBase(s, exactBase)
      : missingComparisonBase(false);
  }
  if (exactBase.startsWith("refs/")) {
    return missingComparisonBase(false);
  }
  return resolveBareComparisonBaseFromSnapshot(s, exactBase);
}

// A local base branch compares against its remote branch when the remote is further ahead, so a
// stale local branch does not count the remote's commits as the workspace's own. Explicit remote
// bases, tags, and commits are already exact and stay untouched.
async function resolveMostAheadComparisonRef(
  cwd: string,
  s: RepoRefsSnapshot,
  localRef: string,
  git: RunGitCommand,
): Promise<string | null> {
  if (!localRef.startsWith("refs/heads/")) return null;
  const branch = localRef.slice("refs/heads/".length);
  const originRef = `refs/remotes/origin/${branch}`;
  const upstream = s.upstreams.get(localRef);
  // `upstreams` only records same-named remote branches, so a tracking ref renamed by a custom
  // fetch refspec is still the branch's upstream.
  const trackedRef =
    upstream?.startsWith("refs/remotes/") && s.refs.has(upstream) ? upstream : null;
  if (trackedRef && trackedRef !== originRef) return trackedRef;
  if (!s.refs.has(originRef) || !s.refs.has(localRef)) return null;
  try {
    const { stdout } = await git(
      ["rev-list", "--left-right", "--count", `${localRef}...${originRef}`],
      { cwd },
    );
    const [localOnlyRaw, originOnlyRaw] = stdout.trim().split(/\s+/);
    const localOnly = Number.parseInt(localOnlyRaw ?? "0", 10);
    const originOnly = Number.parseInt(originOnlyRaw ?? "0", 10);
    if (Number.isNaN(localOnly) || Number.isNaN(originOnly)) return null;
    return originOnly > localOnly ? originRef : null;
  } catch {
    return null;
  }
}

async function resolveMostAheadSnapshotComparisonBase(
  cwd: string,
  s: RepoRefsSnapshot,
  comparison: SnapshotComparisonBase,
  git: RunGitCommand,
): Promise<SnapshotComparisonBase> {
  const aheadRef = comparison.comparisonBaseRef
    ? await resolveMostAheadComparisonRef(cwd, s, comparison.comparisonBaseRef, git)
    : null;
  return aheadRef ? resolvedComparisonBase(s, aheadRef) : comparison;
}

/**
 * Single owner for resolving a branch base ref (qualified or bare) into a verified
 * fully-qualified comparison ref using `for-each-ref`.
 */
export async function resolveBranchComparisonBaseRef(
  cwd: string,
  baseRef: string,
  git: RunGitCommand = runGitCommand,
): Promise<SnapshotComparisonBase> {
  const s = await readRefs(cwd, git);
  return resolveMostAheadSnapshotComparisonBase(
    cwd,
    s,
    resolveComparisonBaseFromSnapshot(s, baseRef),
    git,
  );
}

function checkoutBaseBranch(
  s: RepoRefsSnapshot,
  baseRef: string,
  checkedOut: string | null,
): CheckoutBaseBranch | null {
  if (isCommitBaseRef(baseRef)) return null;
  // Legacy metadata and the default name a bare branch, which stands for the local branch.
  const branch = baseRef.startsWith("refs/")
    ? branchOfQualifiedRef(s.remotes, baseRef)
    : { remote: null, branch: baseRef };
  if (!branch) return null;
  const isCurrent =
    checkedOut !== null &&
    (branch.remote === null ? branch.branch === checkedOut : tracked(s, checkedOut) === baseRef);
  return { ...branch, isCurrent };
}

/**
 * Resolves the base a checkout reports in one read of the refs: the repository default and the
 * branch the checkout's base stands for. `git` runs the reads, so a background refresh keeps them in
 * its lane.
 */
export async function resolveCheckoutBase(
  cwd: string,
  checkout: {
    storedBaseRef: string | null;
    currentBranch: string | null;
    remotes?: readonly string[];
    refsSnapshot?: RepoRefsSnapshot | null;
  },
  git: RunGitCommand = runGitCommand,
): Promise<CheckoutBase> {
  const s = checkout.refsSnapshot ?? (await readRefs(cwd, git, checkout.remotes));
  const defaultBaseRef = await defaultRef(cwd, s, git, checkout.currentBranch);
  const baseRef =
    checkout.storedBaseRef ?? (defaultBaseRef ? defaultBranchName(s, defaultBaseRef) : null);
  const exactComparisonBase = baseRef
    ? selectComparisonBaseRefInput(
        { storedBaseRef: checkout.storedBaseRef, resolvedBaseRef: baseRef, defaultBaseRef },
        baseRef,
      )
    : null;
  const comparison = await resolveMostAheadSnapshotComparisonBase(
    cwd,
    s,
    resolveComparisonBaseFromSnapshot(s, exactComparisonBase),
    git,
  );
  const currentBranchFullRef = checkout.currentBranch
    ? `refs/heads/${checkout.currentBranch}`
    : null;
  const baseRefBranch = baseRef ? checkoutBaseBranch(s, baseRef, checkout.currentBranch) : null;
  const defaultBaseRemote = defaultBaseRef
    ? branchOfQualifiedRef(s.remotes, defaultBaseRef)?.remote
    : null;
  return {
    defaultBaseRef,
    baseRef,
    baseRefBranch,
    configuredRemotes: s.remotes,
    baseRemotes: [defaultBaseRemote, baseRefBranch?.remote].filter(
      (remote): remote is string => !!remote,
    ),
    comparisonBaseRef: comparison.comparisonBaseRef,
    comparisonBaseOid: comparison.comparisonBaseOid,
    needsCommitBaseVerification: comparison.needsCommitBaseVerification,
    currentBranchHeadOid: currentBranchFullRef
      ? (s.refOids.get(currentBranchFullRef) ?? null)
      : null,
    currentBranchUpstream: currentBranchFullRef
      ? (s.branchUpstreams.get(currentBranchFullRef) ?? { ref: "", track: "" })
      : null,
    hasOriginForCurrentBranch: checkout.currentBranch
      ? s.refs.has(`refs/remotes/origin/${checkout.currentBranch}`)
      : false,
  };
}

/**
 * The remote branch a local branch stands for: its upstream when the upstream carries the same
 * branch name. Reads only that branch's config, not its ahead/behind counts; the caller confirms
 * the tracking ref exists.
 */
export async function resolveTrackedBaseRef(
  cwd: string,
  branch: string,
  git: RunGitCommand = runGitCommand,
): Promise<string | null> {
  const local = `refs/heads/${branch}`;
  const { stdout } = await git(
    ["for-each-ref", "--format=%(refname)%00%(upstream)%00%(upstream:remoteref)", local],
    { cwd },
  );
  for (const line of stdout.split("\n")) {
    const [ref, upstream, upstreamSource] = line.split("\0");
    if (ref === local && upstreamSource === local && upstream?.startsWith("refs/remotes/")) {
      return upstream;
    }
  }
  return null;
}

/**
 * Fetches a remote branch into `refs/remotes/<remote>/<branch>` and returns that ref. Returns null
 * when neither the fetch nor the cache provides it.
 */
export async function resolveRemoteBranchBaseRef(
  cwd: string,
  { remote, branch }: RemoteBranch,
): Promise<string | null> {
  if (isInvalidBaseInput(branch)) return null;
  const ref = `refs/remotes/${remote}/${branch}`;
  await fetchRemoteRef(cwd, { remote, branch }, ref);
  const result = await runGitCommand(["show-ref", "--verify", "--quiet", ref], {
    cwd,
    acceptExitCodes: [0, 1, 128],
  });
  return result.exitCode === 0 ? ref : null;
}

async function fetchRemoteRef(
  cwd: string,
  { remote, branch }: RemoteBranch,
  destination: string,
): Promise<void> {
  try {
    await runGitCommand(["fetch", remote, `+refs/heads/${branch}:${destination}`], {
      cwd,
      envOverlay: await buildBackgroundFetchEnvOverlay(),
      timeout: 15_000,
    });
  } catch {
    // Offline and authentication failures leave the cached ref usable.
  }
}

/** Fetches a remote tracking base ref from its remote. Local branches, tags, and commits are left alone. */
export async function refreshRemoteBaseRef(cwd: string, baseRef: string): Promise<void> {
  const target = await resolveBaseRefBranch(cwd, baseRef);
  if (!target?.remote) return;
  await fetchRemoteRef(cwd, { remote: target.remote, branch: target.branch }, baseRef);
}
