import { isNative } from "./platform";
import { resolveResourceBudgets } from "./resource-budget-tables";

const RESOURCE_BUDGETS = resolveResourceBudgets({ isNative });

export const workspaceDeckRetentionLimit = RESOURCE_BUDGETS.workspaceDeckRetentionLimit;
export const mountedTabsPerPane = RESOURCE_BUDGETS.mountedTabsPerPane;
export const hiddenTimelineRetentionLimit = RESOURCE_BUDGETS.hiddenTimelineRetentionLimit;
export const sourceFileBudgets = RESOURCE_BUDGETS.sourceFileBudgets;
