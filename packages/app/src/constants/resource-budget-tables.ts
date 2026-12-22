// Platform-free: Playwright imports this through workspace-deck-retention in plain Node.

export interface SourceFileBudgets {
  readonly highlighted: number;
  readonly plain: number;
}

export interface PlatformResourceBudgets {
  readonly workspaceDeckRetentionLimit: number;
  /** Tabs a pane keeps mounted, beyond any with unsaved changes. */
  readonly mountedTabsPerPane: number;
  /** Chats whose transcript stays in memory after no view shows them or keeps them mounted. */
  readonly hiddenTimelineRetentionLimit: number;
  readonly sourceFileBudgets: SourceFileBudgets;
}

const MOBILE_RESOURCE_BUDGETS: PlatformResourceBudgets = {
  workspaceDeckRetentionLimit: 1,
  mountedTabsPerPane: 3,
  hiddenTimelineRetentionLimit: 6,
  sourceFileBudgets: { highlighted: 1024 * 1024, plain: 10 * 1024 * 1024 },
};

const WEB_RESOURCE_BUDGETS: PlatformResourceBudgets = {
  workspaceDeckRetentionLimit: 10,
  mountedTabsPerPane: 3,
  hiddenTimelineRetentionLimit: 8,
  sourceFileBudgets: { highlighted: 10 * 1024 * 1024, plain: 50 * 1024 * 1024 },
};

/** Native phones use mobile memory budgets; web and Electron use desktop budgets. */
export function resolveResourceBudgets(input: { isNative: boolean }): PlatformResourceBudgets {
  return input.isNative ? MOBILE_RESOURCE_BUDGETS : WEB_RESOURCE_BUDGETS;
}
