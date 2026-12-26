import type { PluginIcon, PluginScreenParams } from "@getpaseo/plugin/client";
import type { PrHint } from "@/git/pr-hint";
import { switcherLocationKey, type SwitcherLocation } from "./location";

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
  kind: "workspace";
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

/** A plugin screen the user opened, titled and drawn from its installed contribution. */
export interface SwitcherScreenCandidate {
  kind: "screen";
  /** `switcherLocationKey` of the screen's location. */
  key: string;
  serverId: string;
  pluginId: string;
  screenId: string;
  params: PluginScreenParams;
  title: string;
  icon: PluginIcon | null;
}

export type SwitcherCandidate = SwitcherWorkspaceCandidate | SwitcherScreenCandidate;

export function switcherCandidateKey(candidate: SwitcherCandidate): string {
  return candidate.kind === "screen" ? candidate.key : candidate.workspaceKey;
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

export function isWorkspaceCandidateEligible(
  workspace: Pick<SwitcherWorkspaceCandidate, "background" | "archivingAt"> | null | undefined,
): boolean {
  return workspace != null && !workspace.background && workspace.archivingAt === null;
}

/**
 * Builds the frozen candidate list for a switcher session:
 * 1. Anchors the current place at index 0 so index 1 is always the previous place.
 * 2. Appends committed visit-order MRU entries, workspaces and plugin screens alike, that still exist
 *    and are non-background/non-archiving.
 * 3. Backfills remaining slots up to `limit` (default 5) from activity-sorted eligible workspaces.
 *    Screens only appear once visited, so they never backfill.
 */
export function buildWorkspaceSwitcherCandidates(input: {
  mru: readonly SwitcherLocation[];
  current: SwitcherLocation | null;
  availableWorkspaces: readonly SwitcherWorkspaceCandidate[];
  availableScreens: readonly SwitcherScreenCandidate[];
  limit?: number;
}): SwitcherCandidate[] {
  const limit = Math.max(0, Math.floor(input.limit ?? DEFAULT_WORKSPACE_SWITCHER_LIMIT));
  if (limit === 0) return [];

  const eligibleByKey = new Map<string, SwitcherCandidate>();
  const eligibleWorkspaces: SwitcherWorkspaceCandidate[] = [];
  for (const workspace of input.availableWorkspaces) {
    if (!isWorkspaceCandidateEligible(workspace)) continue;
    if (eligibleByKey.has(workspace.workspaceKey)) continue;
    eligibleByKey.set(workspace.workspaceKey, workspace);
    eligibleWorkspaces.push(workspace);
  }
  for (const screen of input.availableScreens) {
    if (eligibleByKey.has(screen.key)) continue;
    eligibleByKey.set(screen.key, screen);
  }

  const ordered: SwitcherCandidate[] = [];
  const included = new Set<string>();
  const includeByKey = (key: string) => {
    if (ordered.length >= limit || included.has(key)) return;
    const candidate = eligibleByKey.get(key);
    if (!candidate) return;
    included.add(key);
    ordered.push(candidate);
  };

  if (input.current) {
    includeByKey(switcherLocationKey(input.current));
  }

  for (const entry of input.mru) {
    includeByKey(switcherLocationKey(entry));
    if (ordered.length >= limit) return ordered;
  }

  const remaining = eligibleWorkspaces
    .filter((workspace) => !included.has(workspace.workspaceKey))
    .sort(compareByActivityRecency);

  for (const workspace of remaining) {
    ordered.push(workspace);
    if (ordered.length >= limit) break;
  }

  return ordered;
}
