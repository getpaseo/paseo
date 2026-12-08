import type { PrHint } from "@/git/pr-hint";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";

export const DEFAULT_WORKSPACE_SWITCHER_LIMIT = 5;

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

/**
 * Builds the frozen candidate list for a workspace switcher session:
 * 1. Anchors the active workspace at index 0 so index 1 is always the previous workspace.
 * 2. Appends committed visit-order MRU entries that still exist and are non-background/non-archiving.
 * 3. Backfills remaining slots up to `limit` (default 5) from activity-sorted eligible workspaces.
 */
export function buildWorkspaceSwitcherCandidates(input: {
  mru: readonly ActiveWorkspaceSelection[];
  currentWorkspace: ActiveWorkspaceSelection | null;
  availableWorkspaces: readonly SwitcherWorkspaceCandidate[];
  limit?: number;
}): SwitcherWorkspaceCandidate[] {
  const limit = Math.max(0, Math.floor(input.limit ?? DEFAULT_WORKSPACE_SWITCHER_LIMIT));
  if (limit === 0) return [];

  const eligibleByKey = new Map<string, SwitcherWorkspaceCandidate>();
  for (const workspace of input.availableWorkspaces) {
    if (!isWorkspaceCandidateEligible(workspace)) continue;
    if (eligibleByKey.has(workspace.workspaceKey)) continue;
    eligibleByKey.set(workspace.workspaceKey, workspace);
  }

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

  if (slots <= 32) {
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
