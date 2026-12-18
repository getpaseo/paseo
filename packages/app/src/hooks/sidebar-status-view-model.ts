import type { TFunction } from "i18next";
import { STATUS_BUCKET_ORDER } from "@/utils/sidebar-agent-state";
import type { SidebarWorkspaceEntry } from "@/hooks/sidebar-workspaces-view-model";

/** A group in status grouping. A row is in the group named by its own status, and no other. */
export type StatusBucket = SidebarWorkspaceEntry["statusBucket"];

export { STATUS_BUCKET_ORDER };

const STATUS_BUCKET_LABEL_KEYS = {
  needs_input: "sidebar.statusBucket.needsInput",
  failed: "sidebar.statusBucket.failed",
  attention: "sidebar.statusBucket.readyToReview",
  running: "sidebar.statusBucket.working",
  waiting: "sidebar.statusBucket.waiting",
  done: "sidebar.statusBucket.done",
} as const satisfies Record<SidebarWorkspaceEntry["statusBucket"], string>;

export function getStatusBucketLabel(
  bucket: SidebarWorkspaceEntry["statusBucket"],
  t: TFunction,
): string {
  return t(STATUS_BUCKET_LABEL_KEYS[bucket]);
}

export interface StatusGroup {
  bucket: StatusBucket;
  label: string;
  rows: SidebarWorkspaceEntry[];
}

export const compareLocaleStrings = new Intl.Collator().compare;

/**
 * Sorts `indices[lo..hi]` in-place by descending `times[idx]` using a 3-way quicksort
 * with insertion-sort cutoff. Equal timestamps are grouped in O(N) so tie-breaker sorting
 * only runs on equal-time runs.
 */
export function sortIndicesByTimeDesc(
  times: Float64Array,
  indices: Int32Array,
  lo: number,
  hi: number,
): void {
  while (hi - lo > 16) {
    const mid = (lo + hi) >>> 1;
    const tLo = times[indices[lo]!]!;
    const tMid = times[indices[mid]!]!;
    const tHi = times[indices[hi]!]!;

    let pivot: number;
    if (tLo > tMid) {
      if (tMid > tHi) pivot = tMid;
      else if (tLo > tHi) pivot = tHi;
      else pivot = tLo;
    } else {
      if (tLo > tHi) pivot = tLo;
      else if (tMid > tHi) pivot = tHi;
      else pivot = tMid;
    }

    let lt = lo;
    let i = lo;
    let gt = hi;
    while (i <= gt) {
      const idx = indices[i]!;
      const t = times[idx]!;
      if (t > pivot) {
        indices[i] = indices[lt]!;
        indices[lt] = idx;
        lt += 1;
        i += 1;
      } else if (t < pivot) {
        indices[i] = indices[gt]!;
        indices[gt] = idx;
        gt -= 1;
      } else {
        i += 1;
      }
    }

    if (lt - lo < hi - gt) {
      if (lo < lt - 1) sortIndicesByTimeDesc(times, indices, lo, lt - 1);
      lo = gt + 1;
    } else {
      if (gt + 1 < hi) sortIndicesByTimeDesc(times, indices, gt + 1, hi);
      hi = lt - 1;
    }
  }

  for (let i = lo + 1; i <= hi; i += 1) {
    const idx = indices[i]!;
    const t = times[idx]!;
    let j = i - 1;
    while (j >= lo && times[indices[j]!]! < t) {
      indices[j + 1] = indices[j]!;
      j -= 1;
    }
    indices[j + 1] = idx;
  }
}

