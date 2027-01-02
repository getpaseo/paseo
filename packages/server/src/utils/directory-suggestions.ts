import path from "node:path";
import { LRUCache } from "lru-cache";
import { scorePathMatch, type MatchScore } from "@getpaseo/protocol/search/text-match";
import { isPathInsideRoot } from "./path.js";
import { runGitCommand } from "./run-git-command.js";
import {
  FilesystemWorkerError,
  lstat,
  readdir,
  realpath,
  StalledFilesystemCallError,
  stat,
  type FilesystemEntry,
  type FilesystemInfo,
  type ReadDirectory,
} from "./search-filesystem.js";

export type DirectorySuggestionKind = "file" | "directory";
export type DirectorySuggestionPathFormat = "absolute" | "relative";
export type DirectorySuggestionMatchMode = "fuzzy" | "suffix";
export type PathQueryPolicy = "rooted" | "slashes";
export type BlankQueryBehavior = "none" | "children" | "tree";

export interface DirectorySuggestionEntry {
  path: string;
  kind: DirectorySuggestionKind;
}

export interface SearchDirectoryEntriesOptions {
  root: string;
  query: string;
  pathFormat: DirectorySuggestionPathFormat;
  includeFiles?: boolean;
  includeDirectories?: boolean;
  matchMode?: DirectorySuggestionMatchMode;
  pathQueryPolicy?: PathQueryPolicy;
  rootAliases?: string[];
  blankQueryBehavior?: BlankQueryBehavior;
  traversableHiddenDirectoryNames?: readonly string[];
  limit?: number;
  maxDepth?: number;
  maxEntriesScanned?: number;
  confidentResultScanThreshold?: number;
  respectGitIgnore?: boolean;
  // Absolute paths that discovery never walks into. A path the caller types explicitly still
  // resolves, and browsing inside one lists a single level at a time.
  excludedDiscoveryPaths?: readonly string[];
  // A search answers with what it found once this long has passed. Defaults to 5 seconds.
  deadlineMs?: number;
  // A folder read that takes this long is treated as unreadable for the search. Defaults to 2
  // seconds.
  readTimeoutMs?: number;
  // Lists a folder. Defaults to the filesystem.
  readDirectory?: ReadDirectory;
}

interface QueryPlan {
  isPathQuery: boolean;
  parentPart: string;
  searchTerm: string;
  normalizedQuery: string;
  browseExactPath?: boolean;
}

interface ChildEntry {
  name: string;
  resolvedPath: string;
  kind: DirectorySuggestionKind;
  viaSymlink: boolean;
}

interface RawChildEntry {
  name: string;
  kind: DirectorySuggestionKind | "symlink";
}

interface WalkStart {
  visiblePath: string;
  resolvedPath: string;
}

interface WalkBudget {
  scanned: number;
  countDirectoriesOnly: boolean;
}

interface WalkChildrenOptions {
  parent: WalkStart;
  depth: number;
  input: SearchInput;
  visited: Set<string>;
  budget: WalkBudget;
}

interface TraversedEntry extends ChildEntry {
  visiblePath: string;
  depth: number;
}

interface RankedEntry extends DirectorySuggestionEntry {
  matchTier: number;
  segmentIndex: number;
  matchOffset: number;
  fuzzyScore: number;
  depth: number;
}

interface RankFields {
  matchTier: number;
  segmentIndex: number;
  matchOffset: number;
  fuzzyScore: number;
}

interface DirectoryListCacheEntry {
  modifiedAtMs: number;
  changedAtMs: number;
  entries: RawChildEntry[];
}

interface GitIgnoredPathsCacheEntry {
  expiresAt: number;
  paths: Promise<Set<string>>;
}

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_ENTRIES_SCANNED = 20_000;
const DIRECTORY_LIST_CACHE_TTL_MS = 8_000;
const DIRECTORY_LIST_CACHE_MAX_DIRECTORIES = 4_000;
const DIRECTORY_LIST_CACHE_MAX_CHILDREN = 200_000;
const GIT_IGNORED_PATHS_CACHE_TTL_MS = 8_000;
const GIT_IGNORED_PATHS_CACHE_MAX_ENTRIES = 256;
// Windows does not reliably update directory mtime/ctime when children change,
// so metadata cannot safely validate a cross-request listing cache there.
const CAN_VALIDATE_DIRECTORY_CACHE_FROM_METADATA = process.platform !== "win32";
const MAX_CONFIDENT_FUZZY_SKIPS_PER_CHARACTER = 2;
const NO_SEGMENT_INDEX = Number.MAX_SAFE_INTEGER;
const NO_MATCH_OFFSET = Number.MAX_SAFE_INTEGER;
const NO_FUZZY_SCORE = Number.MAX_SAFE_INTEGER;
const NO_MATCH_TIER = 5;

const DEFAULT_SEARCH_DEADLINE_MS = 5_000;

