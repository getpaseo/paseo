import { join } from "node:path";
import {
  detectReftableStorage,
  REFTABLE_HEAD_TARGET,
  type ResolvedGitDirs,
} from "./git-dir-layout.js";
import { ownRetainedString } from "./own-retained-string.js";
import { readPackedRefOid } from "./packed-refs.js";
import {
  branchNameFromHeadsRef,
  isPerWorktreeRef,
  isSafeRefName,
  parseObjectId,
  parseSymrefLine,
  trimGitSpace,
} from "./ref-name.js";
import { MAX_REF_FILE_BYTES, readSafeUtf8File } from "./safe-file-read.js";

const MAX_SYMREF_DEPTH = 5;

const RELOCATING_REF_ENV_KEYS = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_REPLACE_REF_BASE",
] as const;

export type HeadFallbackReason =
  | "reftable"
  | "unreadable"
  | "symlink_ref"
  | "unsafe_ref"
  | "symref_depth"
  | "oversized_packed_refs"
  | "relocating_env"
  | "invalid_format";

export type HeadState =
  | {
      readonly kind: "branch";
      readonly branch: string;
      readonly ref: string;
      readonly headOid: string;
    }
  | {
      readonly kind: "unborn";
      readonly branch: string;
      readonly ref: string;
      readonly headOid: null;
    }
  | {
      readonly kind: "detached";
      readonly headOid: string;
      readonly rebaseBranch: string | null;
    }
  | { readonly kind: "fallback"; readonly reason: HeadFallbackReason };

export type ResolvedHeadState = Exclude<HeadState, { kind: "fallback" }>;

export type RefOidResult =
  | { readonly kind: "oid"; readonly oid: string }
  | { readonly kind: "missing" }
  | { readonly kind: "fallback"; readonly reason: HeadFallbackReason };

export interface HeadReadEnvOptions {
  readonly env?: NodeJS.ProcessEnv;
}

/** True when relocating `GIT_*` environment variables override repository paths. */
export function hasRelocatingGitRefEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return RELOCATING_REF_ENV_KEYS.some((key) => Boolean(env[key]));
}

type RebaseHeadReadResult =
  | { readonly kind: "ok"; readonly branch: string | null }
  | { readonly kind: "fallback"; readonly reason: HeadFallbackReason };

const REBASE_HEAD_CANDIDATES = [
  ["rebase-merge", "head-name"],
  ["rebase-apply", "head-name"],
] as const;

async function readRebaseHeadBranchStrict(gitDir: string): Promise<RebaseHeadReadResult> {
  for (const segments of REBASE_HEAD_CANDIDATES) {
    const outcome = await readSafeUtf8File(join(gitDir, ...segments), {
      maxBytes: MAX_REF_FILE_BYTES,
      noFollow: true,
    });
    if (outcome.kind === "missing" || outcome.kind === "directory") {
      continue;
    }
    if (outcome.kind === "symlink") {
      return { kind: "fallback", reason: "symlink_ref" };
    }
    if (outcome.kind === "unreadable") {
      return { kind: "fallback", reason: "unreadable" };
    }
    if (outcome.kind === "too_large" || outcome.kind === "invalid_utf8") {
      return { kind: "fallback", reason: "invalid_format" };
    }
    const trimmed = trimGitSpace(outcome.text);
    if (trimmed.length === 0) {
      continue;
    }
    const branch = branchNameFromHeadsRef(trimmed) ?? ownRetainedString(trimmed);
    return { kind: "ok", branch };
  }
  return { kind: "ok", branch: null };
}

/**
 * Reads the original branch name during an interactive (`rebase-merge/head-name`) or apply
 * (`rebase-apply/head-name`) rebase without spawning `git`. Preserves trailing non-ASCII
 * whitespace (such as NBSP) in branch names.
 */
export async function readRebaseHeadBranch(gitDir: string): Promise<string | null> {
  const result = await readRebaseHeadBranchStrict(gitDir);
  return result.kind === "ok" ? result.branch : null;
}

function looseRefPath(dirs: ResolvedGitDirs, refName: string): string {
  const baseDir = isPerWorktreeRef(refName) ? dirs.gitDir : dirs.commonDir;
  return join(baseDir, ...refName.split("/"));
}

async function resolveLooseOrPackedRef(
  dirs: ResolvedGitDirs,
  initialRef: string,
  initialHopCount: number,
  visited: Set<string>,
): Promise<
  | { readonly kind: "oid"; readonly oid: string; readonly finalRef: string }
  | { readonly kind: "missing"; readonly finalRef: string }
  | { readonly kind: "fallback"; readonly reason: HeadFallbackReason }
