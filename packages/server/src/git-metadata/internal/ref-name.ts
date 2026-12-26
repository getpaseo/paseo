import { ownRetainedString } from "./own-retained-string.js";

/** SHA-1 (40 hex chars) or SHA-256 (64 hex chars) Git object ID. */
export const OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

const REFS_HEADS_PREFIX = "refs/heads/";

function isAsciiGitSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/**
 * Strips leading and trailing ASCII whitespace (` `, `\t`, `\r`, `\n`) only.
 * Preserves non-ASCII whitespace such as trailing U+00A0 NBSP in branch names,
 * matching Git's own ref parsing.
 */
export function trimGitSpace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isAsciiGitSpace(text.charCodeAt(start))) {
    start += 1;
  }
  while (end > start && isAsciiGitSpace(text.charCodeAt(end - 1))) {
    end -= 1;
  }
  return text.slice(start, end);
}

/**
 * Validates that a Git ref name is safe to join against a `.git` directory across POSIX and Windows.
 * Blocks empty refs, absolute paths, `..` / `.` segments, `//`, `\`, `:`, and NUL bytes.
 */
export function isSafeRefName(ref: string): boolean {
  const len = ref.length;
  if (
    len === 0 ||
    ref.includes("\\") ||
    ref.includes(":") ||
    ref.includes("\0") ||
    ref.charCodeAt(0) === 0x2f ||
    ref.charCodeAt(len - 1) === 0x2f
  ) {
    return false;
  }
  let start = 0;
  while (start <= len) {
    const slash = ref.indexOf("/", start);
    const end = slash === -1 ? len : slash;
    const partLen = end - start;
    if (partLen === 0) {
      return false;
    }
    if (partLen === 1 && ref.charCodeAt(start) === 0x2e) {
      return false;
    }
    if (partLen === 2 && ref.charCodeAt(start) === 0x2e && ref.charCodeAt(start + 1) === 0x2e) {
      return false;
    }
    if (slash === -1) {
      break;
    }
    start = slash + 1;
  }
  return true;
}

/** Validates and detaches a 40- or 64-character hex OID (normalized to lowercase). */
export function parseObjectId(value: string): string | null {
  if (!OBJECT_ID_PATTERN.test(value)) {
    return null;
  }
  return ownRetainedString(value.toLowerCase());
}

/**
 * Returns true when a ref lives in the per-worktree `gitDir` rather than `commonDir`.
 * Matches Git's `is_per_worktree_ref`: root pseudorefs (no `/`), `refs/worktree/`,
 * `refs/bisect/`, and `refs/rewritten/`.
 */
export function isPerWorktreeRef(ref: string): boolean {
  if (!ref.includes("/")) {
    return true;
  }
  return (
    ref.startsWith("refs/worktree/") ||
    ref.startsWith("refs/bisect/") ||
    ref.startsWith("refs/rewritten/")
  );
}

/** Strips `refs/heads/` prefix if present, returning null for empty branch names. */
export function branchNameFromHeadsRef(ref: string): string | null {
  if (!ref.startsWith(REFS_HEADS_PREFIX)) {
    return null;
  }
  const branch = ref.slice(REFS_HEADS_PREFIX.length);
  return branch.length > 0 ? ownRetainedString(branch) : null;
}

/**
 * Parses a `ref: <target>` symbolic ref line using ASCII-only trimming.
 * Returns `null` when the text is not a symref line, `{ kind: "invalid" }` when malformed,
 * or `{ kind: "symref", target }` when well-formed (target still needs `isSafeRefName`).
 */
export function parseSymrefLine(
  trimmedText: string,
): { readonly kind: "symref"; readonly target: string } | { readonly kind: "invalid" } | null {
  if (!trimmedText.startsWith("ref:")) {
    return null;
  }
  const target = trimGitSpace(trimmedText.slice("ref:".length));
  if (target.length === 0 || /[ \t\r\n]/.test(target)) {
    return { kind: "invalid" };
  }
  return { kind: "symref", target };
}

const SYNTHETIC_PR_REMOTE_PREFIX = "paseo-pr-";

/** Returns true for synthetic per-PR remotes created by Paseo (e.g. `paseo-pr-123`). */
export function isSyntheticPrRemote(remote: string): boolean {
  return remote.startsWith(SYNTHETIC_PR_REMOTE_PREFIX);
}

/**
 * Deduplicates and orders remote names longest-first (tie-breaking lexicographically) so
 * slash-containing remotes like `team/company` claim `refs/remotes/team/company/main`
 * before a shorter prefix remote like `team`.
 */
export function sortGitRemoteNames(remotes: Iterable<string>): string[] {
  return Array.from(new Set(remotes), (remote) => ownRetainedString(remote)).sort(
    (a, b) => b.length - a.length || a.localeCompare(b),
  );
}