function buildProjectRankMap(
  projectNamesByViewKey: Map<string, string>,
  workspaces: readonly SidebarWorkspaceEntry[],
): { rankByViewKey: Map<string, number>; emptyRank: number } {
  const uniqueNames = new Set<string>();
  uniqueNames.add("");

  if (projectNamesByViewKey.size <= workspaces.length) {
    for (const name of projectNamesByViewKey.values()) {
      uniqueNames.add(name);
    }
  } else {
    for (let i = 0; i < workspaces.length; i += 1) {
      const viewKey = workspaces[i]!.projectViewKey;
      const name = viewKey === null ? undefined : projectNamesByViewKey.get(viewKey);
      if (name !== undefined) {
        uniqueNames.add(name);
      }
    }
  }

  const sortedNames = Array.from(uniqueNames);
  if (sortedNames.length > 1) {
    sortedNames.sort(compareLocaleStrings);
  }

  const rankByName = new Map<string, number>();
  let rank = 0;
  let prev = sortedNames[0]!;
  rankByName.set(prev, 0);
  for (let i = 1; i < sortedNames.length; i += 1) {
    const curr = sortedNames[i]!;
    if (compareLocaleStrings(prev, curr) !== 0) {
      rank += 1;
      prev = curr;
    }
    rankByName.set(curr, rank);
  }

  const emptyRank = rankByName.get("")!;
  const rankByViewKey = new Map<string, number>();

  if (projectNamesByViewKey.size <= workspaces.length) {
    for (const [viewKey, name] of projectNamesByViewKey) {
      rankByViewKey.set(viewKey, rankByName.get(name)!);
    }
  } else {
    for (let i = 0; i < workspaces.length; i += 1) {
      const viewKey = workspaces[i]!.projectViewKey;
      if (viewKey !== null && !rankByViewKey.has(viewKey)) {
        const name = projectNamesByViewKey.get(viewKey);
        rankByViewKey.set(viewKey, name !== undefined ? rankByName.get(name)! : emptyRank);
      }
    }
  }

  return { rankByViewKey, emptyRank };
}

function buildProjectRanks(
  rows: readonly SidebarWorkspaceEntry[],
  projectRankByViewKey: Map<string, number>,
  emptyProjectRank: number,
): Int32Array {
  const len = rows.length;
  const projectRanks = new Int32Array(len);
  for (let k = 0; k < len; k += 1) {
    const viewKey = rows[k]!.projectViewKey;
    projectRanks[k] =
      viewKey === null ? emptyProjectRank : (projectRankByViewKey.get(viewKey) ?? emptyProjectRank);
  }
  return projectRanks;
}

function sortStatusRows(
  rows: readonly SidebarWorkspaceEntry[],
  projectRankByViewKey: Map<string, number> | null,
  emptyProjectRank: number,
): SidebarWorkspaceEntry[] {
  const len = rows.length;
  const times = new Float64Array(len);
  const indices = new Int32Array(len);

  for (let i = 0; i < len; i += 1) {
    const row = rows[i]!;
    times[i] = row.statusEnteredAt ? row.statusEnteredAt.getTime() : -Infinity;
    indices[i] = i;
  }

  sortIndicesByTimeDesc(times, indices, 0, len - 1);

  let projectRanks: Int32Array | null = null;
  let i = 0;
  while (i < len) {
    const t = times[indices[i]!]!;
    let j = i + 1;
    while (j < len && times[indices[j]!] === t) {
      j += 1;
    }
    const runLen = j - i;
    if (runLen > 1) {
      const run: number[] = [];
      for (let k = 0; k < runLen; k += 1) {
        run.push(indices[i + k]!);
      }

      if (projectRankByViewKey !== null) {
        projectRanks ??= buildProjectRanks(rows, projectRankByViewKey, emptyProjectRank);
        const ranks = projectRanks;
        run.sort((a, b) => {
          const projectCmp = ranks[a]! - ranks[b]!;
          if (projectCmp !== 0) return projectCmp;

          const aRow = rows[a]!;
          const bRow = rows[b]!;
          if (aRow.name !== bRow.name) {
            const nameCmp = compareLocaleStrings(aRow.name, bRow.name);
            if (nameCmp !== 0) return nameCmp;
          }

          if (aRow.workspaceKey !== bRow.workspaceKey) {
            return compareLocaleStrings(aRow.workspaceKey, bRow.workspaceKey);
          }

          return 0;
        });
      } else {
        run.sort((a, b) => {
          const aRow = rows[a]!;
          const bRow = rows[b]!;
          if (aRow.name !== bRow.name) {
            const nameCmp = compareLocaleStrings(aRow.name, bRow.name);
            if (nameCmp !== 0) return nameCmp;
          }

          if (aRow.workspaceKey !== bRow.workspaceKey) {
            return compareLocaleStrings(aRow.workspaceKey, bRow.workspaceKey);
          }

          return 0;
        });
      }

      for (let k = 0; k < runLen; k += 1) {
        indices[i + k] = run[k]!;
      }
    }
    i = j;
  }

  const sorted: SidebarWorkspaceEntry[] = [];
  for (let k = 0; k < len; k += 1) {
    sorted.push(rows[indices[k]!]!);
  }
  return sorted;
}