export const WORKSPACE_SEARCH_HIDDEN_DIRECTORIES = [
  ".agents",
  ".claude",
  ".codex",
  ".cursor",
  ".github",
  ".opencode",
  ".paseo",
  ".vscode",
] as const;
const IGNORED_DIRECTORY_NAMES = new Set([
  "node_modules",
  "venv",
  "env",
  "virtualenv",
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  "vendor",
  "__pycache__",
  ".git",
]);
const directoryListCache = new LRUCache<string, DirectoryListCacheEntry>({
  max: DIRECTORY_LIST_CACHE_MAX_DIRECTORIES,
  maxSize: DIRECTORY_LIST_CACHE_MAX_CHILDREN,
  sizeCalculation: (listing) => listing.entries.length + 1,
  ttl: DIRECTORY_LIST_CACHE_TTL_MS,
});
const gitIgnoredPathsCache = new Map<string, GitIgnoredPathsCacheEntry>();
// Repositories inside ignored repositories are followed this many levels down.
const MAX_NESTED_REPOSITORY_DEPTH = 2;

// Discovery and retrieval filter differently, on purpose. Discovery — anything that ranks or
// browses candidates the caller has not named — drops gitignored and hidden entries, so pickers
// do not offer build output. Retrieval of a path the caller named exactly applies no ignore or
// hidden filtering; the only question is whether the path stays inside the root. Clicking a file
// reference an agent wrote must open it whether or not Git tracks it.
export async function searchDirectoryEntries(
  options: SearchDirectoryEntriesOptions,
): Promise<DirectorySuggestionEntry[]> {
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(
    () => deadline.abort(),
    options.deadlineMs ?? DEFAULT_SEARCH_DEADLINE_MS,
  );
  const progress: SearchProgress = { input: null, exact: null };
  const expired = new Promise<null>((resolve) =>
    deadline.signal.addEventListener("abort", () => resolve(null), { once: true }),
  );
  const search = runSearch({ options, progress, signal: deadline.signal });
  try {
    // Stalled folders each cost a read timeout, so a walk can take longer than the caller waits.
    // Whatever it found by the deadline is the answer.
    return (await Promise.race([search, expired])) ?? collectResults(progress);
  } finally {
    clearTimeout(deadlineTimer);
    deadline.abort();
    // An abandoned search finishes or fails on its own; nobody is left to report it to.
    search.catch(() => undefined);
  }
}

interface SearchProgress {
  input: SearchInput | null;
  exact: DirectorySuggestionEntry | null;
}

async function runSearch({
  options,
  progress,
  signal,
}: {
  options: SearchDirectoryEntriesOptions;
  progress: SearchProgress;
  signal: AbortSignal;
}): Promise<DirectorySuggestionEntry[]> {
  const root = await resolveDirectory(options.root);
  if (!root) return [];

  const gitIgnoredPaths = options.respectGitIgnore
    ? await loadGitIgnoredPaths(root)
    : new Set<string>();
  const excludedDiscoveryPaths = await resolveExistingPaths(options.excludedDiscoveryPaths ?? []);
  const input = buildSearchInput({
    options,
    root,
    gitIgnoredPaths,
    excludedDiscoveryPaths,
    signal,
  });
  if (!input) return [];
  progress.input = input;

  const exact =
    input.plan.browseExactPath ||
    (input.plan.isPathQuery && (input.matchMode === "suffix" || resolvesTypedPath(input)))
      ? await findExactEntry(input)
      : null;
  if (exact && input.limit === 1) return [exact];
  progress.exact = exact;

  await searchCandidates(input);
  return collectResults(progress);
}

function collectResults({ input, exact }: SearchProgress): DirectorySuggestionEntry[] {
  if (!input) return [];
  const results = input.found.map((entry) => formatEntry(entry, input.root, input.pathFormat));
  return exact
    ? [exact, ...results.filter((entry) => !sameEntry(entry, exact))].slice(0, input.limit)
    : results;
}

async function searchCandidates(input: SearchInput): Promise<RankedEntry[]> {
  const browsesRoot = input.plan.isPathQuery && !input.plan.normalizedQuery;
  const browsesAbsoluteParent = input.plan.browseExactPath === true;
  if (browsesRoot || browsesAbsoluteParent) return searchChildren(input);
  if (!resolvesTypedPath(input) || !input.plan.parentPart) return searchTree(input);

  // A typed parent such as `~/Developer/pas` anchors the walk under `~/Developer`. A parent that
  // does not exist falls back to matching the typed path against the whole tree.
  const typedParent = await resolveTypedParent(input);
  if (!typedParent) return searchTree(input);
  if (isInsideExcludedPath(typedParent.resolvedPath, input)) return searchChildren(input);
  return searchTree(input, typedParent);
}

// Only a rooted query under the rooted policy names a location. Under the slashes policy a query
// with a slash is still a fragment that may match anywhere in the tree.
function resolvesTypedPath(input: SearchInput): boolean {
  return input.pathQueryPolicy === "rooted" && input.plan.isPathQuery;
}

