import type { SourceFileBudgets } from "./resource-budget-tables";

// Keep active + 2 MRU workspaces mounted on GPUI for instant A<->B<->C switching
// while capping retained C++ Fabric ShadowTrees.
export const workspaceDeckRetentionLimit = 3;
export const mountedTabsPerPane = 3;
export const hiddenTimelineRetentionLimit = 6;

export const sourceFileBudgets: SourceFileBudgets = {
  highlighted: 10 * 1024 * 1024,
  plain: 50 * 1024 * 1024,
};