export function buildStatusGroups(
  workspaces: SidebarWorkspaceEntry[],
  projectNamesByViewKey: Map<string, string>,
  t: TFunction,
): StatusGroup[] {
  if (workspaces.length === 0) return [];

  const bucketRows: Record<StatusBucket, SidebarWorkspaceEntry[]> = {
    needs_input: [],
    failed: [],
    attention: [],
    running: [],
    waiting: [],
    done: [],
  };

  for (let i = 0; i < workspaces.length; i += 1) {
    const ws = workspaces[i]!;
    bucketRows[ws.statusBucket]?.push(ws);
  }

  let projectRankByViewKey: Map<string, number> | null = null;
  let emptyProjectRank = 0;
  let projectRanksInitialized = false;

  const groups: StatusGroup[] = [];

  for (const bucket of STATUS_BUCKET_ORDER) {
    const rows = bucketRows[bucket];
    if (rows.length === 0) continue;

    let sortedRows = rows;
    if (rows.length > 1) {
      if (!projectRanksInitialized) {
        projectRanksInitialized = true;
        if (projectNamesByViewKey.size > 0) {
          const built = buildProjectRankMap(projectNamesByViewKey, workspaces);
          projectRankByViewKey = built.rankByViewKey;
          emptyProjectRank = built.emptyRank;
        }
      }
      sortedRows = sortStatusRows(rows, projectRankByViewKey, emptyProjectRank);
    }

    groups.push({ bucket, label: getStatusBucketLabel(bucket, t), rows: sortedRows });
  }

  return groups;
}

/**
 * Sorts workspaces in flat `compareWorkspacesByStatus` order using O(N) bucketing and
 * precomputed indexed sorting per bucket.
 */
export function sortWorkspacesByStatus(
  workspaces: readonly SidebarWorkspaceEntry[],
  projectNamesByViewKey: Map<string, string>,
): SidebarWorkspaceEntry[] {
  const len = workspaces.length;
  if (len <= 1) {
    return len === 0 ? [] : [workspaces[0]!];
  }

  const bucketRows: Record<StatusBucket, SidebarWorkspaceEntry[]> = {
    needs_input: [],
    failed: [],
    attention: [],
    running: [],
    waiting: [],
    done: [],
  };
  let unknownRows: SidebarWorkspaceEntry[] | null = null;

  for (let i = 0; i < len; i += 1) {
    const ws = workspaces[i]!;
    const target = bucketRows[ws.statusBucket];
    if (target) {
      target.push(ws);
    } else {
      if (!unknownRows) unknownRows = [];
      unknownRows.push(ws);
    }
  }

  let projectRankByViewKey: Map<string, number> | null = null;
  let emptyProjectRank = 0;
  let projectRanksInitialized = false;

  const ensureProjectRanks = () => {
    if (projectRanksInitialized) return;
    projectRanksInitialized = true;
    if (projectNamesByViewKey.size > 0) {
      const built = buildProjectRankMap(projectNamesByViewKey, workspaces);
      projectRankByViewKey = built.rankByViewKey;
      emptyProjectRank = built.emptyRank;
    }
  };

  const result: SidebarWorkspaceEntry[] = [];

  for (const bucket of STATUS_BUCKET_ORDER) {
    const rows = bucketRows[bucket];
    if (rows.length === 0) continue;
    if (rows.length === 1) {
      result.push(rows[0]!);
      continue;
    }
    ensureProjectRanks();
    const sorted = sortStatusRows(rows, projectRankByViewKey, emptyProjectRank);
    for (let i = 0; i < sorted.length; i += 1) {
      result.push(sorted[i]!);
    }
  }

  if (unknownRows) {
    if (unknownRows.length === 1) {
      result.push(unknownRows[0]!);
    } else {
      ensureProjectRanks();
      const sorted = sortStatusRows(unknownRows, projectRankByViewKey, emptyProjectRank);
      for (let i = 0; i < sorted.length; i += 1) {
        result.push(sorted[i]!);
      }
    }
  }

  return result;
}