async function resolveTypedParent(input: SearchInput): Promise<WalkStart | null> {
  const visiblePath = path.resolve(input.root, input.plan.parentPart);
  const resolvedPath = await realpath(visiblePath).catch(() => null);
  if (!resolvedPath || !isPathInsideRoot(input.root, resolvedPath)) return null;
  const info = await stat(resolvedPath).catch(() => null);
  if (info?.kind !== "directory") return null;
  return {
    visiblePath: await withResolvedSpelling(visiblePath, resolvedPath),
    resolvedPath,
  };
}

async function withResolvedSpelling(visiblePath: string, resolvedPath: string): Promise<string> {
  if (visiblePath.toLowerCase() !== resolvedPath.toLowerCase()) return visiblePath;

  // Check the entire changed suffix. A symlink can keep its basename while redirecting
  // into a parent directory that differs only in case.
  let visible = visiblePath;
  let resolved = resolvedPath;
  while (visible !== resolved && visible !== path.parse(visible).root) {
    const entryPath = visible;
    const entry = await lstat(entryPath).catch(() => null);
    if (!entry || entry.kind === "symlink") return visiblePath;
    visible = path.dirname(visible);
    resolved = path.dirname(resolved);
  }
  return resolvedPath;
}

async function resolveExistingPaths(paths: readonly string[]): Promise<Set<string>> {
  const resolved = await Promise.all(
    paths.map((candidate) => realpath(path.resolve(candidate)).catch(() => null)),
  );
  return new Set(resolved.filter((candidate): candidate is string => candidate !== null));
}

function buildSearchInput({
  options,
  root,
  gitIgnoredPaths,
  excludedDiscoveryPaths,
  signal,
}: {
  options: SearchDirectoryEntriesOptions;
  root: string;
  gitIgnoredPaths: Set<string>;
  excludedDiscoveryPaths: Set<string>;
  signal: AbortSignal;
}): SearchInput | null {
  const includeDirectories = options.includeDirectories ?? true;
  const includeFiles = options.includeFiles ?? false;
  if (!includeDirectories && !includeFiles) return null;

  const plan = parseQuery({
    query: options.query,
    root,
    configuredRoot: path.resolve(options.root),
    policy: options.pathQueryPolicy ?? "slashes",
    aliases: options.rootAliases ?? [],
    blankBehavior: options.blankQueryBehavior ?? "none",
  });
  if (!plan) return null;

  return {
    root,
    plan,
    includeDirectories,
    includeFiles,
    matchMode: options.matchMode ?? "fuzzy",
    pathQueryPolicy: options.pathQueryPolicy ?? "slashes",
    pathFormat: options.pathFormat,
    hiddenDirectoryNames: new Set(options.traversableHiddenDirectoryNames ?? []),
    limit: normalizeLimit(options.limit),
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxEntriesScanned: options.maxEntriesScanned ?? DEFAULT_MAX_ENTRIES_SCANNED,
    confidentResultScanThreshold: options.confidentResultScanThreshold,
    gitIgnoredPaths,
    excludedDiscoveryPaths,
    readDirectory: options.readDirectory,
    readTimeoutMs: options.readTimeoutMs,
    signal,
    found: [],
  };
}

async function findExactEntry(input: SearchInput): Promise<DirectorySuggestionEntry | null> {
  if (!input.plan.normalizedQuery) return null;
  const visiblePath = path.resolve(input.root, input.plan.normalizedQuery);
  const resolvedPath = await realpath(visiblePath).catch(() => null);
  if (!resolvedPath || !isPathInsideRoot(input.root, resolvedPath)) return null;
  // No ignore filtering here: the caller named this exact path, so containment above is the
  // only question left to answer. Filtering belongs to discovery, not retrieval.
  const info = await stat(resolvedPath).catch(() => null);
  const kind = getEntryKind(info);
  if (
    !kind ||
    (kind === "directory" && !input.includeDirectories) ||
    (kind === "file" && !input.includeFiles)
  )
    return null;
  const entryPath = await withResolvedSpelling(visiblePath, resolvedPath);
  return formatEntry({ path: entryPath, kind }, input.root, input.pathFormat);
}

interface SearchInput {
  root: string;
  plan: QueryPlan;
  includeDirectories: boolean;
  includeFiles: boolean;
  matchMode: DirectorySuggestionMatchMode;
  pathQueryPolicy: PathQueryPolicy;
  pathFormat: DirectorySuggestionPathFormat;
  hiddenDirectoryNames: Set<string>;
  limit: number;
  maxDepth: number;
  maxEntriesScanned: number;
  confidentResultScanThreshold: number | undefined;
  gitIgnoredPaths: Set<string>;
  excludedDiscoveryPaths: Set<string>;
  readDirectory: ReadDirectory | undefined;
  readTimeoutMs: number | undefined;
  // Aborts when the search deadline passes; walks stop and leave `found` as the answer.
  signal: AbortSignal;
  // Matches ranked so far, so a search cut off at its deadline still has them.
  found: RankedEntry[];
}

