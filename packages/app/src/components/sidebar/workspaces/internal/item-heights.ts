import { useMemo } from "react";
import { resolveLayoutValue } from "@/components/ui/control-geometry";
import { resolveSidebarGroupVisibility } from "@/components/sidebar/sidebar-group-visibility";
import { sidebarMetrics } from "@/components/sidebar/sidebar-metrics";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useAppSettings } from "@/hooks/use-settings";
import type { SidebarSection } from "./types";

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

/** The group's height while it holds no open workspace, which can pin one more row in view. */
export function estimateGroupHeight(section: SidebarSection, heights: SidebarItemHeights): number {
  const { items, more } = resolveSidebarGroupVisibility(section.rows, null);
  const header = section.header ? heights.groupHeader : 0;
  const createLinks = section.body.filter((block) => block.kind === "create").length;
  const links = createLinks + (more ? 1 : 0);
  return header + items.length * heights.row + links * heights.link + heights.groupEnd;
}
