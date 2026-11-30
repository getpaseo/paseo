import type { AgentTabLayout } from "@/hooks/use-settings";
import type { WorkspaceTabDescriptor } from "@/screens/workspace/workspace-tabs-types";

export interface PaneTabPartition {
  /** Agent tabs rendered in the vertical rail; empty in the horizontal layout. */
  railTabs: WorkspaceTabDescriptor[];
  /** Tabs that stay in the pane's top strip. */
  stripTabs: WorkspaceTabDescriptor[];
}

export function partitionPaneTabsForLayout(
  tabs: readonly WorkspaceTabDescriptor[],
  layout: AgentTabLayout,
): PaneTabPartition {
  if (layout === "horizontal") {
    return { railTabs: [], stripTabs: [...tabs] };
  }
  const railTabs: WorkspaceTabDescriptor[] = [];
  const stripTabs: WorkspaceTabDescriptor[] = [];
  for (const tab of tabs) {
    if (tab.kind === "agent") {
      railTabs.push(tab);
    } else {
      stripTabs.push(tab);
    }
  }
  return { railTabs, stripTabs };
}

/**
 * Reorders a subset of a pane's tabs without moving the tabs that are not in it.
 * Dragging inside the top strip reorders only the strip's tabs, so the agent tabs
 * keep their slots in the pane's tab order.
 */
export function mergePaneTabOrder(
  paneTabIds: readonly string[],
  orderedSubset: readonly string[],
): string[] {
  const subset = new Set(orderedSubset);
  let cursor = 0;
  return paneTabIds.map((tabId) => {
    if (!subset.has(tabId)) {
      return tabId;
    }
    const next = orderedSubset[cursor];
    cursor += 1;
    return next ?? tabId;
  });
}

/**
 * Orders agent tabs by most recent activity, newest first. Tabs whose agent has no known
 * activity keep their relative order after the active ones, so the sort is stable.
 */
export function sortAgentTabsByRecency(
  tabs: readonly WorkspaceTabDescriptor[],
  activityByAgentId: ReadonlyMap<string, number>,
): WorkspaceTabDescriptor[] {
  const timeOf = (tab: WorkspaceTabDescriptor): number =>
    tab.target.kind === "agent" ? (activityByAgentId.get(tab.target.agentId) ?? 0) : 0;
  return tabs
    .map((tab, index) => ({ tab, index, time: timeOf(tab) }))
    .sort((a, b) => b.time - a.time || a.index - b.index)
    .map((entry) => entry.tab);
}
