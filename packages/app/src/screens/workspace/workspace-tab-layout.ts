import { COMPACT_CONTENT_WIDTH } from "@/constants/layout";

export function shouldUseCompactWorkspaceHeader(width: number): boolean {
  return width < COMPACT_CONTENT_WIDTH;
}

export type WorkspaceTabCloseButtonPolicy = "all" | "none";

export interface WorkspaceTabLayoutMetrics {
  rowHorizontalInset: number;
  actionsReservedWidth: number;
  rowPaddingHorizontal: number;
  tabGap: number;
  minTabWidth: number;
  maxTabWidth: number;
}

export interface WorkspaceTabLayoutInput {
  viewportWidth: number;
  tabCount: number;
  metrics: WorkspaceTabLayoutMetrics;
  /**
   * Compact layouts are touch-first. Tabs keep their natural width and the row scrolls as soon as
   * they overflow, so a label is never squeezed to make room; chips carry no inline close because a
   * narrow X beside the label is easy to hit by accident and the tab's long-press menu closes it.
   */
  compact: boolean;
}

export interface WorkspaceTabLayoutResult {
  closeButtonPolicy: WorkspaceTabCloseButtonPolicy;
  requiresHorizontalScrollFallback: boolean;
  /**
   * The widest any tab may draw. In a row that fits it is each tab's equal share, so the maximums
   * already sum to the space available and nothing has to shrink. React Native's Yoga resolves
   * `minWidth` during a shrink in one pass: with tabs of different widths it shrinks too little and
   * the row overflows into the pane actions.
   */
  maxTabWidth: number;
}

export function computeWorkspaceTabLayout(
  input: WorkspaceTabLayoutInput,
): WorkspaceTabLayoutResult {
  const closeButtonPolicy: WorkspaceTabCloseButtonPolicy = input.compact ? "none" : "all";
  const { maxTabWidth, minTabWidth } = input.metrics;
  if (input.tabCount === 0) {
    return {
      closeButtonPolicy,
      requiresHorizontalScrollFallback: false,
      maxTabWidth,
    };
  }

  // Compact layouts keep tabs at their natural width inside the horizontal scroll view so touch
  // labels are never squeezed.
  if (input.compact) {
    return {
      closeButtonPolicy,
      requiresHorizontalScrollFallback: true,
      maxTabWidth,
    };
  }

  const availableWidth = Math.max(
    0,
    input.viewportWidth - input.metrics.rowHorizontalInset * 2 - input.metrics.actionsReservedWidth,
  );
  // Every tab slot carries tabGap/2 horizontal margin on each side.
  const rowOverhead =
    input.metrics.rowPaddingHorizontal * 2 + input.tabCount * input.metrics.tabGap;
  const availableTabsWidth = Math.max(0, availableWidth - rowOverhead);
  const equalShare = Math.floor(availableTabsWidth / input.tabCount);

  // Pointer layouts cap chips at their equal share and switch to horizontal scrolling once the
  // share drops below the clickable minimum.
  if (equalShare < minTabWidth) {
    return { closeButtonPolicy, requiresHorizontalScrollFallback: true, maxTabWidth };
  }
  return {
    closeButtonPolicy,
    requiresHorizontalScrollFallback: false,
    maxTabWidth: Math.min(maxTabWidth, equalShare),
  };
}

export function selectWorkspaceChrome<Compact, Full>(input: {
  width: number | null;
  compact: Compact;
  full: Full;
}): Compact | Full {
  const compact = input.width !== null && shouldUseCompactWorkspaceHeader(input.width);
  return compact ? input.compact : input.full;
}

// A count badge is only 16pt wide. Native popovers need a content width floor
// because their scrolling tab list does not contribute an intrinsic width.
export const workspaceTabSwitcherPopoverLayout = { desktopMinWidth: 320 } as const;

/** Reserve the other chips' clickable minimum before expanding a tablet's selected tab. */
export function tabletTabWidths(
  width: number,
  count: number,
  metrics: WorkspaceTabLayoutMetrics,
  scrolling: boolean,
) {
  const available =
    width -
    2 * (metrics.rowHorizontalInset + metrics.rowPaddingHorizontal) -
    metrics.actionsReservedWidth -
    count * metrics.tabGap;
  const active = scrolling
    ? 240
    : Math.min(240, Math.max(metrics.minTabWidth, available - (count - 1) * metrics.minTabWidth));
  const inactive =
    scrolling || count < 2
      ? metrics.maxTabWidth
      : Math.min(metrics.maxTabWidth, Math.floor((available - active) / (count - 1)));
  return { active, inactive };
}
