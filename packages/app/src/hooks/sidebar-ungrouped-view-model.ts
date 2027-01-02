import type { UngroupedSort } from "@/components/sidebar/sidebar-sort";
import { compareNames } from "@/utils/collation";
import { workspaceSortTime } from "@/projects/workspace-structure";
import {
  compareLocaleStrings,
  sortIndicesByTimeDesc,
  sortWorkspacesByStatus,
  sortWorkspacesByStatusChange,
} from "./sidebar-status-view-model";
import type { SidebarWorkspaceEntry } from "./sidebar-workspaces-view-model";

/**
 * Orders every unpinned workspace as one list.
 *
 * Created and Last prompt use the same times, with the same fallback, as the per-project sort in
 * `buildWorkspaceStructureProjects`. With no sort, rows go by name. Status uses the status
 * grouping's bucket and within-bucket order (`compareWorkspacesByStatus`), without group headers.
 * Status change uses `compareStatusRows` directly across all statuses.
 */
export function sortUngroupedWorkspaces(
  workspaces: readonly SidebarWorkspaceEntry[],
  sort: UngroupedSort | undefined,
  projectNamesByViewKey: Map<string, string>,
): SidebarWorkspaceEntry[] {
  const len = workspaces.length;
  if (len <= 1) {
    return len === 0 ? [] : [workspaces[0]!];
  }
  if (sort === undefined) {
    return [...workspaces].sort((a, b) => {
      if (a.name !== b.name) {
        const nameDiff = compareNames(a.name, b.name);
        if (nameDiff !== 0) return nameDiff;
      }
      if (a.workspaceKey === b.workspaceKey) return 0;
      return compareLocaleStrings(a.workspaceKey, b.workspaceKey);
    });
  }
  if (sort === "status") {
    return sortWorkspacesByStatus(workspaces, projectNamesByViewKey);
  }
  if (sort === "statusChange") {
    return sortWorkspacesByStatusChange(workspaces, projectNamesByViewKey);
  }

  const times = new Float64Array(len);
  const indices = new Int32Array(len);
  for (let i = 0; i < len; i += 1) {
    times[i] = workspaceSortTime(workspaces[i]!, sort);
    indices[i] = i;
  }

  sortIndicesByTimeDesc(times, indices, 0, len - 1);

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
      run.sort((a, b) => {
        const aKey = workspaces[a]!.workspaceKey;
        const bKey = workspaces[b]!.workspaceKey;
        if (aKey === bKey) return 0;
        return compareLocaleStrings(aKey, bKey);
      });
      for (let k = 0; k < runLen; k += 1) {
        indices[i + k] = run[k]!;
      }
    }
    i = j;
  }

  const sorted: SidebarWorkspaceEntry[] = [];
  for (let k = 0; k < len; k += 1) {
    sorted.push(workspaces[indices[k]!]!);
  }
  return sorted;
}