/**
 * Sorts workspaces in `compareStatusRows` order across all statuses using precomputed
 * timestamps and project ranks.
 */
export function sortWorkspacesByStatusChange(
  workspaces: readonly SidebarWorkspaceEntry[],
  projectNamesByViewKey: Map<string, string>,
): SidebarWorkspaceEntry[] {
  const len = workspaces.length;
  if (len <= 1) {
    return len === 0 ? [] : [workspaces[0]!];
  }

  let projectRankByViewKey: Map<string, number> | null = null;
  let emptyProjectRank = 0;
  if (projectNamesByViewKey.size > 0) {
    const built = buildProjectRankMap(projectNamesByViewKey, workspaces);
    projectRankByViewKey = built.rankByViewKey;
    emptyProjectRank = built.emptyRank;
  }

  return sortStatusRows(workspaces, projectRankByViewKey, emptyProjectRank);
}

const STATUS_BUCKET_RANK = new Map<StatusBucket, number>(
  STATUS_BUCKET_ORDER.map((bucket, index) => [bucket, index]),
);

/**
 * Single ordering owner shared by Status grouping and flat Status sort: status bucket order
 * first (`STATUS_BUCKET_ORDER`), then `compareStatusRows` (`statusEnteredAt` descending).
 */
export function compareWorkspacesByStatus(
  a: SidebarWorkspaceEntry,
  b: SidebarWorkspaceEntry,
  projectNamesByViewKey: Map<string, string>,
): number {
  const rankDiff =
    (STATUS_BUCKET_RANK.get(a.statusBucket) ?? STATUS_BUCKET_ORDER.length) -
    (STATUS_BUCKET_RANK.get(b.statusBucket) ?? STATUS_BUCKET_ORDER.length);
  if (rankDiff !== 0) return rankDiff;
  return compareStatusRows(a, b, projectNamesByViewKey);
}

export function compareStatusRows(
  a: SidebarWorkspaceEntry,
  b: SidebarWorkspaceEntry,
  projectNamesByViewKey: Map<string, string>,
): number {
  const aTime = a.statusEnteredAt?.getTime() ?? null;
  const bTime = b.statusEnteredAt?.getTime() ?? null;

  if (aTime !== null && bTime !== null) {
    if (aTime !== bTime) return bTime - aTime;
  } else if (aTime !== null) {
    return -1;
  } else if (bTime !== null) {
    return 1;
  }

  const aProject =
    a.projectViewKey === null ? "" : (projectNamesByViewKey.get(a.projectViewKey) ?? "");
  const bProject =
    b.projectViewKey === null ? "" : (projectNamesByViewKey.get(b.projectViewKey) ?? "");
  if (aProject !== bProject) {
    const projectCmp = compareLocaleStrings(aProject, bProject);
    if (projectCmp !== 0) return projectCmp;
  }

  if (a.name !== b.name) {
    const nameCmp = compareLocaleStrings(a.name, b.name);
    if (nameCmp !== 0) return nameCmp;
  }

  if (a.workspaceKey === b.workspaceKey) return 0;
  return compareLocaleStrings(a.workspaceKey, b.workspaceKey);
}

export function buildStatusShortcutIndex(groups: StatusGroup[]): Map<string, number> {
  const index = new Map<string, number>();
  let shortcutNumber = 1;
  for (const group of groups) {
    for (const row of group.rows) {
      if (shortcutNumber > 9) return index;
      index.set(row.workspaceKey, shortcutNumber);
      shortcutNumber += 1;
    }
  }
  return index;
}
