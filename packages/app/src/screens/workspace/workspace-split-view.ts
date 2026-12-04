import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import { areWorkspaceSelectionsEqual } from "@/screens/workspace/workspace-deck-retention";

export type WorkspaceSplitSide = "left" | "right";

/** Two workspaces shown side by side. The route's workspace is the focused side. */
export interface WorkspaceSplit {
  left: ActiveWorkspaceSelection;
  right: ActiveWorkspaceSelection;
  /** Width of the left side as a fraction of the deck. */
  leftFraction: number;
}

export const WORKSPACE_SPLIT_DEFAULT_LEFT_FRACTION = 0.5;
export const WORKSPACE_SPLIT_MIN_FRACTION = 0.2;

export function clampWorkspaceSplitFraction(fraction: number): number {
  if (!Number.isFinite(fraction)) return WORKSPACE_SPLIT_DEFAULT_LEFT_FRACTION;
  return Math.min(
    1 - WORKSPACE_SPLIT_MIN_FRACTION,
    Math.max(WORKSPACE_SPLIT_MIN_FRACTION, fraction),
  );
}

export function resolveWorkspaceSplitSide(
  split: WorkspaceSplit | null,
  selection: ActiveWorkspaceSelection | null,
): WorkspaceSplitSide | null {
  if (!split || !selection) return null;
  if (areWorkspaceSelectionsEqual(split.left, selection)) return "left";
  if (areWorkspaceSelectionsEqual(split.right, selection)) return "right";
  return null;
}

/**
 * Shows `target` beside the active workspace. An existing split keeps the active side and
 * replaces the other one, so the user stays where they are working.
 */
export function openWorkspaceBeside(input: {
  split: WorkspaceSplit | null;
  active: ActiveWorkspaceSelection | null;
  target: ActiveWorkspaceSelection;
}): WorkspaceSplit | null {
  const { split, active, target } = input;
  if (!active || areWorkspaceSelectionsEqual(active, target)) return split;
  const leftFraction = split?.leftFraction ?? WORKSPACE_SPLIT_DEFAULT_LEFT_FRACTION;
  const activeSide = resolveWorkspaceSplitSide(split, active);
  if (activeSide === "right") {
    return { left: target, right: active, leftFraction };
  }
  return { left: active, right: target, leftFraction };
}

/**
 * Keeps the split in step with route navigation. Moving between the two sides keeps the split.
 * Leaving the focused side for a third workspace (for example from the sidebar) shows that
 * workspace on the focused side, the way an editor group follows the file you open in it.
 */
export function followActiveWorkspace(input: {
  split: WorkspaceSplit | null;
  previous: ActiveWorkspaceSelection | null;
  next: ActiveWorkspaceSelection | null;
}): WorkspaceSplit | null {
  const { split, previous, next } = input;
  if (!split || !next) return split;
  if (resolveWorkspaceSplitSide(split, next)) return split;
  const previousSide = resolveWorkspaceSplitSide(split, previous);
  if (!previousSide) return split;
  return { ...split, [previousSide]: next };
}

/** Drops the split when one of its workspaces is gone, such as after archiving. */
export function removeWorkspaceFromSplit(
  split: WorkspaceSplit | null,
  selection: ActiveWorkspaceSelection,
): WorkspaceSplit | null {
  return resolveWorkspaceSplitSide(split, selection) ? null : split;
}

export interface WorkspaceSplitView {
  left: ActiveWorkspaceSelection;
  right: ActiveWorkspaceSelection;
  leftFraction: number;
  focusedSide: WorkspaceSplitSide;
}

/** The split to render, or null when the active workspace is not one of its sides. */
export function resolveWorkspaceSplitView(input: {
  split: WorkspaceSplit | null;
  active: ActiveWorkspaceSelection | null;
  enabled: boolean;
}): WorkspaceSplitView | null {
  const { split, active, enabled } = input;
  if (!enabled || !split) return null;
  const focusedSide = resolveWorkspaceSplitSide(split, active);
  if (!focusedSide) return null;
  return {
    left: split.left,
    right: split.right,
    leftFraction: clampWorkspaceSplitFraction(split.leftFraction),
    focusedSide,
  };
}

/**
 * Puts `target` on `side`, as when a workspace is dropped there. The other side keeps what it
 * shows, or the active workspace when there is no visible split. Dropping a workspace on the side
 * opposite to where it already is swaps the two sides.
 */
export function placeWorkspaceInSplit(input: {
  split: WorkspaceSplit | null;
  active: ActiveWorkspaceSelection | null;
  target: ActiveWorkspaceSelection;
  side: WorkspaceSplitSide;
}): WorkspaceSplit | null {
  const { split, active, target, side } = input;
  const otherSide: WorkspaceSplitSide = side === "left" ? "right" : "left";
  const visibleSplit = resolveWorkspaceSplitSide(split, active) ? split : null;
  const leftFraction = split?.leftFraction ?? WORKSPACE_SPLIT_DEFAULT_LEFT_FRACTION;

  if (visibleSplit) {
    if (areWorkspaceSelectionsEqual(visibleSplit[side], target)) return visibleSplit;
    const other = areWorkspaceSelectionsEqual(visibleSplit[otherSide], target)
      ? visibleSplit[side]
      : visibleSplit[otherSide];
    return side === "left"
      ? { left: target, right: other, leftFraction }
      : { left: other, right: target, leftFraction };
  }

  if (!active || areWorkspaceSelectionsEqual(active, target)) return split;
  return side === "left"
    ? { left: target, right: active, leftFraction }
    : { left: active, right: target, leftFraction };
}
