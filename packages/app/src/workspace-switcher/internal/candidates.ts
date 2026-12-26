import type { PrHint } from "@/git/pr-hint";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

export const DEFAULT_WORKSPACE_SWITCHER_LIMIT = 5;
const CACHED_ACTIVITY_LIMIT = 32;
const recentByIndex = new WeakMap<
  ReadonlyMap<string, SwitcherWorkspaceCandidate>,
  readonly SwitcherWorkspaceCandidate[] | null
>();

export interface SwitcherWorkspaceProject {
  viewKey: string;
  name: string;
  /** The host's project ID. */
  id: string;
  repoRoot: string;
  customIconRevision?: string | null;
  iconRevision?: string;
}

export interface SwitcherWorkspaceCandidate {
  serverId: string;
  workspaceId: string;
  workspaceKey: string;
  name: string;
  title: string;
  /** Null for a workspace that belongs to no project. */
  project: SwitcherWorkspaceProject | null;
  currentBranch: string | null;
  prHint: PrHint | null;
  changeRequestNumber: number | null;
  activityAt: Date | null;
  background: boolean;
  archivingAt: string | null;
}

function selectionKey(selection: ActiveWorkspaceSelection): string {
  return `${selection.serverId}:${selection.workspaceId}`;
}

function compareByActivityRecency(
  left: SwitcherWorkspaceCandidate,
  right: SwitcherWorkspaceCandidate,
): number {
  const leftTime = left.activityAt?.getTime() ?? -1;
  const rightTime = right.activityAt?.getTime() ?? -1;
  if (leftTime !== rightTime) {
    return rightTime - leftTime;
  }
  return left.title.localeCompare(right.title);
}

function selectRecentCandidates(
  eligible: Iterable<SwitcherWorkspaceCandidate>,
  included: ReadonlySet<string>,
  slots: number,
): SwitcherWorkspaceCandidate[] | null {
  const best: SwitcherWorkspaceCandidate[] = [];
  for (const workspace of eligible) {
    if (included.has(workspace.workspaceKey)) continue;
    // Preserve the full sort's treatment of invalid dates.
    if (Number.isNaN(workspace.activityAt?.getTime())) return null;
    if (best.length === slots && compareByActivityRecency(workspace, best[slots - 1]!) >= 0)
      continue;
    let position = best.length;
    while (position > 0 && compareByActivityRecency(workspace, best[position - 1]!) < 0) {
      position--;
    }
    best.splice(position, 0, workspace);
    if (best.length > slots) best.pop();
  }
  return best;
}

export function isWorkspaceCandidateEligible(
  workspace: Pick<SwitcherWorkspaceCandidate, "background" | "archivingAt"> | null | undefined,
): boolean {
  return workspace != null && !workspace.background && workspace.archivingAt === null;
}

export function indexWorkspaceSwitcherCandidates(
  workspaces: Iterable<SwitcherWorkspaceCandidate>,
): ReadonlyMap<string, SwitcherWorkspaceCandidate> {
  const eligible = new Map<string, SwitcherWorkspaceCandidate>();
  for (const workspace of workspaces) {
    if (!isWorkspaceCandidateEligible(workspace)) continue;
    if (!eligible.has(workspace.workspaceKey)) eligible.set(workspace.workspaceKey, workspace);
  }
  return eligible;
}

interface WorkspaceSwitcherSelection {
  mru: readonly ActiveWorkspaceSelection[];
  currentWorkspace: ActiveWorkspaceSelection | null;
  limit?: number;
}

export function buildWorkspaceSwitcherCandidates(
  input: WorkspaceSwitcherSelection & {
    availableWorkspaces: readonly SwitcherWorkspaceCandidate[];
  },
): SwitcherWorkspaceCandidate[] {
  if (Math.floor(input.limit ?? DEFAULT_WORKSPACE_SWITCHER_LIMIT) <= 0) return [];
  return selectWorkspaceSwitcherCandidates(
    input,
    indexWorkspaceSwitcherCandidates(input.availableWorkspaces),
  );
}

/** The active workspace and visit history come before activity-based backfill. */
export function selectWorkspaceSwitcherCandidates(
  input: WorkspaceSwitcherSelection,
  eligibleByKey: ReadonlyMap<string, SwitcherWorkspaceCandidate>,
): SwitcherWorkspaceCandidate[] {
  const limit = Math.max(0, Math.floor(input.limit ?? DEFAULT_WORKSPACE_SWITCHER_LIMIT));
  if (limit === 0) return [];

  const ordered: SwitcherWorkspaceCandidate[] = [];
  const included = new Set<string>();
  const includeByKey = (key: string) => {
    if (ordered.length >= limit || included.has(key)) return;
    const candidate = eligibleByKey.get(key);
    if (!candidate) return;
    included.add(key);
    ordered.push(candidate);
  };

  if (input.currentWorkspace) {
    includeByKey(selectionKey(input.currentWorkspace));
  }

  for (const entry of input.mru) {
    includeByKey(selectionKey(entry));
    if (ordered.length >= limit) return ordered;
  }

  const slots = limit - ordered.length;
  if (slots <= 0) return ordered;

  if (limit <= CACHED_ACTIVITY_LIMIT) {
    let recent = recentByIndex.get(eligibleByKey);
    if (recent === undefined) {
      recent = selectRecentCandidates(eligibleByKey.values(), new Set(), CACHED_ACTIVITY_LIMIT);
      recentByIndex.set(eligibleByKey, recent);
    }
    if (recent) {
      // Excluding the current workspace and MRU can remove at most limit - slots entries.
      return ordered.concat(
        recent.filter((item) => !included.has(item.workspaceKey)).slice(0, slots),
      );
    }
  }

  if (slots <= CACHED_ACTIVITY_LIMIT) {
    const best = selectRecentCandidates(eligibleByKey.values(), included, slots);
    if (best) return ordered.concat(best);
  }

  const remaining = Array.from(eligibleByKey.values())
    .filter((workspace) => !included.has(workspace.workspaceKey))
    .sort(compareByActivityRecency);

  for (const workspace of remaining) {
    ordered.push(workspace);
    if (ordered.length >= limit) break;
  }

  return ordered;
}
