import { useMemo } from "react";
import { resolveLayoutValue } from "@/components/ui/control-geometry";
import { sidebarMetrics } from "@/components/sidebar/sidebar-metrics";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useAppSettings } from "@/hooks/use-settings";
import type { SectionRowVisibility, SidebarSection } from "./types";

/** How much of the list each item takes, its trailing gap included. */
export interface SidebarItemHeights {
  row: number;
  link: number;
  groupHeader: number;
  groupEnd: number;
}

/** Heights to stand in for rows and groups the list has not drawn yet. */
export function useSidebarItemHeights(): SidebarItemHeights {
  const compactLayout = useIsCompactFormFactor();
  const {
    settings: { uiBaseFontSize },
  } = useAppSettings();
  return useMemo(() => {
    const metrics = sidebarMetrics(uiBaseFontSize);
    const twoLines = metrics.rowPadding * 2 + metrics.titleLine + metrics.metaLine;
    return {
      row:
        Math.max(resolveLayoutValue(metrics.rowHeight, { compactLayout }), twoLines) +
        metrics.itemGap,
      link: resolveLayoutValue(metrics.linkHeight, { compactLayout }) + metrics.itemGap,
      groupHeader: resolveLayoutValue(metrics.groupHeight, { compactLayout }) + metrics.itemGap,
      groupEnd: metrics.groupPadding,
    };
  }, [compactLayout, uiBaseFontSize]);
}

function rowsHeight(rows: SectionRowVisibility | null, heights: SidebarItemHeights): number {
  switch (rows?.kind) {
    case "all":
      return rows.items.length * heights.row;
    case "truncated": {
      const shown = rows.expanded ? rows.allItems : rows.baselineItems;
      return shown.length * heights.row + heights.link;
    }
    // A folded group shows a row only while it holds the open workspace.
    case "collapsed":
    case undefined:
      return 0;
  }
}

export function estimateGroupHeight(section: SidebarSection, heights: SidebarItemHeights): number {
  const header = section.header ? heights.groupHeader : 0;
  const createLinks = section.body.filter((block) => block.kind === "create").length;
  return header + rowsHeight(section.rows, heights) + createLinks * heights.link + heights.groupEnd;
}