async function searchChildren(input: SearchInput): Promise<RankedEntry[]> {
  const typedParent = path.resolve(input.root, input.plan.parentPart || ".");
  const parent = await realpath(typedParent).catch(() => null);
  if (!parent || !isPathInsideRoot(input.root, parent)) return [];
  if (isGitIgnoredPath(parent, input)) return [];
  const visibleParent = await withResolvedSpelling(typedParent, parent);
  // Browsing inside an excluded path is explicit: the caller typed it, so list what is there.
  const discoveryInput = isInsideExcludedPath(parent, input)
    ? { ...input, excludedDiscoveryPaths: new Set<string>() }
    : input;
  const ranked = input.found;
  for await (const entry of readChildren(parent, input)) {
    if (input.signal.aborted) break;
    if (!isPathInsideRoot(input.root, entry.resolvedPath) || !shouldDiscover(entry, discoveryInput))
      continue;
    const candidate: TraversedEntry = {
      ...entry,
      visiblePath: path.join(visibleParent, entry.name),
      depth: 1,
    };
    const scored = rankSuggestion(candidate, input);
    if (scored) insertRankedEntry(ranked, scored, input.limit);
  }
  return ranked;
}

function insertRankedEntry(ranked: RankedEntry[], candidate: RankedEntry, limit: number): void {
  if (ranked.length === limit && compareRank(candidate, ranked[limit - 1]!) >= 0) return;
  if (ranked.some((entry) => sameEntry(entry, candidate))) return;
  let low = 0;
  let high = ranked.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareRank(candidate, ranked[middle]!) < 0) high = middle;
    else low = middle + 1;
  }
  ranked.splice(low, 0, candidate);
  if (ranked.length > limit) ranked.pop();
}

async function searchTree(
  input: SearchInput,
  start: WalkStart = { visiblePath: input.root, resolvedPath: input.root },
): Promise<RankedEntry[]> {
  if (!(input.maxEntriesScanned > 0)) return [];
  const visited = new Set<string>([start.resolvedPath]);
  // A nested suffix can start in any directory. Wide sibling folders should not
  // exhaust the search budget before we reach that directory.
  const countDirectoriesOnly =
    input.matchMode === "suffix" && Boolean(input.plan.parentPart) && !resolvesTypedPath(input);
  const budget: WalkBudget = {
    scanned: 0,
    countDirectoriesOnly,
  };
  const entries = walkChildren({ parent: start, depth: 1, input, visited, budget });
  const ranked = input.found;
  const threshold = input.confidentResultScanThreshold;
  const maxConfidentFuzzyScore =
    (input.plan.normalizedQuery || input.plan.searchTerm).length *
    MAX_CONFIDENT_FUZZY_SKIPS_PER_CHARACTER;
  let foundConfidentMatch = false;
  for await (const entry of entries) {
    const scored = rankSuggestion(entry, input);
    if (scored) {
      // A match can meet the scan threshold even if it misses the ranked result limit.
      foundConfidentMatch ||=
        scored.matchTier < 4 ||
        (scored.matchTier === 4 && scored.fuzzyScore <= maxConfidentFuzzyScore);
      insertRankedEntry(ranked, scored, input.limit);
    }
    const reachedBlankQueryLimit = !input.plan.normalizedQuery && ranked.length >= input.limit;
    const exhaustedScanBudget = budget.scanned >= input.maxEntriesScanned;
    const hasEnoughConfidentMatches =
      threshold !== undefined &&
      threshold > 0 &&
      budget.scanned >= threshold &&
      foundConfidentMatch;
    if (
      input.signal.aborted ||
      reachedBlankQueryLimit ||
      exhaustedScanBudget ||
      hasEnoughConfidentMatches
    ) {
      break;
    }
  }
  return ranked;
}

async function* walkBranch(
  entry: TraversedEntry,
  input: SearchInput,
  visited: Set<string>,
  budget: WalkBudget,
): AsyncGenerator<TraversedEntry> {
  if (visited.has(entry.resolvedPath)) return;
  visited.add(entry.resolvedPath);
  yield* walkChildren({
    parent: entry,
    depth: entry.depth + 1,
    input,
    visited,
    budget,
  });
}

