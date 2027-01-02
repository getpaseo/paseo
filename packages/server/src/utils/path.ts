import os from "node:os";
import { existsSync, realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import nodePath from "node:path";

export function pathExistsSync(value: string): boolean {
  return existsSync(value);
}

/**
 * Expand tilde in path to home directory
 */
export function expandTilde(path: string): string {
  if (path.startsWith("~/")) {
    const homeDir = process.env.HOME || os.homedir();
    return path.replace("~", homeDir);
  }
  if (path === "~") {
    return process.env.HOME || os.homedir();
  }
  return path;
}

/**
 * Compare two path strings as filesystem-equivalent for cwd filtering.
 *
 * This is a string-only comparison: it normalizes separators and dot segments,
 * ignores trailing separators, strips Windows namespace prefixes, and
 * case-folds only when comparing as Windows. It does not resolve symlinks or
 * check whether either path exists.
 */
/** `path` and every directory above it. */
export function selfAndAncestors(path: string): string[] {
  const platformPath = looksLikeDefiniteWindowsPath(path) ? nodePath.win32 : nodePath;
  const paths = [path];
  let parent = platformPath.dirname(path);
  while (parent !== paths[paths.length - 1]) {
    paths.push(parent);
    parent = platformPath.dirname(parent);
  }
  return paths;
}

export function areEquivalentPaths(left: string, right: string): boolean {
  const compareAsWindows = shouldCompareAsWindows(left, right);
  return (
    normalizePathForComparison(left, compareAsWindows) ===
    normalizePathForComparison(right, compareAsWindows)
  );
}

/**
 * Canonical lookup key for `areEquivalentPaths`-compatible Map/Set indexing.
 * Preserves POSIX case sensitivity and folds definite Windows paths.
 */
export function pathComparisonKey(value: string): string {
  return normalizePathForComparison(value, looksLikeDefiniteWindowsPath(value));
}

export function createPathEquivalenceMatcher(target: string): (candidate: string) => boolean {
  const targetLooksWindows = looksLikeDefiniteWindowsPath(target);
  const compareAsWindows = targetLooksWindows;
  const normalizedTarget = normalizePathForComparison(target, compareAsWindows);

  return (candidate) => {
    const candidateCompareAsWindows = compareAsWindows || looksLikeDefiniteWindowsPath(candidate);
    const comparableTarget =
      candidateCompareAsWindows === compareAsWindows
        ? normalizedTarget
        : normalizePathForComparison(target, candidateCompareAsWindows);
    return normalizePathForComparison(candidate, candidateCompareAsWindows) === comparableTarget;
  };
}

export function createRealpathAwarePathMatcher(target: string): (candidate: string) => boolean {
  const targetMatchers = collectPathVariants(target).map((variant) =>
    createPathEquivalenceMatcher(variant),
  );

  return (candidate) => {
    const candidateVariants = collectPathVariants(candidate);
    return candidateVariants.some((variant) => targetMatchers.some((matches) => matches(variant)));
  };
}

let pathContainmentChecks: number | null = null;

// Containment is re-derived from scratch on every call. A tree walk that asks it per entry, or
// per ancestor of every entry, costs more than reading the tree does, so tests count the calls.
export function startPathContainmentMetrics(): void {
  pathContainmentChecks = 0;
}

export function stopPathContainmentMetrics(): number {
  const checks = pathContainmentChecks ?? 0;
  pathContainmentChecks = null;
  return checks;
}

export interface PathContainmentOptions {
  roots: Iterable<string>;
  compareAsWindows: boolean;
}

export interface PathContainmentMatcher {
  /** True when `candidate` is one of the compiled roots or lies beneath one. */
  matches(candidate: string): boolean;
  /** True only when `candidate` itself is one of the compiled roots (O(1) lookup). */
  matchesExact(candidate: string): boolean;
}

function toComparableContainmentPath(value: string, compareAsWindows: boolean): string {
  if (
    !compareAsWindows &&
    value.length > 1 &&
    !value.endsWith("/") &&
    !value.includes("/.") &&
    !value.includes("//")
  ) {
    return value;
  }
  return normalizePathForComparison(value, compareAsWindows);
}

/** Compile lexical subtree membership without scanning unrelated roots per candidate. */
export function createPathContainmentMatcher({
  roots,
  compareAsWindows,
}: PathContainmentOptions): PathContainmentMatcher {
  const pathApi = compareAsWindows ? nodePath.win32 : nodePath.posix;
  const indexed = new Set(
    Array.from(roots, (root) => normalizePathForComparison(root, compareAsWindows)),
  );
  if (indexed.size === 0) {
    return {
      matches: () => false,
      matchesExact: () => false,
    };
  }
  return {
    matches(candidate) {
      let current = toComparableContainmentPath(candidate, compareAsWindows);
      for (;;) {
        if (indexed.has(current)) return true;
        const parent = pathApi.dirname(current);
        if (parent === current) return false;
        current = parent;
      }
    },
    matchesExact(candidate) {
      return indexed.has(toComparableContainmentPath(candidate, compareAsWindows));
    },
  };
}

export function isPathInsideRoot(root: string, candidate: string): boolean {
  if (pathContainmentChecks !== null) pathContainmentChecks += 1;
  return getRelativePathInsideRoot(root, candidate) !== null;
}

/** Binds the resolver, so the normalizer stays unary and can be passed to `map`. */
export function createPathIdentityNormalizer(
  resolver: SyncRealpath = realpathSync,
): (value: string) => string {
  return (value) => identifyPath(value, (path) => resolveSyncRealpath(path, resolver));
}

export const normalizePathForIdentity = createPathIdentityNormalizer();

/**
 * `normalizePathForIdentity` for many paths at once: a shared parent is resolved once, and a missing
 * directory costs no thrown error.
 */
export function createPathIdentityResolver(
  resolver: SyncRealpath = realpathSync,
): (value: string) => string {
  const resolved = new Map<string, string | null>();
  function lookup(path: string): string | null {
    let target = resolved.get(path);
    if (target === undefined) {
      target = existsSync(path) ? resolveSyncRealpath(path, resolver) : null;
      resolved.set(path, target);
    }
    return target;
  }
  return (value) => identifyPath(value, lookup);
}

function identifyPath(value: string, lookup: (path: string) => string | null): string {
  for (const { path, tail } of identityAncestors(value)) {
    const target = lookup(path);
    if (target) return pathIdentity(target, tail);
  }
  return pathIdentity(value, []);
}

export async function normalizePathForIdentityAsync({
  value,
  lookup,
}: {
  value: string;
  lookup: (path: string) => Promise<string | null>;
}): Promise<string> {
  for (const { path, tail } of identityAncestors(value)) {
    const resolved = await lookup(path);
    if (resolved) return pathIdentity(resolved, tail);
  }
  return pathIdentity(value, []);
}

/**
 * Returns the candidate's relative suffix when it is inside root.
 *
 * The suffix is derived from the same lexical path pair used to prove
 * containment. Callers that map an existing filesystem path into a new root
 * must keep those two operations coupled.
 */
export function getRealpathAwareRelativePath(root: string, candidate: string): string | null {
  return matchRelativePathVariants({
    rootVariants: collectPathVariants(root),
    candidateVariants: collectPathVariants(candidate),
  });
}

/**
 * Asynchronous counterpart to `getRealpathAwareRelativePath` for hot paths that forbid
 * synchronous filesystem IO (e.g. git status refreshes during file observation). Resolves
 * `realpath` for both paths first so nested directory symlinks map to their canonical locations,
 * falling back to lexical comparison only when `realpath` fails for a non-existent path.
 */
export async function getRealpathAwareRelativePathAsync({
  root,
  candidate,
  resolvedRoot: preResolvedRoot,
}: {
  root: string;
  candidate: string;
  /** Optional already-resolved `realpath(root)` to avoid repeating the root syscall on hot paths. */
  resolvedRoot?: string | null;
}): Promise<string | null> {
  const [resolvedRoot, resolvedCandidate] = await Promise.all([
    preResolvedRoot !== undefined ? preResolvedRoot : resolveAsyncRealpath(root),
    resolveAsyncRealpath(candidate),
  ]);
  if (resolvedRoot !== null && resolvedCandidate !== null) {
    return getRelativePathInsideRoot(resolvedRoot, resolvedCandidate);
  }
  const rootVariants = resolvedRoot !== null ? [resolvedRoot, root] : [root];
  const candidateVariants =
    resolvedCandidate !== null ? [resolvedCandidate, candidate] : [candidate];
  return matchRelativePathVariants({ rootVariants, candidateVariants });
}

function matchRelativePathVariants({
  rootVariants,
  candidateVariants,
}: {
  rootVariants: readonly string[];
  candidateVariants: readonly string[];
}): string | null {
  for (const rootVariant of rootVariants) {
    for (const candidateVariant of candidateVariants) {
      const relativePath = getRelativePathInsideRoot(rootVariant, candidateVariant);
      if (relativePath !== null) return relativePath;
    }
  }

  return null;
}

export function isRealpathInsideRoot(root: string, candidate: string): boolean {
  return getRealpathAwareRelativePath(root, candidate) !== null;
}

export async function isRealpathInsideRootAsync(root: string, candidate: string): Promise<boolean> {
  return (await getRealpathAwareRelativePathAsync({ root, candidate })) !== null;
}

export function getRelativePathInsideRoot(root: string, candidate: string): string | null {
  const compareAsWindows = shouldCompareAsWindows(root, candidate);
  const platformPath = compareAsWindows ? nodePath.win32 : nodePath.posix;
  const normalizedRoot = normalizePathForComparison(root, compareAsWindows);
  const normalizedCandidate = normalizePathForComparison(candidate, compareAsWindows);
  const comparableRelative = platformPath.relative(normalizedRoot, normalizedCandidate);

  const isOutsideRoot =
    comparableRelative === ".." ||
    comparableRelative.startsWith(`..${platformPath.sep}`) ||
    platformPath.isAbsolute(comparableRelative);
  if (isOutsideRoot) {
    return null;
  }

  const casePreservingRoot = normalizePathPreservingCase(root, compareAsWindows);
  const casePreservingCandidate = normalizePathPreservingCase(candidate, compareAsWindows);
  return platformPath.relative(casePreservingRoot, casePreservingCandidate);
}

function collectPathVariants(value: string): string[] {
  const variants = new Set<string>([value]);
  for (const resolvedPath of resolveRealpathVariants(value)) {
    variants.add(resolvedPath);
  }
  return Array.from(variants);
}

async function resolveAsyncRealpath(value: string): Promise<string | null> {
  try {
    return await realpath(value);
  } catch {
    // Fall back to lexical comparison when the path does not exist or cannot be resolved.
    return null;
  }
}

/**
 * Both spellings, so containment can match either: `realpathSync` keeps the requested casing on
 * case-insensitive filesystems, and the two can disagree about `..` after a symlink.
 */
function resolveRealpathVariants(value: string): string[] {
  const variants = [tryRealpath(realpathSync.native, value), tryRealpath(realpathSync, value)];
  return variants.filter((variant) => variant !== null);
}

export interface SyncRealpath {
  (path: string): string;
  native(path: string): string;
}

/** One canonical spelling. The slower JavaScript resolver runs only when the native one fails. */
function resolveSyncRealpath(value: string, resolver: SyncRealpath): string | null {
  return tryRealpath(resolver.native, value) ?? tryRealpath(resolver, value);
}

function tryRealpath(resolve: (path: string) => string, value: string): string | null {
  try {
    return resolve(value);
  } catch {
    // Path may not exist, or the platform may reject this link flavor.
    return null;
  }
}

function* identityAncestors(value: string) {
  if (process.platform !== "win32" && looksLikeDefiniteWindowsPath(value)) return;
  const tail: string[] = [];
  let path = value;
  while (true) {
    yield { path, tail };
    const parent = nodePath.dirname(path);
    if (parent === path) return;
    tail.push(nodePath.basename(path));
    path = parent;
  }
}

function pathIdentity(root: string, tail: readonly string[]): string {
  const canonical = tail.length === 0 ? root : nodePath.join(root, ...tail.toReversed());
  return normalizePathForComparison(canonical, looksLikeDefiniteWindowsPath(canonical));
}

function shouldCompareAsWindows(left: string, right: string): boolean {
  return looksLikeDefiniteWindowsPath(left) || looksLikeDefiniteWindowsPath(right);
}

/**
 * True when `value`'s shape identifies it as a Windows path (drive letter,
 * `\\?\` device namespace, or UNC), independent of the host platform. Callers
 * that fold case for Windows-looking paths (this module's own comparisons,
 * and `pruneKnownDirectories` in `workspace-git-service.ts`, which needs the
 * same decision without paying for a realpath syscall) must all agree on this
 * one rule — do not reimplement the pattern.
 */
export function looksLikeDefiniteWindowsPath(value: string): boolean {
  return (
    /^[a-zA-Z]:[\\/]/u.test(value) ||
    /^[/\\]{2}\?[/\\]/u.test(value) ||
    /^\\{2}[^/\\]+[/\\][^/\\]+/u.test(value)
  );
}

export function normalizePathForComparison(value: string, compareAsWindows: boolean): string {
  const normalized = normalizePathPreservingCase(value, compareAsWindows);
  return compareAsWindows ? normalized.toLowerCase() : normalized;
}

export function normalizePathPreservingCase(value: string, compareAsWindows: boolean): string {
  const platformPath = compareAsWindows ? nodePath.win32 : nodePath.posix;
  const comparableValue = compareAsWindows ? stripWindowsNamespacePrefix(value) : value;
  const platformNormalized = platformPath.normalize(comparableValue);
  return stripTrailingSeparators(
    platformNormalized,
    platformPath.parse(platformNormalized).root,
    compareAsWindows,
  );
}

function stripWindowsNamespacePrefix(value: string): string {
  const driveMatch = value.match(/^[/\\]{2}\?[/\\]([a-zA-Z]:)[/\\](.*)$/u);
  const drivePrefix = driveMatch?.[1];
  if (drivePrefix) {
    return `${drivePrefix}\\${driveMatch[2] ?? ""}`;
  }

  const uncMatch = value.match(/^[/\\]{2}\?[/\\]UNC[/\\]([^/\\]+)[/\\]([^/\\]+)(?:[/\\](.*))?$/iu);
  const uncServer = uncMatch?.[1];
  const uncShare = uncMatch?.[2];
  if (uncServer && uncShare) {
    const uncRest = uncMatch[3];
    return `\\\\${uncServer}\\${uncShare}${uncRest !== undefined ? `\\${uncRest}` : ""}`;
  }

  return value;
}

function stripTrailingSeparators(value: string, root: string, compareAsWindows: boolean): string {
  const separatorPattern = compareAsWindows ? /[\\/]/u : /\//u;
  let result = value;
  while (result.length > root.length && separatorPattern.test(result.at(-1) ?? "")) {
    result = result.slice(0, -1);
  }
  return result;
}
