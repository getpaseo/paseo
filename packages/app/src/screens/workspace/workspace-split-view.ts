import type { ActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  areWorkspaceSelectionsEqual,
  WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES,
} from "@/screens/workspace/workspace-deck-retention";

/** Workspaces shown side by side, left to right. The route's workspace is the focused side. */
export interface WorkspaceSplit {
  workspaces: ActiveWorkspaceSelection[];
  /** Width of each side as a fraction of the deck, in the same order. */
  sizes: number[];
}

/**
 * A split shows as many workspaces as the deck keeps mounted, so every side stays live and none
 * remounts when focus moves between them.
 */
export const WORKSPACE_SPLIT_MAX_SIDES = WORKSPACE_DECK_MAX_MOUNTED_WORKSPACES;
/** Narrowest a side gets when resizing, as a fraction of the deck. */
export const WORKSPACE_SPLIT_MIN_SIZE = 0.12;

/** Where a dropped workspace goes, relative to an existing side. */
export type WorkspaceSplitDropPosition = "before" | "after" | "replace";

export interface WorkspaceSplitDropTarget {
  index: number;
  position: WorkspaceSplitDropPosition;
}

function equalSizes(count: number): number[] {
  return Array.from({ length: count }, () => 1 / count);
}

function indexOfWorkspace(
  workspaces: readonly ActiveWorkspaceSelection[],
  selection: ActiveWorkspaceSelection | null,
): number {
  if (!selection) return -1;
  return workspaces.findIndex((workspace) => areWorkspaceSelectionsEqual(workspace, selection));
}

function splitFrom(
  workspaces: ActiveWorkspaceSelection[],
  sizes?: number[],
): WorkspaceSplit | null {
  if (workspaces.length < 2) return null;
  return {
    workspaces,
    sizes: sizes && sizes.length === workspaces.length ? sizes : equalSizes(workspaces.length),
  };
}

/** Sizes that are finite, at least the minimum, and add up to the whole deck. */
export function normalizeWorkspaceSplitSizes(sizes: readonly number[], count: number): number[] {
  if (sizes.length !== count || sizes.some((size) => !Number.isFinite(size) || size <= 0)) {
    return equalSizes(count);
  }
  const floored = sizes.map((size) => Math.max(WORKSPACE_SPLIT_MIN_SIZE, size));
  const total = floored.reduce((sum, size) => sum + size, 0);
  return floored.map((size) => size / total);
}

export function resolveWorkspaceSplitIndex(
  split: WorkspaceSplit | null,
  selection: ActiveWorkspaceSelection | null,
): number | null {
  if (!split) return null;
  const index = indexOfWorkspace(split.workspaces, selection);
  return index === -1 ? null : index;
}

/** The split when the active workspace is one of its sides, otherwise null. */
function visibleSplit(
  split: WorkspaceSplit | null,
  active: ActiveWorkspaceSelection | null,
): WorkspaceSplit | null {
  return resolveWorkspaceSplitIndex(split, active) === null ? null : split;
}

/**
 * Shows `target` next to the active workspace, to its right. A full split replaces the side next
 * to the active one instead, so the user stays where they are working.
 */
export function openWorkspaceInSplit(input: {
  split: WorkspaceSplit | null;
  active: ActiveWorkspaceSelection | null;
  target: ActiveWorkspaceSelection;
}): WorkspaceSplit | null {
  const { split, active, target } = input;
  if (!active || areWorkspaceSelectionsEqual(active, target)) return split;
  const current = visibleSplit(split, active);
  if (!current) return splitFrom([active, target]);
  if (indexOfWorkspace(current.workspaces, target) !== -1) return current;
  const activeIndex = indexOfWorkspace(current.workspaces, active);
  if (current.workspaces.length >= WORKSPACE_SPLIT_MAX_SIDES) {
    const neighbor =
      activeIndex + 1 < current.workspaces.length ? activeIndex + 1 : activeIndex - 1;
    const workspaces = current.workspaces.slice();
    workspaces[neighbor] = target;
    return { workspaces, sizes: current.sizes };
  }
  const workspaces = current.workspaces.slice();
  workspaces.splice(activeIndex + 1, 0, target);
  return splitFrom(workspaces);
}

/** Moves a workspace that is already a side to a drop target. */
function moveWorkspaceInSplit(input: {
  workspaces: ActiveWorkspaceSelection[];
  fromIndex: number;
  dropIndex: number;
  position: WorkspaceSplitDropPosition;
}): ActiveWorkspaceSelection[] | null {
  const { workspaces, fromIndex, dropIndex, position } = input;
  const moved = workspaces.slice();
  if (position === "replace") {
    if (fromIndex === dropIndex) return null;
    const target = moved[fromIndex];
    const other = moved[dropIndex];
    if (!target || !other) return null;
    moved[fromIndex] = other;
    moved[dropIndex] = target;
    return moved;
  }
  const insertAt = position === "before" ? dropIndex : dropIndex + 1;
  if (insertAt === fromIndex || insertAt === fromIndex + 1) return null;
  const [target] = moved.splice(fromIndex, 1);
  if (!target) return null;
  moved.splice(insertAt > fromIndex ? insertAt - 1 : insertAt, 0, target);
  return moved;
}