async function* walkChildren({
  parent,
  depth,
  input,
  visited,
  budget,
}: WalkChildrenOptions): AsyncGenerator<TraversedEntry> {
  // Visit siblings first. Only directories can contribute another turn.
  let active: AsyncGenerator<TraversedEntry>[] = [];
  for await (const child of readChildren(parent.resolvedPath, input)) {
    if (input.signal.aborted || budget.scanned >= input.maxEntriesScanned) return;
    if (!staysInsideRoot(child, input.root) || !shouldDiscover(child, input)) continue;
    const entry = {
      ...child,
      visiblePath: path.join(parent.visiblePath, child.name),
      depth,
    };
    if (!budget.countDirectoriesOnly || entry.kind === "directory") {
      budget.scanned += 1;
    }
    // Nonblank searches keep directory turns so a deep folder of subdirectories cannot exhaust
    // the scan budget before sibling branches get a turn. Blank searches yield only eligible
    // results so folders containing only subfolders still receive fair representation.
    if (Boolean(input.plan.normalizedQuery) || isEligibleResult(entry, input)) {
      yield entry;
    }
    if (budget.scanned >= input.maxEntriesScanned) return;
    if (entry.kind === "directory" && depth < input.maxDepth) {
      active.push(walkBranch(entry, input, visited, budget));
    }
  }

  while (active.length) {
    const nextRound: AsyncGenerator<TraversedEntry>[] = [];
    for (const branch of active) {
      if (input.signal.aborted || budget.scanned >= input.maxEntriesScanned) return;
      const next = await branch.next();
      if (!next.done) {
        nextRound.push(branch);
        yield next.value;
      }
    }
    active = nextRound;
  }
}

function isEligibleResult(entry: ChildEntry, input: SearchInput): boolean {
  if (entry.name.startsWith(".")) return false;
  return entry.kind === "directory" ? input.includeDirectories : input.includeFiles;
}

// Only a symlink can resolve outside the tree being walked. Every other child is its parent's
// path plus a name, and the parent was already proved inside the root.
function staysInsideRoot(entry: ChildEntry, root: string): boolean {
  return !entry.viaSymlink || isPathInsideRoot(root, entry.resolvedPath);
}

function shouldDiscover(entry: ChildEntry, input: SearchInput): boolean {
  if (isNewlyGitIgnored(entry, input)) return false;
  if (isNewlyExcluded(entry, input)) return false;
  if (entry.kind === "file") {
    return input.includeFiles && !entry.name.startsWith(".");
  }
  if (IGNORED_DIRECTORY_NAMES.has(entry.name)) return false;
  if (!entry.name.startsWith(".")) return true;
  return input.hiddenDirectoryNames.has(entry.name);
}

// Traversal only descends through entries that already passed this check, so every ancestor of
// a named child is known discoverable and only the entry itself can be newly ignored. A symlink
// resolves to a path with different ancestors, so it still needs the full walk.
function isNewlyGitIgnored(entry: ChildEntry, input: SearchInput): boolean {
  if (entry.viaSymlink) return isGitIgnoredPath(entry.resolvedPath, input);
  return input.gitIgnoredPaths.has(entry.resolvedPath);
}

// Same reasoning as Git-ignored paths: only a symlink can land inside an excluded path without
// first passing through it by name.
function isNewlyExcluded(entry: ChildEntry, input: SearchInput): boolean {
  if (input.excludedDiscoveryPaths.size === 0) return false;
  if (entry.viaSymlink) return isInsideExcludedPath(entry.resolvedPath, input);
  return input.excludedDiscoveryPaths.has(entry.resolvedPath);
}

function isInsideExcludedPath(absolutePath: string, input: SearchInput): boolean {
  for (const excludedPath of input.excludedDiscoveryPaths) {
    if (isPathInsideRoot(excludedPath, absolutePath)) return true;
  }
  return false;
}

function isGitIgnoredPath(absolutePath: string, input: SearchInput): boolean {
  let candidate = absolutePath;
  while (candidate !== input.root && isPathInsideRoot(input.root, candidate)) {
    if (input.gitIgnoredPaths.has(candidate)) return true;
    candidate = path.dirname(candidate);
  }
  return false;
}

function rankSuggestion(entry: TraversedEntry, input: SearchInput): RankedEntry | null {
  if (!isEligibleResult(entry, input)) return null;
  const query = input.plan.normalizedQuery;
  if (
    query &&
    input.matchMode === "suffix" &&
    !suffixMatches(entry.visiblePath, input.root, query)
  ) {
    return null;
  }
  const ranked = rank(entry, input);
  return query && input.matchMode !== "suffix" && ranked.matchTier === NO_MATCH_TIER
    ? null
    : ranked;
}

function rank(entry: TraversedEntry, input: SearchInput): RankedEntry {
  const relativePath = normalizeRelativePath(input.root, entry.visiblePath);
  const lowerPath = relativePath.toLowerCase();
  const query = getRankQuery(input);
  const segments = lowerPath === "." ? [] : lowerPath.split("/");
  const pathScore = query ? scorePathMatch(query, relativePath) : null;
  const rankFields = input.plan.isPathQuery
    ? rankPathMatch(pathScore)
    : rankTextMatch({ query, lowerPath, pathFormat: input.pathFormat, pathScore, segments });
  return {
    path: entry.visiblePath,
    kind: entry.kind,
    ...rankFields,
    depth: relativePath === "." ? 0 : segments.length,
  };
}

function getRankQuery(input: SearchInput): string {
  return (
    input.plan.isPathQuery ? input.plan.normalizedQuery : input.plan.searchTerm
  ).toLowerCase();
}

