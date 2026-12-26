import {
  FLOATING_CAPSULE_END_INSET,
  FLOATING_CAPSULE_PITCH,
  FLOATING_CHROME_BORDER_WIDTH,
  FLOATING_CONTROL_SIZE,
  FLOATING_GAP,
} from "@/components/ui/floating-control";
import type { ShellLayout } from "@/shell-layout/types";
import { hasUsableVerticalBar, type WindowLayoutRect } from "./model";

export type VerticalBarUse = "everything" | "actions" | "nothing";
export type VerticalBarRegion = "leading" | "center" | "trailing";
export type VerticalBarOverflowPolicy = "never" | "allowed";
export type VerticalBarGroupChrome = "capsule" | "standalone";

export interface VerticalBarTriggerLayout {
  readonly id: string;
  readonly overflow?: VerticalBarOverflowPolicy;
}

export interface VerticalBarGroupLayout<
  T extends VerticalBarTriggerLayout = VerticalBarTriggerLayout,
> {
  readonly id: string;
  readonly chrome: VerticalBarGroupChrome;
  readonly triggers: readonly T[];
}

export interface VerticalBarColumnFrame {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  /** Resting distance from the bar's bottom edge to the window's bottom edge. */
  readonly bottomMargin: number;
}

export function resolveVerticalBarUse(input: {
  hasVerticalBar: boolean;
  canDockSidebars: boolean;
  region: VerticalBarRegion;
}): VerticalBarUse {
  if (!input.hasVerticalBar) {
    return "nothing";
  }
  if (!input.canDockSidebars) {
    return "everything";
  }
  return input.region === "center" ? "actions" : "nothing";
}

/**
 * Decides how much of a surface's chrome belongs in the system vertical bar:
 * - `"everything"`: phone shell on folded Duo (portrait & landscape) — nav at top, actions at bottom.
 * - `"actions"`: wide shell center on unfolded landscape Duo — actions at bottom, sidebar toggle stays top-left.
 * - `"nothing"`: no vertical bar, or docked sidebar (keeps its own horizontal rows).
 */
export function resolveBarUse(
  shellLayout: Pick<ShellLayout, "viewport" | "canDockSidebars">,
  region: VerticalBarRegion,
): VerticalBarUse {
  return resolveVerticalBarUse({
    hasVerticalBar: hasUsableVerticalBar(shellLayout.viewport),
    canDockSidebars: shellLayout.canDockSidebars,
    region,
  });
}

/**
 * Centers an unclipped column of at least `minColumnWidth` (48pt) horizontally on the system's
 * 44pt vertical bar guide so Liquid Glass rims never clip on either leading or trailing edges.
 */
export function resolveVerticalBarColumnFrame(input: {
  verticalBar: WindowLayoutRect;
  viewportHeight: number;
  minColumnWidth?: number;
}): VerticalBarColumnFrame {
  const { verticalBar, viewportHeight, minColumnWidth = FLOATING_CONTROL_SIZE } = input;
  const width = Math.max(verticalBar.width, minColumnWidth);
  const centerX = verticalBar.x + verticalBar.width / 2;
  const left = centerX - width / 2;
  const bottomMargin = Math.max(0, viewportHeight - (verticalBar.y + verticalBar.height));
  return {
    left,
    top: verticalBar.y,
    width,
    height: verticalBar.height,
    bottomMargin,
  };
}

/**
 * Computes usable vertical bar height in window points using RAW keyboard height (never
 * bottomInset-subtracted `targetShift`), because the software keyboard draws across the full
 * window over the bottom of the system column.
 */
export function resolveAvailableBarHeight(input: {
  verticalBar: WindowLayoutRect;
  viewportHeight: number;
  rawKeyboardHeight: number;
}): number {
  const { verticalBar, viewportHeight, rawKeyboardHeight } = input;
  if (!(rawKeyboardHeight > 0)) {
    return verticalBar.height;
  }
  const keyboardTop = viewportHeight - rawKeyboardHeight;
  return Math.max(0, Math.min(verticalBar.height, keyboardTop - verticalBar.y));
}

/** Measures the height of one vertical bar group in points. */
export function measureVerticalBarGroupHeight(group: VerticalBarGroupLayout): number {
  const count = group.triggers.length;
  if (count === 0) {
    return 0;
  }
  if (group.chrome === "standalone") {
    return count * FLOATING_CONTROL_SIZE + (count - 1) * FLOATING_GAP;
  }
  return (
    count * FLOATING_CAPSULE_PITCH +
    2 * FLOATING_CAPSULE_END_INSET +
    2 * FLOATING_CHROME_BORDER_WIDTH
  );
}

/** Measures the total height required by top navigation + bottom groups separated by `FLOATING_GAP`. */
export function measureStackedBarHeight(input: {
  hasNavigation: boolean;
  groups: readonly VerticalBarGroupLayout[];
}): number {
  const blockHeights: number[] = [];
  if (input.hasNavigation) {
    blockHeights.push(FLOATING_CONTROL_SIZE);
  }
  for (const group of input.groups) {
    const height = measureVerticalBarGroupHeight(group);
    if (height > 0) {
      blockHeights.push(height);
    }
  }
  if (blockHeights.length === 0) {
    return 0;
  }
  const totalHeight = blockHeights.reduce((sum, height) => sum + height, 0);
  return totalHeight + (blockHeights.length - 1) * FLOATING_GAP;
}

function findLastOverflowCandidate<
  T extends VerticalBarTriggerLayout,
  G extends VerticalBarGroupLayout<T>,
>(groups: readonly G[]): { groupIndex: number; triggerIndex: number } | null {
  for (let groupIndex = groups.length - 1; groupIndex >= 0; groupIndex--) {
    const triggers = groups[groupIndex].triggers;
    for (let triggerIndex = triggers.length - 1; triggerIndex >= 0; triggerIndex--) {
      if (triggers[triggerIndex].overflow === "allowed") {
        return { groupIndex, triggerIndex };
      }
    }
  }
  return null;
}

/**
 * Drops trailing `overflow: "allowed"` triggers until the stacked navigation + bottom groups fit
 * within `availableHeight`. Returns the remaining visible groups and the overflowed triggers in
 * their original order so More menus can present them cleanly.
 */
export function fitVerticalBarGroups<
  T extends VerticalBarTriggerLayout,
  G extends VerticalBarGroupLayout<T>,
>(input: {
  groups: readonly G[];
  availableHeight: number;
  hasNavigation: boolean;
}): {
  visibleGroups: G[];
  overflowedTriggers: T[];
} {
  const visibleGroups: G[] = [];
  for (const group of input.groups) {
    if (group.triggers.length > 0) {
      visibleGroups.push(Object.assign({}, group, { triggers: [...group.triggers] }));
    }
  }
  const removedReversed: T[] = [];

  while (
    measureStackedBarHeight({ hasNavigation: input.hasNavigation, groups: visibleGroups }) >
    input.availableHeight
  ) {
    const candidate = findLastOverflowCandidate(visibleGroups);
    if (!candidate) {
      break;
    }
    const group = visibleGroups[candidate.groupIndex];
    removedReversed.push(group.triggers[candidate.triggerIndex]);
    const nextTriggers = group.triggers.filter((_, idx) => idx !== candidate.triggerIndex);
    if (nextTriggers.length === 0) {
      visibleGroups.splice(candidate.groupIndex, 1);
    } else {
      visibleGroups[candidate.groupIndex] = Object.assign({}, group, { triggers: nextTriggers });
    }
  }

  return {
    visibleGroups,
    overflowedTriggers: removedReversed.toReversed(),
  };
}
