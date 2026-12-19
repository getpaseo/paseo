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

function indexWorkspaces(workspaces: readonly RecentProjectWorkspaceRecord[]): {
  workspaceByKey: Map<string, RecentProjectWorkspaceRecord>;
  latestActivityByPlacement: Map<string, number>;
} {
  const workspaceByKey = new Map<string, RecentProjectWorkspaceRecord>();
  const latestActivityByPlacement = new Map<string, number>();

  for (const workspace of workspaces) {
    const trimmedId = workspace.workspaceId.trim();
    if (!trimmedId) continue;
    workspaceByKey.set(workspaceLookupKey(workspace.serverId, trimmedId), workspace);

    if (workspace.background || workspace.archivingAt) continue;
    const pKey = placementKey(workspace.serverId, workspace.projectId);
    const prev = latestActivityByPlacement.get(pKey) ?? -1;
    if (workspace.activityAtMs > prev) {
      latestActivityByPlacement.set(pKey, workspace.activityAtMs);
    }
  }

  return { workspaceByKey, latestActivityByPlacement };
}

function fillRemainingByActivity(input: {
  selected: RecentProjectCombo[];
  selectedPlacements: ReadonlySet<string>;
  eligibleByPlacement: ReadonlyMap<string, RecentProjectCombo>;
  latestActivityByPlacement: ReadonlyMap<string, number>;
  limit: number;
}): void {
  const remaining: Array<{ combo: RecentProjectCombo; activityAtMs: number }> = [];
  for (const [pKey, combo] of input.eligibleByPlacement) {
    if (input.selectedPlacements.has(pKey)) continue;
    remaining.push({
      combo,
      activityAtMs: input.latestActivityByPlacement.get(pKey) ?? -1,
    });
  }

  remaining.sort(
    (left, right) =>
      right.activityAtMs - left.activityAtMs ||
      compareCombosAlphabetically(left.combo, right.combo),
  );

  for (const candidate of remaining) {
    if (input.selected.length >= input.limit) break;
    input.selected.push(candidate.combo);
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

  const { workspaceByKey, latestActivityByPlacement } = indexWorkspaces(input.workspaces);
  const selected: RecentProjectCombo[] = [];
  const selectedPlacements = new Set<string>();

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