function rankPathMatch(pathScore: MatchScore | null): RankFields {
  return {
    matchTier: pathScore ? Math.min(pathScore.tier, 4) : NO_MATCH_TIER,
    segmentIndex: NO_SEGMENT_INDEX,
    matchOffset: pathScore?.offset ?? NO_MATCH_OFFSET,
    fuzzyScore: pathScore?.spread ?? NO_FUZZY_SCORE,
  };
}

function rankTextMatch(input: {
  query: string;
  lowerPath: string;
  pathFormat: DirectorySuggestionPathFormat;
  pathScore: MatchScore | null;
  segments: string[];
}): RankFields {
  const { query, lowerPath, pathFormat, pathScore, segments } = input;
  const offset = lowerPath.indexOf(query);
  const fuzzyScore = scoreFuzzySubsequence(query, segments.at(-1) ?? "");
  if (!query) {
    return {
      matchTier: 3,
      segmentIndex: NO_SEGMENT_INDEX,
      matchOffset: NO_MATCH_OFFSET,
      fuzzyScore: NO_FUZZY_SCORE,
    };
  }
  const segmentRank = rankSegmentMatch({ query, segments, offset, fuzzyScore });
  if (segmentRank) return segmentRank;
  if (pathFormat === "relative" ? lowerPath.startsWith(query) : offset >= 0) {
    return {
      matchTier: 3,
      segmentIndex: NO_SEGMENT_INDEX,
      matchOffset: offset,
      fuzzyScore: fuzzyScore ?? NO_FUZZY_SCORE,
    };
  }
  if (fuzzyScore !== null) {
    return {
      matchTier: 4,
      segmentIndex: NO_SEGMENT_INDEX,
      matchOffset: offset >= 0 ? offset : NO_MATCH_OFFSET,
      fuzzyScore,
    };
  }
  return {
    matchTier: pathScore ? Math.min(pathScore.tier, 4) : NO_MATCH_TIER,
    segmentIndex: NO_SEGMENT_INDEX,
    matchOffset: pathScore?.offset ?? NO_MATCH_OFFSET,
    fuzzyScore: pathScore?.spread ?? NO_FUZZY_SCORE,
  };
}

function rankSegmentMatch(input: {
  query: string;
  segments: string[];
  offset: number;
  fuzzyScore: number | null;
}): RankFields | null {
  const { query, segments, offset, fuzzyScore } = input;
  const matchOffset = offset >= 0 ? offset : NO_MATCH_OFFSET;
  const exact = findSegmentMatchIndex(segments, (segment) => segment === query);
  if (exact >= 0) {
    return {
      matchTier: 0,
      segmentIndex: exact,
      matchOffset,
      fuzzyScore: fuzzyScore ?? NO_FUZZY_SCORE,
    };
  }
  const prefix = findSegmentMatchIndex(segments, (segment) => segment.startsWith(query));
  if (prefix >= 0) {
    return {
      matchTier: 1,
      segmentIndex: prefix,
      matchOffset,
      fuzzyScore: fuzzyScore ?? NO_FUZZY_SCORE,
    };
  }
  const substring = findSegmentMatchIndex(segments, (segment) => segment.includes(query));
  if (substring >= 0) {
    return {
      matchTier: 2,
      segmentIndex: substring,
      matchOffset,
      fuzzyScore: fuzzyScore ?? NO_FUZZY_SCORE,
    };
  }
  return null;
}

function formatEntry(
  entry: DirectorySuggestionEntry,
  root: string,
  format: DirectorySuggestionPathFormat,
): DirectorySuggestionEntry {
  return {
    path: format === "absolute" ? entry.path : normalizeRelativePath(root, entry.path),
    kind: entry.kind,
  };
}

function compareRank(left: RankedEntry, right: RankedEntry): number {
  return (
    left.matchTier - right.matchTier ||
    left.segmentIndex - right.segmentIndex ||
    left.matchOffset - right.matchOffset ||
    left.fuzzyScore - right.fuzzyScore ||
    left.depth - right.depth ||
    compareKinds(left.kind, right.kind) ||
    left.path.localeCompare(right.path)
  );
}

function compareKinds(left: DirectorySuggestionKind, right: DirectorySuggestionKind): number {
  if (left === right) return 0;
  return left === "directory" ? -1 : 1;
}

function suffixMatches(visiblePath: string, root: string, query: string): boolean {
  const querySegments = query.toLowerCase().split("/").filter(Boolean);
  if (querySegments.length === 0) return false;
  const pathSegments = normalizeRelativePath(root, visiblePath)
    .toLowerCase()
    .split("/")
    .filter(Boolean);
  const offset = pathSegments.length - querySegments.length;
  return (
    offset >= 0 && querySegments.every((segment, index) => pathSegments[offset + index] === segment)
  );
}