/** Adds a workspace at a drop target, or replaces the side there when nothing can be added. */
function addWorkspaceToSplit(input: {
  workspaces: ActiveWorkspaceSelection[];
  target: ActiveWorkspaceSelection;
  dropIndex: number;
  position: WorkspaceSplitDropPosition;
}): { workspaces: ActiveWorkspaceSelection[]; replaced: boolean } {
  const { workspaces, target, dropIndex, position } = input;
  const next = workspaces.slice();
  const canInsert = workspaces.length < WORKSPACE_SPLIT_MAX_SIDES;
  if ((position === "replace" && workspaces.length >= 2) || !canInsert) {
    next[dropIndex] = target;
    return { workspaces: next, replaced: true };
  }
  next.splice(position === "before" ? dropIndex : dropIndex + 1, 0, target);
  return { workspaces: next, replaced: false };
}

/**
 * Puts a dropped workspace at a drop target. Inserting adds a side; a full split replaces the
 * side instead. A workspace already in the split moves to the drop target.
 */
export function placeWorkspaceInSplit(input: {
  split: WorkspaceSplit | null;
  active: ActiveWorkspaceSelection | null;
  target: ActiveWorkspaceSelection;
  drop: WorkspaceSplitDropTarget;
}): WorkspaceSplit | null {
  const { split, active, target, drop } = input;
  const current = visibleSplit(split, active);
  const shown = current?.workspaces ?? (active ? [active] : []);
  if (shown.length === 0) return split;
  const dropIndex = Math.max(0, Math.min(drop.index, shown.length - 1));

  const fromIndex = indexOfWorkspace(shown, target);
  if (fromIndex !== -1) {
    const moved = moveWorkspaceInSplit({
      workspaces: shown,
      fromIndex,
      dropIndex,
      position: drop.position,
    });
    return moved ? splitFrom(moved, current?.sizes) : (current ?? split);
  }

  const added = addWorkspaceToSplit({
    workspaces: shown,
    target,
    dropIndex,
    position: drop.position,
  });
  return splitFrom(added.workspaces, added.replaced ? current?.sizes : undefined);
}

/**
 * Keeps the split in step with route navigation. Moving between sides keeps the split. Leaving
 * the focused side for a workspace outside the split (for example from the sidebar) shows that
 * workspace on the focused side, the way an editor group follows the file you open in it.
 */
export function followActiveWorkspace(input: {
  split: WorkspaceSplit | null;
  previous: ActiveWorkspaceSelection | null;
  next: ActiveWorkspaceSelection | null;
}): WorkspaceSplit | null {
  const { split, previous, next } = input;
  if (!split || !next) return split;
  if (resolveWorkspaceSplitIndex(split, next) !== null) return split;
  const previousIndex = resolveWorkspaceSplitIndex(split, previous);
  if (previousIndex === null) return split;
  const workspaces = split.workspaces.slice();
  workspaces[previousIndex] = next;
  return { ...split, workspaces };
}

/** Removes one side. A split left with one workspace closes. */
export function removeWorkspaceFromSplit(
  split: WorkspaceSplit | null,
  selection: ActiveWorkspaceSelection,
): WorkspaceSplit | null {
  const index = resolveWorkspaceSplitIndex(split, selection);
  if (!split || index === null) return split;
  return splitFrom(split.workspaces.filter((_, workspaceIndex) => workspaceIndex !== index));
}

export interface WorkspaceSplitView {
  workspaces: ActiveWorkspaceSelection[];
  sizes: number[];
  focusedIndex: number;
}

/** The split to render, or null when the active workspace is not one of its sides. */
export function resolveWorkspaceSplitView(input: {
  split: WorkspaceSplit | null;
  active: ActiveWorkspaceSelection | null;
  enabled: boolean;
}): WorkspaceSplitView | null {
  const { split, active, enabled } = input;
  if (!enabled || !split) return null;
  const focusedIndex = resolveWorkspaceSplitIndex(split, active);
  if (focusedIndex === null) return null;
  return {
    workspaces: split.workspaces,
    sizes: normalizeWorkspaceSplitSizes(split.sizes, split.workspaces.length),
    focusedIndex,
  };
}

/** The left edge of each side, as a fraction of the deck. */
export function resolveWorkspaceSplitOffsets(sizes: readonly number[]): number[] {
  const offsets: number[] = [];
  let offset = 0;
  for (const size of sizes) {
    offsets.push(offset);
    offset += size;
  }
  return offsets;
}

/**
 * The drop target under a pointer at `x` (0 to 1 across the deck). Each side's halves insert
 * before or after it; a full split replaces the side under the pointer.
 */
export function resolveWorkspaceSplitDropTarget(input: {
  x: number;
  sizes: readonly number[];
  canInsert: boolean;
}): WorkspaceSplitDropTarget {
  const { x, sizes, canInsert } = input;
  const offsets = resolveWorkspaceSplitOffsets(sizes);
  let index = sizes.length - 1;
  for (let sideIndex = 0; sideIndex < sizes.length; sideIndex += 1) {
    if (x < (offsets[sideIndex] ?? 0) + (sizes[sideIndex] ?? 0)) {
      index = sideIndex;
      break;
    }
  }
  if (!canInsert) return { index, position: "replace" };
  const middle = (offsets[index] ?? 0) + (sizes[index] ?? 0) / 2;
  return { index, position: x < middle ? "before" : "after" };
}
