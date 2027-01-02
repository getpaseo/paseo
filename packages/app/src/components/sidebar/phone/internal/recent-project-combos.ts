import { canCreateWorkspaceForHostProject } from "@/projects/host-projects";
import type { WorkspaceStructureProject } from "@/projects/workspace-structure";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import type { WorkspaceDescriptor } from "@/stores/session-store";
import type { SessionsSnapshot } from "@/stores/session-store-hooks/selectors";
import { compareNames, compareText } from "@/utils/collation";

export const MAX_RECENT_PROJECT_COMBOS = 3;

export interface RecentProjectCombo {
  key: string;
  serverId: string;
  hostLabel: string;
  projectId: string;
  projectViewKey: string;
  projectName: string;
  sourceDirectory: string;
  customIconRevision?: string | null;
  iconRevision?: string;
}

export interface RecentProjectHostSummary {
  serverId: string;
  label: string;
}

export interface RecentProjectWorkspaceRecord {
  serverId: string;
  workspaceId: string;
  projectId: string;
  activityAtMs: number;
  background?: boolean;
  archivingAt?: string | null;
}

function placementKey(serverId: string, projectId: string): string {
  return `${serverId}\u0000${projectId}`;
}

function workspaceLookupKey(serverId: string, workspaceId: string): string {
  return `${serverId}\u0000${workspaceId.trim()}`;
}

function compareCombosAlphabetically(left: RecentProjectCombo, right: RecentProjectCombo): number {
  return (
    compareNames(left.projectName, right.projectName) ||
    compareNames(left.hostLabel, right.hostLabel) ||
    compareText(left.serverId, right.serverId) ||
    compareText(left.projectId, right.projectId)
  );
}

function collectEligiblePlacements(input: {
  projects: readonly WorkspaceStructureProject[];
  hosts: readonly RecentProjectHostSummary[];
  supportsWorkspaceMultiplicityByServerId: ReadonlyMap<string, boolean>;
}): Map<string, RecentProjectCombo> {
  const hostLabelByServerId = new Map<string, string>();
  for (const host of input.hosts) {
    hostLabelByServerId.set(host.serverId, host.label.trim() || host.serverId);
  }

  const eligibleByPlacement = new Map<string, RecentProjectCombo>();
  for (const project of input.projects) {
    for (const host of project.hosts) {
      const hostLabel = hostLabelByServerId.get(host.serverId);
      const sourceDirectory = host.iconWorkingDir.trim();
      if (!hostLabel || !sourceDirectory) continue;

      const allowAllProjects =
        input.supportsWorkspaceMultiplicityByServerId.get(host.serverId) === true;
      if (
        !canCreateWorkspaceForHostProject({ project, serverId: host.serverId, allowAllProjects })
      ) {
        continue;
      }

      const key = placementKey(host.serverId, host.projectId);
      if (eligibleByPlacement.has(key)) continue;
      eligibleByPlacement.set(key, {
        key: `${host.serverId}:${host.projectId}`,
        serverId: host.serverId,
        hostLabel,
        projectId: host.projectId,
        projectViewKey: project.viewKey,
        projectName: project.projectName,
        sourceDirectory,
        customIconRevision: host.customIconRevision,
        iconRevision: host.iconRevision,
      });
    }
  }
  return eligibleByPlacement;
}

const TOP_K_LINEAR_THRESHOLD = 32;

interface ActivityCandidate {
  combo: RecentProjectCombo;
  activityAtMs: number;
}

function isBetterCandidate(left: ActivityCandidate, right: ActivityCandidate): boolean {
  if (left.activityAtMs !== right.activityAtMs) {
    return left.activityAtMs > right.activityAtMs;
  }
  return compareCombosAlphabetically(left.combo, right.combo) < 0;
}

function collectMruWorkspaceIds(mru: readonly ActiveWorkspaceSelection[]): Set<string> | null {
  if (mru.length === 0) return null;
  const ids = new Set<string>();
  for (const visit of mru) {
    const trimmed = visit.workspaceId.trim();
    if (trimmed) ids.add(trimmed);
  }
  return ids.size > 0 ? ids : null;
}