function parseQuery(input: {
  query: string;
  root: string;
  configuredRoot: string;
  policy: PathQueryPolicy;
  aliases: string[];
  blankBehavior: BlankQueryBehavior;
}): QueryPlan | null {
  const normalizedInput = normalizeQueryInput(input);
  if (!normalizedInput) return null;
  const { typed, rooted } = normalizedInput;
  const normalized = normalizedInput.normalized;

  if (!normalized) {
    const explicitlyBrowseRoot = rooted || typed === ".";
    if (explicitlyBrowseRoot || input.blankBehavior === "children") {
      return { isPathQuery: true, parentPart: "", searchTerm: "", normalizedQuery: "" };
    }
    if (input.blankBehavior === "tree") {
      return { isPathQuery: false, parentPart: "", searchTerm: "", normalizedQuery: "" };
    }
    return null;
  }
  if (normalizedInput.isAbsolute && isFilesystemRoot(input.root) && !normalized.includes("/")) {
    return {
      isPathQuery: true,
      parentPart: normalized,
      searchTerm: "",
      normalizedQuery: normalized,
      browseExactPath: true,
    };
  }
  const isPathQuery = rooted || (input.policy === "slashes" && normalized.includes("/"));
  const slash = normalized.lastIndexOf("/");
  return {
    isPathQuery,
    parentPart: isPathQuery && slash >= 0 ? normalized.slice(0, slash) : "",
    searchTerm: isPathQuery && slash >= 0 ? normalized.slice(slash + 1) : normalized,
    normalizedQuery: normalized,
  };
}

function normalizeQueryInput(input: {
  query: string;
  root: string;
  configuredRoot: string;
  aliases: string[];
}): { typed: string; normalized: string; rooted: boolean; isAbsolute: boolean } | null {
  const typed = input.query.trim().replace(/\\/g, "/");
  let normalized = typed;
  let rooted = false;
  let isAbsolute = false;
  for (const alias of input.aliases) {
    if (normalized === alias || normalized.startsWith(`${alias}/`)) {
      rooted = true;
      normalized = normalized.slice(alias.length).replace(/^\/+/, "");
      break;
    }
  }
  if (path.isAbsolute(normalized)) {
    isAbsolute = true;
    const browseAbsoluteDirectory = normalized.endsWith("/");
    const absolutePath = path.resolve(normalized);
    let queryRoot: string | null = null;
    if (isPathInsideRoot(input.root, absolutePath)) {
      queryRoot = input.root;
    } else if (isPathInsideRoot(input.configuredRoot, absolutePath)) {
      queryRoot = input.configuredRoot;
    }
    if (!queryRoot) return null;
    rooted = true;
    normalized = normalizeRelativePath(queryRoot, absolutePath);
    if (browseAbsoluteDirectory && normalized !== ".") {
      normalized = `${normalized}/`;
    }
  }
  if (normalized.startsWith("./")) rooted = true;
  normalized = normalized.replace(/^\.\/+/, "").replace(/\/{2,}/g, "/");
  if (normalized === "." && (rooted || typed === ".")) {
    normalized = "";
  }
  return { typed, normalized, rooted, isAbsolute };
}

function isFilesystemRoot(inputPath: string): boolean {
  return path.relative(path.parse(inputPath).root, inputPath) === "";
}

async function resolveDirectory(inputPath: string): Promise<string | null> {
  // A root that cannot be read has no matches. A broken worker is an error the caller must see.
  const resolved = await realpath(path.resolve(inputPath)).catch((error: unknown) => {
    if (error instanceof FilesystemWorkerError) throw error;
    return null;
  });
  if (!resolved) return null;
  const info = await stat(resolved).catch(() => null);
  return info?.kind === "directory" ? resolved : null;
}

const sortedListings = new WeakMap<Promise<FilesystemEntry[]>, Promise<RawChildEntry[] | null>>();

function sortSharedListing(listing: Promise<FilesystemEntry[]>): Promise<RawChildEntry[] | null> {
  let sorted = sortedListings.get(listing);
  if (!sorted) {
    sorted = listing.then(
      (entries) =>
        entries
          .filter((entry): entry is RawChildEntry => entry.kind !== "other")
          .sort((left, right) => left.name.localeCompare(right.name)),
      (error: unknown) =>
        error instanceof StalledFilesystemCallError || error instanceof FilesystemWorkerError
          ? null
          : [],
    );
    sortedListings.set(listing, sorted);
  }
  return sorted;
}

async function* readChildren(directory: string, input: SearchInput): AsyncGenerator<ChildEntry> {
  if (input.signal.aborted) return;
  const directoryInfo = await stat(directory).catch(() => null);
  if (directoryInfo?.kind !== "directory") return;

  const cached = CAN_VALIDATE_DIRECTORY_CACHE_FROM_METADATA
    ? directoryListCache.get(directory)
    : undefined;
  let rawEntries: RawChildEntry[];
  if (
    cached &&
    cached.modifiedAtMs === directoryInfo.mtimeMs &&
    cached.changedAtMs === directoryInfo.ctimeMs
  ) {
    rawEntries = cached.entries;
  } else {
    // A listing with no answer is unknown, not empty, so it is not cached and the folder is read
    // again next time.
    const listing = await sortSharedListing(
      readdir(directory, {
        read: input.readDirectory,
        timeoutMs: input.readTimeoutMs,
      }),
    );
    if (!listing) return;
    rawEntries = listing;
    if (CAN_VALIDATE_DIRECTORY_CACHE_FROM_METADATA) {
      directoryListCache.set(directory, {
        modifiedAtMs: directoryInfo.mtimeMs,
        changedAtMs: directoryInfo.ctimeMs,
        entries: rawEntries,
      });
    }
  }

  for (const rawEntry of rawEntries) {
    const entry = await resolveChild(directory, rawEntry);
    if (entry) yield entry;
  }
}

