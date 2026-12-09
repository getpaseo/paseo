import { compareText } from "@/utils/collation";

export interface AgentWorkingDirectorySource {
  cwd?: string | null;
  createdAt?: Date | null;
  lastActivityAt?: Date | null;
}

const PASEO_WORKTREE_PATH_PATTERN = /(^|[\\/])\.paseo[\\/]worktrees([\\/]|$)/;
const REJECTED_WORKTREE = Number.NEGATIVE_INFINITY;

export function collectAgentWorkingDirectorySuggestions(
  sources: Iterable<AgentWorkingDirectorySource>,
): string[] {
  const lastSeenByPath = new Map<string, number>();
  let validCount = 0;

  for (const source of sources) {
    const rawCwd = source.cwd;
    if (!rawCwd) {
      continue;
    }
    const cwd = trimPath(rawCwd);
    if (!cwd) {
      continue;
    }

    const previous = lastSeenByPath.get(cwd);
    if (previous !== undefined) {
      if (previous !== REJECTED_WORKTREE) {
        const timestamp = toEpochMs(source.lastActivityAt ?? source.createdAt);
        if (timestamp > previous) {
          lastSeenByPath.set(cwd, timestamp);
        }
      }
      continue;
    }

    if (isPaseoOwnedWorktreePath(cwd)) {
      lastSeenByPath.set(cwd, REJECTED_WORKTREE);
      continue;
    }

    lastSeenByPath.set(cwd, toEpochMs(source.lastActivityAt ?? source.createdAt));
    validCount += 1;
  }

  if (validCount === 0) {
    return [];
  }

  const entries: Array<[string, number]> = [];
  for (const entry of lastSeenByPath) {
    if (entry[1] !== REJECTED_WORKTREE) {
      entries.push(entry);
    }
  }

  if (entries.length === 1) {
    return [entries[0]![0]];
  }

  entries.sort((left, right) => {
    const timeDiff = right[1] - left[1];
    if (timeDiff !== 0) {
      return timeDiff;
    }
    const leftPath = left[0];
    const rightPath = right[0];
    if (leftPath === rightPath) {
      return 0;
    }
    return compareText(leftPath, rightPath);
  });

  const result: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    result.push(entries[i]![0]);
  }
  return result;
}

function trimPath(cwd: string): string {
  const first = cwd.charCodeAt(0);
  const last = cwd.charCodeAt(cwd.length - 1);
  if (first > 32 && first < 127 && last > 32 && last < 127) {
    return cwd;
  }
  return cwd.trim();
}

function isPaseoOwnedWorktreePath(cwd: string): boolean {
  return cwd.includes(".paseo") && PASEO_WORKTREE_PATH_PATTERN.test(cwd);
}

function toEpochMs(date: Date | null | undefined): number {
  if (!date || !(date instanceof Date)) {
    return 0;
  }
  const value = date.getTime();
  return Number.isFinite(value) ? value : 0;
}
