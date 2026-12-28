import {
  FLOATING_CAPSULE_PITCH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
} from "@/components/ui/floating-control";
import type { WindowLayout, WindowLayoutRect } from "./model";

export type VerticalBarUse = "everything" | "actions" | "nothing";
export type VerticalBarRegion = "leading" | "center" | "trailing";
export type VerticalBarGroupChrome = "capsule" | "standalone";
export type VerticalBarTriggerOverflow = "never" | "allowed";

export interface VerticalBarColumn {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly bottomClearance: number;
}

export type VerticalBarTriggerItem<TNode = unknown> =
  | {
      readonly id: string;
      readonly node: TNode;
      readonly overflow?: "never";
      readonly overflowMenuItem?: never;
    }
  | {
      readonly id: string;
      readonly node: TNode;
      readonly overflow: "allowed";
      /** Required menu representation rendered inside More whenever this trigger overflows. */
      readonly overflowMenuItem: TNode;
    };

export type VerticalBarOverflowTrigger<TNode = unknown> = Extract<
  VerticalBarTriggerItem<TNode>,
  { readonly overflow: "allowed" }
>;

export interface VerticalBarGroupSpec<TNode = unknown> {
  readonly id: string;
  readonly chrome?: VerticalBarGroupChrome;
  readonly triggers: readonly VerticalBarTriggerItem<TNode>[];
}

export interface VerticalBarFitResult<TNode = unknown> {
  readonly visibleGroups: readonly VerticalBarGroupSpec<TNode>[];
  readonly overflowedTriggers: readonly VerticalBarOverflowTrigger<TNode>[];
}

export interface VerticalBarUseInput {
  readonly viewport: Pick<WindowLayout, "verticalBarEdge" | "verticalBar">;
  readonly canDockSidebars: boolean;
}

export interface AvailableBarHeightInput {
  readonly verticalBar: WindowLayoutRect;
  readonly windowHeight: number;
  readonly rawKeyboardHeight: number;
  readonly keyboardGap?: number;
}

/** Decides vertical bar ownership: full on phone shell, center actions on wide shell, none elsewhere. */
export function resolveBarUse(
  input: VerticalBarUseInput,
  region: VerticalBarRegion,
): VerticalBarUse {
  if (input.viewport.verticalBarEdge === "none" || input.viewport.verticalBar === null) {
    return "nothing";
  }
  if (!input.canDockSidebars) return "everything";
  return region === "center" ? "actions" : "nothing";
}

/** Centers an unclipped >= 48pt column around the system bar guide's horizontal center. */
export function resolveVerticalBarColumn(
  verticalBar: WindowLayoutRect,
  windowHeight: number,
  minColumnWidth: number = FLOATING_CONTROL_SIZE,
): VerticalBarColumn {
  const width = Math.max(verticalBar.width, minColumnWidth);
  const left = verticalBar.x + verticalBar.width / 2 - width / 2;
  const bottomClearance = Math.max(0, windowHeight - (verticalBar.y + verticalBar.height));
  return { left, top: verticalBar.y, width, height: verticalBar.height, bottomClearance };
}

/** Computes usable bar height above the software keyboard using raw window-edge keyboard height. */
export function resolveAvailableBarHeight(input: AvailableBarHeightInput): number {
  const { verticalBar, windowHeight, rawKeyboardHeight, keyboardGap = 0 } = input;
  if (!(rawKeyboardHeight > 0)) return verticalBar.height;
  const keyboardTop = windowHeight - rawKeyboardHeight - keyboardGap;
  return Math.max(0, Math.min(verticalBar.height, keyboardTop - verticalBar.y));
}

const CAPSULE_END_ALLOWANCE = FLOATING_CONTROL_SIZE - FLOATING_CAPSULE_PITCH;

/** Height in points of one vertical bar group (capsule: 48pt single + 40pt pitch; standalone: 48pt + 12pt gap). */
export function measureVerticalBarGroupHeight<TNode>(group: VerticalBarGroupSpec<TNode>): number {
  const count = group.triggers.length;
  if (count === 0) return 0;
  if (group.chrome === "standalone") {
    return count * FLOATING_CONTROL_SIZE + (count - 1) * FLOATING_GAP;
  }
  return CAPSULE_END_ALLOWANCE + count * FLOATING_CAPSULE_PITCH;
}

/** Total height needed for the optional top navigation pill plus all non-empty bottom groups. */
export function measureStackedBarHeight<TNode>(
  hasNavigation: boolean,
  groups: readonly VerticalBarGroupSpec<TNode>[],
): number {
  let bottomHeight = 0;
  let nonEmpty = 0;
  for (const group of groups) {
    if (group.triggers.length === 0) continue;
    bottomHeight += measureVerticalBarGroupHeight(group);
    nonEmpty += 1;
  }
  if (nonEmpty > 1) bottomHeight += (nonEmpty - 1) * FLOATING_GAP;
  if (!hasNavigation) return bottomHeight;
  if (nonEmpty === 0) return FLOATING_CONTROL_SIZE;
  return FLOATING_CONTROL_SIZE + FLOATING_GAP + bottomHeight;
}

function findLastOverflowCandidate<TNode>(
  groups: readonly VerticalBarGroupSpec<TNode>[],
): { groupIndex: number; triggerIndex: number } | null {
  for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex -= 1) {
    const triggers = groups[groupIndex].triggers;
    for (let triggerIndex = triggers.length - 1; triggerIndex >= 0; triggerIndex -= 1) {
      if (triggers[triggerIndex].overflow === "allowed") return { groupIndex, triggerIndex };
    }
  }
  return null;
}

function removeTriggerAt<TNode>(
  groups: readonly VerticalBarGroupSpec<TNode>[],
  groupIndex: number,
  triggerIndex: number,
): VerticalBarGroupSpec<TNode>[] {
  const next: VerticalBarGroupSpec<TNode>[] = [];
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index];
    if (index !== groupIndex) {
      if (group.triggers.length > 0) next.push(group);
      continue;
    }
    const remaining = group.triggers.filter((_, tIndex) => tIndex !== triggerIndex);
    if (remaining.length > 0) next.push({ ...group, triggers: remaining });
  }
  return next;
}

/** Drops `overflow: "allowed"` triggers last-to-first until groups fit `availableHeight`, preserving original overflow order. */
export function fitVerticalBarGroups<TNode>(
  groups: readonly VerticalBarGroupSpec<TNode>[],
  availableHeight: number,
  hasNavigation: boolean,
): VerticalBarFitResult<TNode> {
  let current = groups.filter((group) => group.triggers.length > 0);
  const droppedReverse: VerticalBarOverflowTrigger<TNode>[] = [];

  while (measureStackedBarHeight(hasNavigation, current) > availableHeight) {
    const candidate = findLastOverflowCandidate(current);
    if (candidate === null) break;
    const trigger = current[candidate.groupIndex].triggers[candidate.triggerIndex];
    if (trigger.overflow === "allowed") {
      droppedReverse.push(trigger);
    }
    current = removeTriggerAt(current, candidate.groupIndex, candidate.triggerIndex);
  }

  return { visibleGroups: current, overflowedTriggers: droppedReverse.toReversed() };
}