> {
  let current = initialRef;
  for (let hops = initialHopCount; hops <= MAX_SYMREF_DEPTH; hops += 1) {
    if (!isSafeRefName(current)) {
      return { kind: "fallback", reason: "unsafe_ref" };
    }
    const loose = await readSafeUtf8File(looseRefPath(dirs, current), {
      maxBytes: MAX_REF_FILE_BYTES,
      noFollow: true,
    });
    if (loose.kind === "symlink") {
      return { kind: "fallback", reason: "symlink_ref" };
    }
    if (loose.kind === "unreadable") {
      return { kind: "fallback", reason: "unreadable" };
    }
    if (loose.kind === "too_large" || loose.kind === "invalid_utf8") {
      return { kind: "fallback", reason: "invalid_format" };
    }
    if (loose.kind === "missing" || loose.kind === "directory") {
      if (isPerWorktreeRef(current)) {
        return { kind: "missing", finalRef: ownRetainedString(current) };
      }
      const packed = await readPackedRefOid(dirs.commonDir, current);
      if (packed.kind === "oid") {
        return { kind: "oid", oid: packed.oid, finalRef: ownRetainedString(current) };
      }
      if (packed.kind === "missing") {
        return { kind: "missing", finalRef: ownRetainedString(current) };
      }
      return packed;
    }

    const trimmed = trimGitSpace(loose.text);
    const symref = parseSymrefLine(trimmed);
    if (symref !== null) {
      if (symref.kind === "invalid") {
        return { kind: "fallback", reason: "invalid_format" };
      }
      if (symref.target === REFTABLE_HEAD_TARGET) {
        return { kind: "fallback", reason: "reftable" };
      }
      if (!isSafeRefName(symref.target)) {
        return { kind: "fallback", reason: "unsafe_ref" };
      }
      if (visited.has(symref.target) || hops >= MAX_SYMREF_DEPTH) {
        return { kind: "fallback", reason: "symref_depth" };
      }
      visited.add(symref.target);
      current = symref.target;
      continue;
    }

    const oid = parseObjectId(trimmed);
    if (!oid) {
      return { kind: "fallback", reason: "invalid_format" };
    }
    return { kind: "oid", oid, finalRef: ownRetainedString(current) };
  }

  return { kind: "fallback", reason: "symref_depth" };
}

/**
 * Resolves a single Git ref (`refs/heads/...`, `refs/remotes/...`, `refs/worktree/...`, etc.)
 * directly from `.git` loose refs and `packed-refs`, failing closed on ambiguity or I/O errors.
 */
export async function readValidatedRefOid(
  dirs: ResolvedGitDirs,
  fullRef: string,
  options?: HeadReadEnvOptions,
): Promise<RefOidResult> {
  if (hasRelocatingGitRefEnv(options?.env)) {
    return { kind: "fallback", reason: "relocating_env" };
  }
  if (!isSafeRefName(fullRef)) {
    return { kind: "fallback", reason: "unsafe_ref" };
  }
  const storage = await detectReftableStorage(dirs);
  if (storage === "reftable") {
    return { kind: "fallback", reason: "reftable" };
  }
  if (storage === "unreadable") {
    return { kind: "fallback", reason: "unreadable" };
  }

  const visited = new Set<string>([fullRef]);
  const resolved = await resolveLooseOrPackedRef(dirs, fullRef, 0, visited);
  if (resolved.kind === "oid") {
    return { kind: "oid", oid: resolved.oid };
  }
  if (resolved.kind === "missing") {
    return { kind: "missing" };
  }
  return resolved;
}

/**
 * Reads the validated `HEAD` state (attached branch, unborn branch, or detached commit with
 * optional mid-rebase branch) directly from `(gitDir, commonDir)`, failing closed on reftable,
 * symlinked refs, unsafe ref names, deep/cyclic symrefs, oversized `packed-refs`, relocating env
 * vars, or transient unreadable files.
 */
export async function readValidatedHeadState(
  dirs: ResolvedGitDirs,
  options?: HeadReadEnvOptions,
): Promise<HeadState> {
  if (hasRelocatingGitRefEnv(options?.env)) {
    return { kind: "fallback", reason: "relocating_env" };
  }

  const headOutcome = await readSafeUtf8File(join(dirs.gitDir, "HEAD"), {
    maxBytes: MAX_REF_FILE_BYTES,
    noFollow: true,
  });
  if (headOutcome.kind === "symlink") {
    return { kind: "fallback", reason: "symlink_ref" };
  }
  if (headOutcome.kind === "unreadable") {
    return { kind: "fallback", reason: "unreadable" };
  }
  if (headOutcome.kind !== "ok") {
    return { kind: "fallback", reason: "invalid_format" };
  }

  const trimmed = trimGitSpace(headOutcome.text);
  if (trimmed.length === 0) {
    return { kind: "fallback", reason: "invalid_format" };
  }

  const symref = parseSymrefLine(trimmed);
  if (symref?.kind === "symref" && symref.target === REFTABLE_HEAD_TARGET) {
    return { kind: "fallback", reason: "reftable" };
  }

  const storage = await detectReftableStorage(dirs);
  if (storage === "reftable") {
    return { kind: "fallback", reason: "reftable" };
  }
  if (storage === "unreadable") {
    return { kind: "fallback", reason: "unreadable" };
  }

  if (symref === null) {
    const headOid = parseObjectId(trimmed);
    if (!headOid) {
      return { kind: "fallback", reason: "invalid_format" };
    }
    const rebase = await readRebaseHeadBranchStrict(dirs.gitDir);
    if (rebase.kind === "fallback") {
      return rebase;
    }
    return {
      kind: "detached",
      headOid,
      rebaseBranch: rebase.branch,
    };
  }

  if (symref.kind === "invalid") {
    return { kind: "fallback", reason: "invalid_format" };
  }
  if (!isSafeRefName(symref.target)) {
    return { kind: "fallback", reason: "unsafe_ref" };
  }

  const visited = new Set<string>(["HEAD", symref.target]);
  const resolved = await resolveLooseOrPackedRef(dirs, symref.target, 1, visited);
  if (resolved.kind === "fallback") {
    return resolved;
  }

  const branch = branchNameFromHeadsRef(resolved.finalRef);
  if (!branch) {
    return { kind: "fallback", reason: "invalid_format" };
  }
  if (resolved.kind === "missing") {
    return {
      kind: "unborn",
      branch,
      ref: resolved.finalRef,
      headOid: null,
    };
  }
  return {
    kind: "branch",
    branch,
    ref: resolved.finalRef,
    headOid: resolved.oid,
  };
}