function indexWorkspaces(
  workspaces: readonly RecentProjectWorkspaceRecord[],
  mruWorkspaceIds: ReadonlySet<string> | null,
): {
  workspaceByKey: Map<string, RecentProjectWorkspaceRecord> | null;
  latestActivityByPlacement: Map<string, number>;
} {
  const workspaceByKey =
    mruWorkspaceIds !== null ? new Map<string, RecentProjectWorkspaceRecord>() : null;
  const latestActivityByPlacement = new Map<string, number>();

  for (const workspace of workspaces) {
    if (workspaceByKey !== null && mruWorkspaceIds !== null) {
      const trimmedId = workspace.workspaceId.trim();
      if (!trimmedId) continue;
      if (mruWorkspaceIds.has(trimmedId)) {
        workspaceByKey.set(`${workspace.serverId}\u0000${trimmedId}`, workspace);
      }
      if (workspace.background || workspace.archivingAt) continue;
    } else {
      if (workspace.background || workspace.archivingAt) continue;
      if (!workspace.workspaceId.trim()) continue;
    }

    const pKey = placementKey(workspace.serverId, workspace.projectId);
    const prev = latestActivityByPlacement.get(pKey) ?? -1;
    if (workspace.activityAtMs > prev) {
      latestActivityByPlacement.set(pKey, workspace.activityAtMs);
    }
  }

  return { workspaceByKey, latestActivityByPlacement };
}

function beatsCandidate(
  combo: RecentProjectCombo,
  activityAtMs: number,
  other: ActivityCandidate,
): boolean {
  if (activityAtMs !== other.activityAtMs) {
    return activityAtMs > other.activityAtMs;
  }
  return compareCombosAlphabetically(combo, other.combo) < 0;
}

function selectTopByActivityLinear(
  eligibleByPlacement: ReadonlyMap<string, RecentProjectCombo>,
  selectedPlacements: ReadonlySet<string>,
  latestActivityByPlacement: ReadonlyMap<string, number>,
  slots: number,
): ActivityCandidate[] {
  const top: ActivityCandidate[] = [];
  const hasSelected = selectedPlacements.size > 0;

  for (const [pKey, combo] of eligibleByPlacement) {
    if (hasSelected && selectedPlacements.has(pKey)) continue;
    const activityAtMs = latestActivityByPlacement.get(pKey) ?? -1;

    if (top.length < slots) {
      const entry: ActivityCandidate = { combo, activityAtMs };
      let idx = top.length;
      top.push(entry);
      while (idx > 0 && isBetterCandidate(entry, top[idx - 1]!)) {
        top[idx] = top[idx - 1]!;
        idx -= 1;
      }
      top[idx] = entry;
      continue;
    }

    const worst = top[slots - 1]!;
    if (!beatsCandidate(combo, activityAtMs, worst)) continue;
    worst.combo = combo;
    worst.activityAtMs = activityAtMs;
    let idx = slots - 1;
    while (idx > 0 && isBetterCandidate(worst, top[idx - 1]!)) {
      top[idx] = top[idx - 1]!;
      idx -= 1;
    }
    top[idx] = worst;
  }

  return top;
}

function siftDownWorstHeap(heap: ActivityCandidate[], slots: number, half: number): void {
  const entry = heap[0]!;
  let idx = 0;
  while (idx < half) {
    let worstChildIdx = (idx << 1) + 1;
    const rightIdx = worstChildIdx + 1;
    if (rightIdx < slots && isBetterCandidate(heap[worstChildIdx]!, heap[rightIdx]!)) {
      worstChildIdx = rightIdx;
    }
    const worstChild = heap[worstChildIdx]!;
    if (!isBetterCandidate(entry, worstChild)) break;
    heap[idx] = worstChild;
    idx = worstChildIdx;
  }
  heap[idx] = entry;
}

function selectTopByActivityHeap(
  eligibleByPlacement: ReadonlyMap<string, RecentProjectCombo>,
  selectedPlacements: ReadonlySet<string>,
  latestActivityByPlacement: ReadonlyMap<string, number>,
  slots: number,
): ActivityCandidate[] {
  // Min-heap by priority: root heap[0] is the worst among the current top `slots` candidates.
  const heap: ActivityCandidate[] = [];
  const half = slots >> 1;
  const hasSelected = selectedPlacements.size > 0;

  for (const [pKey, combo] of eligibleByPlacement) {
    if (hasSelected && selectedPlacements.has(pKey)) continue;
    const activityAtMs = latestActivityByPlacement.get(pKey) ?? -1;

    if (heap.length < slots) {
      const entry: ActivityCandidate = { combo, activityAtMs };
      let idx = heap.length;
      heap.push(entry);
      while (idx > 0) {
        const parentIdx = (idx - 1) >> 1;
        const parent = heap[parentIdx]!;
        if (!isBetterCandidate(parent, entry)) break;
        heap[idx] = parent;
        idx = parentIdx;
      }
      heap[idx] = entry;
      continue;
    }

    const worst = heap[0]!;
    if (!beatsCandidate(combo, activityAtMs, worst)) continue;
    worst.combo = combo;
    worst.activityAtMs = activityAtMs;
    siftDownWorstHeap(heap, slots, half);
  }

  return heap;
}