async function loadGitIgnoredPaths(root: string): Promise<Set<string>> {
  const now = Date.now();
  const cached = gitIgnoredPathsCache.get(root);
  if (cached && cached.expiresAt > now) return cached.paths;

  const paths = listGitIgnoredPaths(root).catch(() => new Set<string>());

  gitIgnoredPathsCache.set(root, {
    expiresAt: now + GIT_IGNORED_PATHS_CACHE_TTL_MS,
    paths,
  });
  pruneGitIgnoredPathsCache(now);
  return paths;
}

// An ignored directory that is itself a Git repository is someone's code checked out inside the
// workspace (a workspace of several repositories ignores each one to keep its own status clean),
// not build output, so it stays searchable. Its own ignore rules then apply inside it.
async function listGitIgnoredPaths(root: string, depth = 0): Promise<Set<string>> {
  const result = await runGitCommand(
    ["ls-files", "-o", "-i", "--directory", "--exclude-standard", "-z"],
    { cwd: root, envOverlay: { GIT_OPTIONAL_LOCKS: "0" }, timeout: 10_000 },
  );
  const ignored = new Set<string>();
  for (const relativePath of result.stdout.split("\0").filter(Boolean)) {
    const absolutePath = path.resolve(root, relativePath.replace(/\/$/, ""));
    if (!relativePath.endsWith("/") || depth >= MAX_NESTED_REPOSITORY_DEPTH) {
      ignored.add(absolutePath);
      continue;
    }
    const nestedGit = await lstat(path.join(absolutePath, ".git")).catch(() => null);
    if (!nestedGit) {
      ignored.add(absolutePath);
      continue;
    }
    const nested = await listGitIgnoredPaths(absolutePath, depth + 1).catch(
      () => new Set<string>(),
    );
    for (const nestedPath of nested) ignored.add(nestedPath);
  }
  return ignored;
}

function pruneGitIgnoredPathsCache(now: number): void {
  if (gitIgnoredPathsCache.size <= GIT_IGNORED_PATHS_CACHE_MAX_ENTRIES) return;
  for (const [key, entry] of gitIgnoredPathsCache) {
    if (entry.expiresAt <= now) gitIgnoredPathsCache.delete(key);
  }
  while (gitIgnoredPathsCache.size > GIT_IGNORED_PATHS_CACHE_MAX_ENTRIES) {
    const key = gitIgnoredPathsCache.keys().next().value;
    if (!key) return;
    gitIgnoredPathsCache.delete(key);
  }
}

async function resolveChild(directory: string, entry: RawChildEntry): Promise<ChildEntry | null> {
  const visiblePath = path.join(directory, entry.name);
  if (entry.kind !== "symlink") {
    return { name: entry.name, resolvedPath: visiblePath, kind: entry.kind, viaSymlink: false };
  }

  const resolvedPath = await realpath(visiblePath).catch(() => null);
  if (!resolvedPath) return null;
  const info = await stat(resolvedPath).catch(() => null);
  const kind = getEntryKind(info);
  return kind ? { name: entry.name, resolvedPath, kind, viaSymlink: true } : null;
}

function getEntryKind(info: FilesystemInfo | null): DirectorySuggestionKind | null {
  return info?.kind === "directory" || info?.kind === "file" ? info.kind : null;
}

function normalizeLimit(limit: number | undefined): number {
  const candidate =
    typeof limit === "number" && Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, candidate));
}

function normalizeRelativePath(root: string, absolutePath: string): string {
  const relative = path.relative(root, absolutePath);
  return relative ? relative.split(path.sep).join("/") : ".";
}

function scoreFuzzySubsequence(query: string, candidate: string): number | null {
  let queryIndex = 0;
  let first = -1;
  let previous = -1;
  let gaps = 0;
  for (let index = 0; index < candidate.length && queryIndex < query.length; index += 1) {
    if (candidate[index] !== query[queryIndex]) continue;
    if (first < 0) first = index;
    if (previous >= 0) gaps += index - previous - 1;
    previous = index;
    queryIndex += 1;
  }
  return queryIndex === query.length && first >= 0 ? first + gaps : null;
}

function findSegmentMatchIndex(
  segments: string[],
  predicate: (segment: string) => boolean,
): number {
  return segments.findIndex((segment) => predicate(segment));
}

function sameEntry(left: DirectorySuggestionEntry, right: DirectorySuggestionEntry): boolean {
  return left.path === right.path && left.kind === right.kind;
}
