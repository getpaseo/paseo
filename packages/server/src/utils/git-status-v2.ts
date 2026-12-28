import type { Logger } from "pino";
import { READ_ONLY_GIT_ENV } from "../server/checkout-git-utils.js";
import type { RunGitCommand } from "./run-git-command.js";

export interface GitStatusPorcelainV2 {
  headOid: string | null;
  /** Exact stored branch name (never prefixed with `heads/`), or `null` when detached/unborn. */
  branchHead: string | null;
  isDetached: boolean;
  isUnborn: boolean;
  /** Short upstream spelling from `# branch.upstream` (e.g. `origin/main` or local `main`). */
  upstreamName: string | null;
  upstreamGone: boolean;
  upstreamAheadBehind: { ahead: number; behind: number } | null;
  isDirty: boolean;
  hasUntracked: boolean;
  /** Paths with unresolved merge conflicts. They also count as dirty. */
  conflictedCount: number;
}

export interface GitWorktreeDirtyState {
  isDirty: boolean;
  hasUntracked: boolean;
  /** Paths with unresolved merge conflicts. They also count as dirty. */
  conflictedCount: number;
  /** Current `HEAD` commit OID from `# branch.oid`, or `null` when unborn/missing. */
  headOid: string | null;
}

const BRANCH_OID_PREFIX = "# branch.oid ";
const BRANCH_HEAD_PREFIX = "# branch.head ";
const BRANCH_UPSTREAM_PREFIX = "# branch.upstream ";
const BRANCH_AB_PREFIX = "# branch.ab ";

function classifyPorcelainV2EntryLine(line: string): "dirty" | "conflicted" | "untracked" | null {
  if (line.startsWith("? ")) {
    return "untracked";
  }
  if (line.startsWith("u ")) {
    return "conflicted";
  }
  if (line.startsWith("1 ") || line.startsWith("2 ")) {
    return "dirty";
  }
  return null;
}

interface PorcelainV2HeaderState {
  rawOid: string | null;
  rawHead: string | null;
  upstreamName: string | null;
  sawBranchAb: boolean;
  upstreamAheadBehind: { ahead: number; behind: number } | null;
}

function applyPorcelainV2HeaderLine(state: PorcelainV2HeaderState, line: string): void {
  if (line.startsWith(BRANCH_OID_PREFIX)) {
    state.rawOid = line.slice(BRANCH_OID_PREFIX.length).trim();
    return;
  }
  if (line.startsWith(BRANCH_HEAD_PREFIX)) {
    state.rawHead = line.slice(BRANCH_HEAD_PREFIX.length).trim();
    return;
  }
  if (line.startsWith(BRANCH_UPSTREAM_PREFIX)) {
    const parsed = line.slice(BRANCH_UPSTREAM_PREFIX.length).trim();
    state.upstreamName = parsed.length > 0 ? parsed : null;
    return;
  }
  if (line.startsWith(BRANCH_AB_PREFIX)) {
    state.sawBranchAb = true;
    const match = line
      .slice(BRANCH_AB_PREFIX.length)
      .trim()
      .match(/^\+(\d+)\s+-(\d+)$/);
    if (match) {
      state.upstreamAheadBehind = {
        ahead: Number.parseInt(match[1], 10),
        behind: Number.parseInt(match[2], 10),
      };
    }
  }
}

function parsePorcelainV2HeadOid(rawOid: string | null): string | null {
  if (rawOid === null || rawOid === "(initial)" || rawOid.length === 0) {
    return null;
  }
  return rawOid;
}

/**
 * Parses `git status --porcelain=v2 --branch --ahead-behind --untracked-files=normal` output.
 * Returns `null` if the required `# branch.oid` header is missing (e.g., malformed output).
 */
export function parseGitStatusPorcelainV2(stdout: string): GitStatusPorcelainV2 | null {
  const header: PorcelainV2HeaderState = {
    rawOid: null,
    rawHead: null,
    upstreamName: null,
    sawBranchAb: false,
    upstreamAheadBehind: null,
  };
  let isDirty = false;
  let hasUntracked = false;
  let conflictedCount = 0;

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) {
      continue;
    }
    if (line.startsWith("# ")) {
      applyPorcelainV2HeaderLine(header, line);
      continue;
    }

    const kind = classifyPorcelainV2EntryLine(line);
    if (kind === "untracked") {
      isDirty = true;
      hasUntracked = true;
    } else if (kind === "conflicted") {
      isDirty = true;
      conflictedCount += 1;
    } else if (kind === "dirty") {
      isDirty = true;
    }
  }

  if (header.rawOid === null || header.rawHead === null) {
    return null;
  }

  const isUnborn = header.rawOid === "(initial)";
  const headOid = parsePorcelainV2HeadOid(header.rawOid);
  const isDetached = !isUnborn && header.rawHead === "(detached)";
  const branchHead = isUnborn || isDetached ? null : header.rawHead || null;
  // Git omits `# branch.ab` when the configured upstream ref no longer exists.
  // When `status.aheadBehind=false` is configured, Git still emits `# branch.ab +? -?`,
  // which means the upstream exists even though numeric counts were not computed.
  const upstreamGone = !isUnborn && header.upstreamName !== null && !header.sawBranchAb;

  return {
    headOid,
    branchHead,
    isDetached,
    isUnborn,
    upstreamName: header.upstreamName,
    upstreamGone,
    upstreamAheadBehind: header.upstreamAheadBehind,
    isDirty,
    hasUntracked,
    conflictedCount,
  };
}

export function parseGitWorktreePorcelainV2(stdout: string): GitWorktreeDirtyState {
  const header: PorcelainV2HeaderState = {
    rawOid: null,
    rawHead: null,
    upstreamName: null,
    sawBranchAb: false,
    upstreamAheadBehind: null,
  };
  let isDirty = false;
  let hasUntracked = false;
  let conflictedCount = 0;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) {
      continue;
    }
    if (line.startsWith("# ")) {
      applyPorcelainV2HeaderLine(header, line);
      continue;
    }
    const kind = classifyPorcelainV2EntryLine(line);
    if (kind === "untracked") {
      isDirty = true;
      hasUntracked = true;
      // Git prints untracked entries last, so every conflict has been counted.
      break;
    }
    if (kind === "conflicted") {
      isDirty = true;
      conflictedCount += 1;
    }
    if (kind === "dirty") {
      isDirty = true;
    }
  }
  return {
    isDirty,
    hasUntracked,
    conflictedCount,
    headOid: parsePorcelainV2HeadOid(header.rawOid),
  };
}

export async function readGitStatusPorcelainV2(
  cwd: string,
  runGit: RunGitCommand,
  logger?: Pick<Logger, "trace" | "warn">,
): Promise<GitStatusPorcelainV2 | null> {
  try {
    const { stdout } = await runGit(
      ["status", "--porcelain=v2", "--branch", "--ahead-behind", "--untracked-files=normal"],
      {
        cwd,
        envOverlay: READ_ONLY_GIT_ENV,
        logger,
      },
    );
    return parseGitStatusPorcelainV2(stdout);
  } catch {
    return null;
  }
}

export async function readGitWorktreeDirtyState(
  cwd: string,
  runGit: RunGitCommand,
  logger?: Pick<Logger, "trace" | "warn">,
): Promise<GitWorktreeDirtyState> {
  const { stdout } = await runGit(
    ["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "--untracked-files=normal"],
    {
      cwd,
      envOverlay: READ_ONLY_GIT_ENV,
      logger,
    },
  );
  return parseGitWorktreePorcelainV2(stdout);
}