function fillRemainingByActivity(input: {
  selected: RecentProjectCombo[];
  selectedPlacements: ReadonlySet<string>;
  eligibleByPlacement: ReadonlyMap<string, RecentProjectCombo>;
  latestActivityByPlacement: ReadonlyMap<string, number>;
  limit: number;
}): void {
  const slots = input.limit - input.selected.length;
  if (slots <= 0) return;

  const top =
    slots <= TOP_K_LINEAR_THRESHOLD
      ? selectTopByActivityLinear(
          input.eligibleByPlacement,
          input.selectedPlacements,
          input.latestActivityByPlacement,
          slots,
        )
      : selectTopByActivityHeap(
          input.eligibleByPlacement,
          input.selectedPlacements,
          input.latestActivityByPlacement,
          slots,
        );

  for (const entry of top) {
    input.selected.push(entry.combo);
  }
}

/**
 * Selects up to `limit` (default 3) distinct `(serverId, projectId)` pairs that can create a new
 * workspace, prioritizing the most recently visited MRU workspaces and filling remaining slots by
 * most recent workspace activity. The selected pairs are sorted alphabetically by project display
 * name (tie-broken by host label) so pill order stays stable for muscle memory.
 */
export function selectRecentProjectCombos(input: {
  mru: readonly ActiveWorkspaceSelection[];
  projects: readonly WorkspaceStructureProject[];
  workspaces: readonly RecentProjectWorkspaceRecord[];
  hosts: readonly RecentProjectHostSummary[];
  supportsWorkspaceMultiplicityByServerId: ReadonlyMap<string, boolean>;
  limit?: number;
}): RecentProjectCombo[] {
  const limit = Math.max(0, input.limit ?? MAX_RECENT_PROJECT_COMBOS);
  if (limit === 0) return [];

  const eligibleByPlacement = collectEligiblePlacements(input);
  if (eligibleByPlacement.size === 0) return [];
  if (eligibleByPlacement.size <= limit) {
    return Array.from(eligibleByPlacement.values()).sort(compareCombosAlphabetically);
  }

  const { workspaceByKey, latestActivityByPlacement } = indexWorkspaces(
    input.workspaces,
    collectMruWorkspaceIds(input.mru),
  );
  const selected: RecentProjectCombo[] = [];
  const selectedPlacements = new Set<string>();

  if (workspaceByKey !== null) {
    for (const visit of input.mru) {
      if (selected.length >= limit) break;
      const workspace = workspaceByKey.get(workspaceLookupKey(visit.serverId, visit.workspaceId));
      if (!workspace) continue;
      const pKey = placementKey(visit.serverId, workspace.projectId);
      if (selectedPlacements.has(pKey)) continue;
      const combo = eligibleByPlacement.get(pKey);
      if (!combo) continue;
      selectedPlacements.add(pKey);
      selected.push(combo);
    }
  }

  if (selected.length < limit) {
    fillRemainingByActivity({
      selected,
      selectedPlacements,
      eligibleByPlacement,
      latestActivityByPlacement,
      limit,
    });
  }

  return selected.sort(compareCombosAlphabetically);
}

/**
 * Memoizes workspace activity projection by each host's `workspaces` Map reference so unrelated
 * session-store updates (e.g. streaming agent messages) return in O(hosts) without rescanning.
 */
export function createRecentProjectWorkspacesSelector(
  serverIds: readonly string[],
): (state: SessionsSnapshot) => RecentProjectWorkspaceRecord[] {
  let previousMaps: Array<Map<string, WorkspaceDescriptor> | undefined> | null = null;
  let previousRecords: RecentProjectWorkspaceRecord[] = [];

  return (state: SessionsSnapshot): RecentProjectWorkspaceRecord[] => {
    const currentMaps = serverIds.map((serverId) => state.sessions[serverId]?.workspaces);
    if (
      previousMaps !== null &&
      currentMaps.every((workspaces, index) => workspaces === previousMaps?.[index])
    ) {
      return previousRecords;
    }

    const records: RecentProjectWorkspaceRecord[] = [];
    for (let index = 0; index < serverIds.length; index += 1) {
      const serverId = serverIds[index];
      const workspaces = currentMaps[index];
      if (!serverId || !workspaces) continue;
      for (const workspace of workspaces.values()) {
        // A workspace with no project has no project pill to bring forward.
        if (workspace.projectId === null) continue;
        const activityDate = workspace.lastUserMessageAt ?? workspace.createdAt;
        records.push({
          serverId,
          workspaceId: workspace.id,
          projectId: workspace.projectId,
          activityAtMs: activityDate?.getTime() ?? 0,
          background: workspace.background,
          archivingAt: workspace.archivingAt,
        });
      }
    }

    previousMaps = currentMaps;
    previousRecords = records;
    return records;
  };
}
